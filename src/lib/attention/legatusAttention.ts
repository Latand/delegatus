import { createHash } from "node:crypto";
import { attentionReason } from "@/components/attention";
import { statePath } from "@/lib/configDir";
import { runsHere } from "@/lib/links/linked";
import { redactBounded } from "@/lib/monitor/redact";
import { laneStopKind } from "@/lib/pipelines/laneStop";
import { loadPipelinesForListAsync } from "@/lib/pipelines/store";
import { legatusFormTarget } from "@/lib/prototypeReview/legatusRead";
import { PrototypeError } from "@/lib/prototypeReview/input";
import { loadSeatRounds } from "@/lib/prototypeReview/seatRounds";
import { secretRequestRecords } from "@/lib/secretRequests/store";
import { secretFilename } from "@/lib/secretRequests/view";
import { readAuto } from "@/lib/selfUpdate/auto";
import { loadTasksForListAsync } from "@/lib/tasks/store";
import type { FileEntry } from "@/lib/types";
import { NEEDS_YOU_READ_BUDGET_MS, type NeedsYouReadOptions, type NeedsYouRowKind } from "./needsYouRead";
import { DismissalError } from "./dismissalTypes";

interface Row {
  kind: NeedsYouRowKind;
  id: string;
  project: string;
  reason?: string;
  title?: string;
  purpose?: string;
  requester?: string;
  createdAt?: number;
  expiresAt?: number;
  state?: "pending" | "writing";
}

/** This projection has no clear targets, operator evidence or recovery writes.
 * Select from local records even when their project has no active seat. */
export async function legatusAttention(
  seat: { conversationId: string; seatEpoch: number },
  options: NeedsYouReadOptions,
  files: () => readonly FileEntry[] | undefined,
  select: (keys: string[]) => (key: string) => string | null,
) {
  const wants = (kind: NeedsYouRowKind) => !options.kinds || options.kinds.includes(kind);
  const omissions: string[] = [];
  const deadline = Math.min(Date.now() + NEEDS_YOU_READ_BUDGET_MS, options.deadlineAt ?? Infinity);
  const timeout = AbortSignal.timeout(Math.max(0, Math.ceil(deadline - Date.now())));
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  async function source<T>(name: string, read: () => Promise<readonly T[]>): Promise<readonly T[]> {
    let abort = () => {};
    try {
      signal.throwIfAborted();
      return await Promise.race([read(), new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      })]);
    } catch { omissions.push(name); return []; }
    finally { signal.removeEventListener("abort", abort); }
  }
  const [tasks, lanes, secrets] = await Promise.all([
    wants("prototype") ? source("tasks", () => loadTasksForListAsync()) : [],
    wants("lane-review") || wants("lane-decision") ? source("pipelines", loadPipelinesForListAsync) : [],
    wants("secret-request") ? source("secret-requests", secretRequestRecords) : [],
  ]);
  options.signal?.throwIfAborted();
  const localTasks = tasks.filter(task => !task.prototypeReviewReplica && (!task.machine || runsHere(task)));
  const rounds = wants("prototype") ? loadSeatRounds() : [];
  const conversations = !options.kinds || options.kinds.some(kind => !["prototype", "lane-review", "lane-decision", "secret-request", "update"].includes(kind));
  const catalog = conversations ? files() : [];
  if (!catalog) omissions.push("conversations");
  const auto = wants("update") ? readAuto(statePath("self-update", "auto.json")) : null;
  const drain = auto?.enabled && !auto.drain?.admitted && !auto.drain?.acknowledgedAt ? auto.drain : null;
  const update = drain?.overranAt ? { project: (await import("@/lib/monitor/seatTickSources")).viewerOwnProjectKeys()[0] ?? "Delegatus", id: drain.id } : null;
  const scoped = select([...localTasks, ...rounds, ...lanes, ...secrets, ...(update ? [update] : [])].map(row => row.project));
  const rows: Row[] = [];
  const now = Date.now();
  for (const row of secrets) {
    const project = scoped(row.project);
    if (!project || (row.state !== "pending" && row.state !== "writing") || (row.state === "pending" && row.expiresAt <= now)) continue;
    const { destination, requester, id, createdAt, expiresAt, state } = row;
    if (typeof requester?.conversationId !== "string" || typeof row.purpose !== "string" || typeof row.target?.path !== "string"
      || (row.state === "writing" && typeof row.write.stagingPath !== "string") || !Number.isFinite(createdAt) || !Number.isFinite(expiresAt)) continue;
    const hidden = [destination.path, secretFilename(destination.path), row.destinationRevision, row.argumentDigest,
      row.target.path, secretFilename(row.target.path), ...(row.target.kind === "env" ? [row.target.key] : []),
      ...(destination.kind === "env" ? [destination.key] : []),
      ...(row.state === "writing" ? [row.write.stagingPath, secretFilename(row.write.stagingPath), row.write.id] : [])];
    let purpose = row.purpose;
    for (const value of hidden.filter(Boolean).sort((a, b) => b.length - a.length)) purpose = purpose.split(value).join("[redacted]");
    rows.push({ kind: "secret-request", project, id, state, createdAt, expiresAt, requester: requester.conversationId, purpose: redactBounded(purpose, 200) });
  }
  for (const lane of lanes) {
    const project = scoped(lane.project);
    const kind = lane.state === "needs_review" ? "lane-review" : "lane-decision";
    if (!project || !wants(kind) || (lane.state !== "paused" && !laneStopKind(lane))) continue;
    const reason = lane.pause?.reason || lane.stateDetail || lane.merge?.reason || lane.state;
    rows.push({ project, kind, id: lane.id, reason: redactBounded(reason, 400) });
  }
  for (const round of [...rounds, ...localTasks.flatMap(task => task.prototypeReviews?.slice(-1) ?? [])]) {
    const project = scoped(round.project);
    if (!project || round.decision) continue;
    if (Date.now() >= deadline) { omissions.push("forms"); break; }
    try {
      const current = legatusFormTarget(seat.conversationId, round.id, round.taskId);
      if (current.project === project && !current.round.decision) {
        rows.push({ kind: "prototype", project, id: round.id, title: redactBounded(current.round.title, 120) });
      }
    } catch (error) {
      if (!(error instanceof PrototypeError)) throw error;
    }
  }
  if (update) {
    const project = scoped(update.project);
    if (project) rows.push({ kind: "update", project, id: update.id });
  }
  for (const file of catalog ?? []) {
    const project = scoped(file.project);
    if (!project || !file.conversationId) continue;
    const reason = attentionReason(file, now / 1000);
    if (reason && wants(reason.kind)) rows.push({ kind: reason.kind, project, id: file.conversationId });
  }
  const key = (row: Row) => JSON.stringify([row.project, row.kind, row.id]);
  rows.sort((a, b) => key(a).localeCompare(key(b)));
  const cursor = (row: Row) => createHash("sha256").update(JSON.stringify([seat.conversationId, seat.seatEpoch, options.kinds, key(row)])).digest("hex");
  const start = options.cursor ? rows.findIndex(row => cursor(row) === options.cursor) + 1 : 0;
  if (options.cursor && !start) throw new DismissalError("INVALID_CURSOR", "read the current list");
  const page = rows.slice(start, start + 40);
  while (page.length && Buffer.byteLength(JSON.stringify(page)) > 23000) page.pop();
  return { rows: page, ...(omissions.length ? { partial: true, omissions } : {}),
    ...(page.length && start + page.length < rows.length ? { nextCursor: cursor(page.at(-1)!) } : {}) };
}
