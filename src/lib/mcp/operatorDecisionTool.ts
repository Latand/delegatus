import fs from "node:fs";
import type { Database } from "bun:sqlite";
import type { DeliveryOperationOwner } from "@/lib/agent/registry";
import type { AttentionCallerAuthority } from "@/lib/attention/callerAuthority";
import { statePath } from "@/lib/configDir";
import { ChatDecisionRefusal, findQuotedMessage, recordChatDecision, type AgentText } from "@/lib/decisions/chatDecision";
import { orderBound } from "@/lib/decisions/orderBlock";
import { openOrderTasks, orderTask, readOrdersInForce } from "@/lib/decisions/orderReads";
import { clipped, mayEnd, noteLineId, operatorHolds, orderTerms, orderText, ordersReadable, recordOrder, sameSubject, type OrderRecord, type OrderRequest, type OrderTerms, type OperatorOrder } from "@/lib/decisions/orders";
import { readSeatTickSettings, readSeatTickSettingsFile, removeSeatNoteLines, seatNotesIn, type SeatTickSettingsActor } from "@/lib/monitor/seatTickSettings";
import { currentLegatusSeat, legatusSeatProjectAccess } from "@/lib/orchestrator/legatusSeat";
import { canonicalProject } from "@/lib/projects/aliases";
import { waitForStateLock } from "@/lib/state/lockWait";
import { stateTransactionAsync } from "@/lib/state/sqliteStateStore";
import { existingTeamStore } from "@/lib/team/store";
import { McpToolRefusal, McpUnadmittedRefusal, type McpToolArgs, type McpToolBinding, type McpToolCallContext } from "./server";
import { assertWorkspaceMcpCall } from "./workspaceFence";

/*
 * record_operator_decision (docs/design/operator-decisions-table.md §3.6): the
 * current Legatus seat or a project's designated seat records what the
 * operator decided in chat. The caller, its project and the message are
 * resolved by the server, and the caller's authority is checked again inside
 * the write and just before its commit.
 */

export interface OperatorDecisionPorts {
  authority(): AttentionCallerAuthority;
  /** The project of the designated seat this conversation holds now, or null. */
  seatProject(conversationId: string): string | null;
  conversationProject(conversationId: string): string | null;
  /** The conversation's settled deliveries, with the origin stamped at admission. */
  deliveries(conversationId: string): readonly DeliveryOperationOwner[];
  /** What the conversation's own agent wrote lately, from its transcript. */
  agentMessages(conversationId: string): readonly AgentText[];
  /** A project named by Legatus, resolved to its key and checked against its reach. */
  resolveProject(named: string): string;
}

/** Ends note lines and writes the decision in one transaction of the state database. */
function endNoteLines<R>(ids: readonly string[], context: { filename: string; project: string; terms: OrderTerms | null; everywhere: boolean; reaches(project: string): boolean; at: string; actor: SeatTickSettingsActor },
  write: (db: Database, ended: readonly NoteLine[]) => R, fence: () => void): R {
  if (!seatNotesIn(context.filename)) throw new ChatDecisionRefusal("note_elsewhere", "the standing notes of this installation live outside the state database; edit the line with seat_tick_settings and leave it out of ends");
  if (context.terms && context.terms.term !== "changed") throw new ChatDecisionRefusal("order_outlives", "a line of the standing note holds until it is changed, so an order for one task or until a date does not end it; leave it out of ends");
  const projects = [...new Set(noteLines(context.project, context.everywhere, context.reaches).map(note => note.project))];
  const ended: NoteLine[] = [];
  return removeSeatNoteLines(projects, (project, note) => {
    const lines = note.filter(line => ids.includes(noteLineId(project, line)));
    for (const line of new Set(lines)) ended.push({ id: noteLineId(project, line), project, line });
    return new Set(lines);
  }, context, db => {
    const gone = ids.filter(id => !ended.some(note => note.id === id));
    if (gone.length) throw new ChatDecisionRefusal("note_line_not_found", "a note line in ends is no longer in the standing note; it was edited or removed. Leave it out, or take its new id from related", { noteLines: gone });
    const result = write(db, ended);
    fence();
    return result;
  });
}

const refusal = (code: string, message: string, status = 403) => new McpToolRefusal(message, { code, status, retryable: false });

function decisionCaller(ports: OperatorDecisionPorts, context?: McpToolCallContext) {
  const refused = () => refusal("decision_seat_required", "only the current Legatus seat or a project's designated orchestrator seat records operator decisions; tell your project's seat what the operator said and where");
  const caller = ports.authority();
  const conversationId = caller.kind === "unidentified" ? null : caller.conversationId;
  if (caller.kind === "unidentified" || !conversationId) throw refused();
  const hold = () => {
    const legatus = currentLegatusSeat(conversationId);
    if (legatus) return { project: legatus.project, reaches: legatusSeatProjectAccess(legatus), legatus: true, epoch: legatus.seatEpoch };
    const project = ports.seatProject(conversationId);
    return project ? { project, reaches: (target: string) => canonicalProject(target) === canonicalProject(project), legatus: false, epoch: null } : null;
  };
  const seat = hold();
  if (!seat) throw refused();
  const assert = (project?: string) => {
    context?.assertCaller?.();
    context?.signal?.throwIfAborted();
    assertWorkspaceMcpCall(project);
    const current = ports.authority();
    const live = hold();
    if (current.kind !== caller.kind || current.conversationId !== conversationId || current.evidence !== caller.evidence || current.nativeProof !== caller.nativeProof
      || !live || live.project !== seat.project || live.legatus !== seat.legatus || live.epoch !== seat.epoch) throw refused();
    if (project !== undefined && project !== live.project && !live.reaches(project)) throw refusal("cross_project_refused", "this seat cannot reach the decision's project");
  };
  assert();
  return { conversationId, seat, assert };
}

/** The orders and note lines the seat has to compare with the new words, best
    match first, and how many it is not shown. */
const RELATED_LIMIT = 10;
const LINE_LIMIT = 400;

interface NoteLine { id: string; project: string; line: string }
/** The standing notes an order of this reach stands over: the project's own,
    or for the whole machine every project the seat reaches. */
function noteLines(project: string, everywhere: boolean, reaches: (project: string) => boolean): NoteLine[] {
  const notes = everywhere
    ? Object.entries(readSeatTickSettingsFile()).filter(([owner]) => reaches(owner)).map(([owner, settings]) => [owner, settings.monitorPrompt] as const)
    : [[canonicalProject(project), readSeatTickSettings(canonicalProject(project)).monitorPrompt] as const];
  return notes.flatMap(([owner, note]) => (note?.split("\n") ?? []).filter(line => line.trim()).map(line => ({ id: noteLineId(owner, line), project: owner, line })));
}

function relatedTo(own: OperatorOrder | null, terms: OrderTerms | null, givenBy: OperatorOrder["givenBy"], words: string, orders: readonly OperatorOrder[], notes: readonly NoteLine[]) {
  const ranked = <T,>(items: readonly T[], text: (item: T) => string) => items.map((item, index) => ({ item, index, score: sameSubject(words, text(item)) }))
    .filter(entry => entry.score > 0).sort((a, b) => b.score - a.score || a.index - b.index).map(entry => entry.item);
  const others = orders.filter(order => order.id !== own?.id);
  const matching = ranked(others, orderText);
  // A line of the standing note has no term: only words that hold until changed end it.
  const endable = !terms || terms.term === "changed" ? notes : [];
  const lines = ranked(endable, note => note.line);
  return {
    orders: matching.slice(0, RELATED_LIMIT).map(order => ({ id: order.id, scope: order.scope, ...(order.taskId ? { taskId: order.taskId } : {}), term: order.term, ...(order.until ? { until: order.until } : {}),
      givenAt: order.givenAt, order: clipped(`${order.question} ${order.decision}`, LINE_LIMIT), ...(operatorHolds(order, givenBy) || (terms && !mayEnd(terms, order)) ? { holdsOn: true } : {}) })),
    noteLines: lines.slice(0, RELATED_LIMIT).map(note => ({ id: note.id, ...(terms?.scope === "machine" ? { project: note.project } : {}), line: clipped(note.line, LINE_LIMIT) })),
    notShown: { orders: others.length - Math.min(matching.length, RELATED_LIMIT), noteLines: endable.length - Math.min(lines.length, RELATED_LIMIT) },
  };
}

const optional = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;

export function recordOperatorDecisionBinding(ports: OperatorDecisionPorts): McpToolBinding {
  return Object.assign(async (args: McpToolArgs, context?: McpToolCallContext) => {
    const { conversationId: own, seat, assert } = decisionCaller(ports, context);
    const conversationId = optional(args.conversationId) ?? own;
    const spokenIn = conversationId === own ? seat.project : ports.conversationProject(conversationId);
    // One answer for an unknown conversation and one of another project: neither is the caller's to probe.
    if (!spokenIn || (conversationId !== own && !seat.reaches(spokenIn))) {
      throw refusal("conversation_not_readable", "conversationId must be your own conversation or one of a project you may read; omit it for a message the operator sent you");
    }
    const named = optional(args.project);
    if (named && !seat.legatus && canonicalProject(named) !== canonicalProject(seat.project)) {
      throw refusal("cross_project_refused", "a project seat records decisions under its own project; omit project");
    }
    const project = named && seat.legatus ? ports.resolveProject(named) : seat.legatus ? spokenIn : seat.project;
    assert(project);
    try {
      const message = findQuotedMessage(ports.deliveries(conversationId), String(args.quote), optional(args.messageRef), () => ports.agentMessages(conversationId));
      const store = existingTeamStore();
      const author = store?.messageAuthors([message.clientMessageId]).get(message.clientMessageId);
      const answeredBy = author ? "member" : "operator";
      // The installation's owner signs in as a member; their words are the operator's.
      const givenBy = () => author && store?.member(author.memberId)?.role !== "owner" ? "member" : "operator";
      const filename = statePath("state.sqlite");
      if (!fs.existsSync(filename)) throw new ChatDecisionRefusal("decisions_table_unavailable", "Delegatus has not prepared the decisions table yet; retry shortly");
      const request = args.order as OrderRequest | undefined;
      const ends = (args.ends as string[] | undefined) ?? [];
      const terms = request ? orderTerms(request, { project, now: Date.now(), task: orderTask }) : null;
      const recordedAt = new Date().toISOString();
      const write = (db: Database, endedNotes: readonly NoteLine[]) => {
        assert(project);
        const readable = ordersReadable(db);
        if ((terms || ends.length) && !readable) throw new ChatDecisionRefusal("decisions_table_unavailable", "Delegatus has not prepared the order columns yet; retry shortly");
        const withinBound = readable ? orderBound(db, project, Date.parse(recordedAt), openOrderTasks, seat.reaches) : null;
        const recorded = recordChatDecision(db, { project, conversationId, message, answeredBy, question: String(args.question), decision: String(args.decision),
          options: args.options as string[] | undefined, recommendation: optional(args.recommendation), comment: optional(args.comment), replaces: optional(args.replaces),
          separateFrom: args.separateFrom as string[] | undefined }, recordedAt);
        const order: OrderRecord = readable ? recordOrder(db, { decisionId: recorded.decisionId, terms, ends: ends.filter(id => !id.startsWith("note:")),
          givenBy: givenBy(), recordedAt, endedNotes, reaches: seat.reaches }) : { order: null, ended: [] };
        withinBound?.();
        return { recorded, order };
      };
      const endedLineIds = ends.filter(id => id.startsWith("note:"));
      const { recorded, order } = endedLineIds.length
        ? await waitForStateLock("operator-orders.note", () => endNoteLines(endedLineIds, { filename, project, terms, everywhere: terms?.scope === "machine", reaches: seat.reaches, at: recordedAt,
          actor: { kind: seat.legatus ? "legatus" : "manager", conversationId: own, project: seat.project, seatEpoch: seat.epoch } }, write, () => assert(project)))
        : await stateTransactionAsync(filename, "operator-decisions.chat", db => write(db, []), undefined, commit => { assert(project); commit(); });
      const answer = { ...recorded, project, message: { conversationId, messageRef: message.messageRef, at: message.at } };
      if (!request && !ends.length) return { ...answer, order: null, ...(order.ended.length ? { ended: order.ended } : {}), next: "Recorded as a settled decision; the next seat does not start with it. When the operator meant it to hold for later work too, call again with order." };
      const inForce = readOrdersInForce(project);
      const related = relatedTo(inForce.find(held => held.id === order.order?.id) ?? null, terms, givenBy(), [args.question, args.decision, args.comment, message.quote].filter(Boolean).join("\n"),
        inForce, noteLines(project, terms?.scope === "machine", seat.reaches));
      const open = related.orders.some(held => !held.holdsOn) || related.noteLines.length > 0;
      return { ...answer, order: order.order, ended: [...order.ended, ...endedLineIds], related,
        ...(open ? { next: "Everything under related is still in force. When the operator's words end one of them, call again with the same quote, question, decision and order, and its id in ends. Leave the rest." } : {}) };
    } catch (error) {
      if (!(error instanceof ChatDecisionRefusal)) throw error;
      // The Viewer migrates the database moments after a release starts: the key stays free for the same call.
      if (error.code === "decisions_table_unavailable") throw new McpUnadmittedRefusal(error.message, { code: error.code, status: 503, retryable: true });
      throw new McpToolRefusal(error.message, { code: error.code, status: 409, retryable: false, ...error.details });
    }
  }, {
    authorizeReceipt: (_args: McpToolArgs, context?: McpToolCallContext) => decisionCaller(ports, context).assert,
  });
}
