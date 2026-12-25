import type { MessageTextAttachment } from "@/lib/messageTextAttachment";
import { createHash } from "node:crypto";

import { ownedDeliveryProgressStore, readDeliveryProgress, recordDeliveryIngress, type DeliveryProgressRecord } from "./deliveryProgress";
import { admissionRecordStanding, recordAdmissionWait, recordDirectWait, recordRearm, recordWait, stillAtStep, stillOwnsRecord, type DeliveryProgressPort } from "./recordWait";
import { NextRequest, NextResponse } from "next/server";
import crypto from "node:crypto";

import { DeliveryAdmissionRefusedError, type DeliveryAdmissionGuard } from "@/lib/deliveryAdmission";
import { orchestratorRecipientRefusal, orchestratorRecipientRefusalAsync } from "@/lib/orchestrator/seats";
import { recordOperatorRequest } from "@/lib/activity/requestLedger";
import { agentRegistry, conversationIdsResolvingTo, resolveConversationAlias, RETRY_ATTEMPT_ID_OWNED_ELSEWHERE, type AgentRegistry } from "@/lib/agent/registry";
import { withConversationActuation } from "@/lib/deliveryActuation";
import { structuredAttachmentOutcome, type AttachmentDeliveryOutcome } from "@/lib/attachmentRetention";
import type { InboxFileUpload, StagedInboxFiles } from "@/lib/inboxFiles";
import { operatorBrowserRequest } from "@/lib/agent/operatorAuthority";
import { recordOperatorMessageAdmission } from "@/lib/suggestions/store";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { claimMessageAuthor, recordConversationEvent, refuseAnonymous, settleMessageAuthor, teamActor, type PriorSubmission } from "@/lib/team";
import { admitConversationMember } from "@/lib/team/authorship";
import { limitedImageReach } from "@/lib/team/workspaceRoute";
import { ATTACHMENT_OUTSIDE_PROJECT } from "@/lib/tasks/attachmentModel";
import { agentMessageOrigin } from "./agentMessageAuthor";
import { imageWithinProjects, noteConversationImages } from "./imageProjects";

import { readRuntimeSession, isRuntimeHostTransportFailure, RuntimeHostUnavailableError, runtimeHostClient, type RuntimeHostClient } from "./client";
import { parseRuntimeCommand, parseRuntimeCommandSubject } from "./commands";
import { API_CLIENT_ORIGIN } from "./messageOrigin";
import { canRecoverIdleCodexSend } from "@/lib/agentState/control";
import { runtimePresentationReceipt, terminalRetryOperationId, type RuntimeOperationCommand, type RuntimeOperationKind } from "./contracts";
import { runtimeEventsEnabled, runtimeEventsRolledBack, structuredHostsEnabled, RUNTIME_PLANE_ABSENT } from "./flags";
import { readEvidence, type Evidence } from "./evidence";
import { confirmedSend } from "./confirmedSend";
import { journalVerdict, matchesInputReceipt, resolveSendReceipt, runtimeReceiptForSend, SEND_DISCARDED_REASON, sendReceiptFor, type SendReceipt } from "./sendSettlement";
import { republishStructuredDeliveryHost } from "./structuredDeliveryController";
import { recoverDeadStructuredConversation } from "./structuredRecovery";
import { enqueueStructuredMessage } from "./structuredMessageDelivery";
import { kickStructuredDeliveryQueue } from "./structuredDeliverySignal";
import { STRUCTURED_DELIVERY_TIMING } from "./structuredDeliveryQueue";
import { admitRuntimeImagePayload } from "./runtimeImageAdmission";
import type { RuntimeImageUpload } from "./runtimeImageStore";
import type { StructuredImageRef } from "./structuredContent";
import { prepareMessageFiles } from "@/lib/longMessageFile";
import { forgetIngressStop, ingressStopFor, recordIngressStop, type IngressStop } from "./ingressStop";

export interface RuntimeHttpDependencies {
  enabled(): boolean;
  client(): RuntimeHostClient | null;
  structuredEnabled?(): boolean;
  registry?(): AgentRegistry;
  enqueue?: typeof enqueueStructuredMessage;

  /** The activity dashboard's request ledger; never throws. */
  recordOperatorRequest?: typeof recordOperatorRequest;
  /** Records when the operator's message was first admitted; never throws. */
  recordOperatorAdmission?: typeof recordOperatorMessageAdmission;
  kick?(): void | Promise<void>;
  /** Fresh operation-scoped wait used only by inject admission and replay. */
  injectionAck?(conversationId: string, operationId: string): Promise<void>;
}

const DEFAULT_DEPENDENCIES: RuntimeHttpDependencies = {
  enabled: runtimeEventsEnabled,
  client: runtimeHostClient,
  structuredEnabled: () => structuredHostsEnabled(),
  registry: agentRegistry,
  enqueue: enqueueStructuredMessage,

  recordOperatorRequest,
  recordOperatorAdmission: recordOperatorMessageAdmission,
  kick: kickStructuredDeliveryQueue,
};

export interface RuntimeRetryHttpDependencies extends RuntimeHttpDependencies {
  kick(): void;
  recover?: typeof recoverDeadStructuredConversation;
  republish?(conversationId: string): Promise<boolean>;
  /** Gives the id this route is about to hand back a durable record of its own
      (#1131), so the caller holding it can be answered during a runtime outage
      and the settlement deadline can end it. Defaulted at the call site rather
      than in the dependency literal, because a caller that supplies its own
      dependencies must not silently opt the settlement record out. */
  recordRetryAttempt?(previousOperationId: string, retryOperationId: string): boolean | Promise<boolean>;
  /** Where the retried operation's waits are recorded; the Viewer's own store
      by default, and nothing in a process that holds none. */
  progress?: DeliveryProgressPort | null;
}

async function republishStructuredConversation(conversationId: string): Promise<boolean> {
  if (!conversationId.startsWith("conversation_")) return false;
  const conversation = agentRegistry().conversation(conversationId as `conversation_${string}`);
  const generation = conversation?.generations.at(-1);
  if (!conversation || !generation) return false;
  return republishStructuredDeliveryHost({ engine: conversation.engine, sessionId: generation.id });
}

const DEFAULT_RETRY_DEPENDENCIES: RuntimeRetryHttpDependencies = {
  enabled: () => structuredHostsEnabled(),
  client: runtimeHostClient,
  kick: kickStructuredDeliveryQueue,
  republish: republishStructuredConversation,
};

/** The retry's row, written off the loop (rule c); false when the lock stayed
    held or nothing durable names the retried operation. */
async function recordDeliveryRetryAttempt(
  registry: AgentRegistry,
  previousOperationId: string,
  retryOperationId: string,
  reopenLost = false,
  admissionGuard?: DeliveryAdmissionGuard,
): Promise<boolean> {
  const written = await registry.deliveryWrite({ label: "delivery.direct-admission", operationId: retryOperationId },
    () => {
      admissionGuard?.();
      return registry.recordDirectAdmission({ operationId: retryOperationId, retryOf: previousOperationId, ...(reopenLost ? { reopenLost: true } : {}) });
    });
  return written.acquired && written.value !== null;
}

const ADMITTING_RETRY = "admitting to the runtime journal";
const RETRY_UNACKNOWLEDGED = "the runtime journal did not acknowledge the retry";

/** A record the retry route itself wrote, before the queue listed the attempt. */
function retryRouteWrote(record: DeliveryProgressRecord): boolean {
  return record.executorId === null && ((record.waitReason === "checking" && record.detail === ADMITTING_RETRY)
    || (record.waitReason === "evidence-unreadable" && Boolean(record.detail?.startsWith(RETRY_UNACKNOWLEDGED))));
}

/** Whether the runtime host answered a call with a refusal, so nothing it
    names was admitted (as opposed to a call that may have reached it). */
function definitiveRuntimeRefusal(error: unknown): boolean {
  return error instanceof RuntimeHostUnavailableError
    && !isRuntimeHostTransportFailure(error)
    && error.message !== "runtime host request cancelled";
}

function terminalRetryIdempotencyKey(operationId: string): string {
  return `retry_${createHash("sha256").update(operationId).digest("hex")}`;
}

/**
 * The refusal that keeps a retry id from leaving this process without a durable
 * row behind it (#1131).
 *
 * Retryable, and honestly so: the attempt is admitted under its own idempotency
 * key, so the next call converges on the same leaf rather than admitting a
 * second one, and it persists the row this one could not.
 */
const RETRY_RECORD_UNAVAILABLE = "retry attempt could not be recorded durably";
const DISCARDABLE_RECEIPT_STATUSES = ["pending", "queued"] as const;

function retryRecordUnavailable(recorded: Evidence<boolean>): NextResponse {
  /* The attempt id names another request's row: nothing was written or sent,
     and asking again mints the same id, so the refusal is final. */
  if (!recorded.readable && recorded.reason === RETRY_ATTEMPT_ID_OWNED_ELSEWHERE) {
    return NextResponse.json({ error: recorded.reason }, { status: 409 });
  }
  return NextResponse.json({
    error: recorded.readable ? RETRY_RECORD_UNAVAILABLE : recorded.reason,
    retryable: true,
  }, { status: 503 });
}

/**
 * The route's own delivery classification, on the response (#1593).
 *
 * Every exit above the delivery attempt already knows the message was turned
 * away with nothing written: no journal row, no operation id, nothing on any
 * wire. All of them answer 503, which is byte-identical to the ONE 503 that is
 * genuinely uncertain — the trailing `catch`, where the command may already be
 * on the wire — so a client reading the status alone has to assume the worst
 * and park the message as an unknown delivery that nothing can ever settle.
 *
 * The distinction is published instead. `refused` is a proof of absence and
 * the caller may put the message back in the operator's hands; `uncertain`
 * keeps the caller's existing caution. The `error` beside it is the whole
 * reason the operator is shown, so it stays a short fixed sentence — never a
 * path, an id or an account.
 */
function refusedBeforeDispatch(error: string, extra?: { retryable: true }): NextResponse {
  return NextResponse.json({ error, ...extra, delivery: "refused" satisfies AttachmentDeliveryOutcome }, { status: 503 });
}

/**
 * One send's general (non-image) attachments and the fate of the delivery they
 * rode with, threaded through the dispatch so the wrapper below can release
 * them on a TERMINAL refusal and only then (#1224). Kept as a handle rather
 * than a return value because every failure exit is a plain response, and the
 * response's status cannot tell a refusal apart from an uncertain delivery.
 */
interface CommandAttachments {
  /** Admitted, and written only once the command they ride is valid. */
  files: InboxFileUpload[];
  batch: string;
  textAttachment?: MessageTextAttachment;
  staged: StagedInboxFiles | null;
  /** Ends this request's turn on the batch (#1652). */
  leave: (() => void) | null;
  /** Starts `refused`: every exit above the delivery attempt is terminal —
      nothing was ever handed over, so nothing can be reading these paths. */
  outcome: AttachmentDeliveryOutcome;
  /** Releases this request's in-flight claim on its send key, so the read half
      stops answering `unknown` once this request has answered (#1932). */
  releaseAdmission: (() => void) | null;
  /** The message this request carries, once its command is known to be well
      formed; a stop is recorded only under a key. */
  subject: { conversationId: string; clientMessageId: string; kind: string } | null;
  /** Where the message stopped when it was not admitted (2026-11-09). */
  stop: IngressStop | null;
}

async function dispatchRuntimeCommand(
  request: NextRequest,
  kind: RuntimeOperationKind,
  dependencies: RuntimeHttpDependencies,
  attachments: CommandAttachments,
  ingressAt: string,
): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(request);
  if (rejection) return rejection;
  /* Who is acting (sign-in-and-team §7.1): in team mode a person needs a
     member session, refused before anything is parsed, written or sent. */
  const person = teamActor(request);
  const anonymous = refuseAnonymous(person);
  if (anonymous) return anonymous;
  if (!dependencies.enabled()) return refusedBeforeDispatch("runtime events are disabled");
  if (!(dependencies.structuredEnabled ?? (() => structuredHostsEnabled()))()) {
    return refusedBeforeDispatch("structured hosts are disabled");
  }
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  const stopped = (response: NextResponse, boundary: IngressStop["boundary"], reason: IngressStop["reason"]): NextResponse => {
    attachments.stop = { boundary, reason };
    return response;
  };
  /* A refused image, file or command still names its stop under the key it
     carried, so a lost refusal answer stays distinguishable from a request
     that never arrived (2026-11-09). Ids only: the text and the attachments
     never enter the stop. */
  if (kind === "send" || kind === "steer" || kind === "inject") {
    const keyed = parseRuntimeCommandSubject(value);
    if (keyed) {
      attachments.subject = { conversationId: keyed.conversationId, clientMessageId: keyed.idempotencyKey, kind };
      /* Claimed the moment the key is known, ahead of every await below (file
         admission, the session read behind the stale-turn check): a lookup
         under this key while the first POST is suspended there must answer
         `unknown`, never `not-executed`. Released in the caller's `finally`. */
      attachments.releaseAdmission = claimAdmissionInFlight(keyed.conversationId, keyed.idempotencyKey);
    }
  }
  let command: RuntimeOperationCommand;
  let rawImages: RuntimeImageUpload[] | null = null;
  try {
    let parseValue = value;
    /* #1560: injection joins this block for its ATTACHMENTS only. It never
       enters the image branch below — `thread/inject_items` takes raw Responses
       items whose image form is unestablished for us, so the parser refuses an
       image payload outright and this route must not have written one to disk
       first. Files are different: they are folded into the text as paths, so a
       document rides along on an injection exactly as it does on a send. */
    if ((kind === "send" || kind === "steer" || kind === "inject") && value && typeof value === "object" && !Array.isArray(value)) {
      const body = value as Record<string, unknown>;
      if (kind !== "inject" && Array.isArray(body.images) && body.images.some((image) => image && typeof image === "object" && "base64" in image)) {
        const admitted = admitRuntimeImagePayload({ images: body.images });
        if (admitted.error) {
          return stopped(NextResponse.json({ error: admitted.error.error }, { status: admitted.error.status }), "intake", "image-refused");
        }
        rawImages = admitted.images;
        const admissionRefs: StructuredImageRef[] = rawImages.map((image) => {
          const data = Buffer.from(image.base64, "base64");
          return {
            sha256: crypto.createHash("sha256").update(data).digest("hex"),
            mime: image.mime as StructuredImageRef["mime"],
            bytes: data.byteLength,
          };
        });
        parseValue = { ...body, images: admissionRefs };
      }
      /* #1224: general attachments take the by-path road instead of the
         base64-into-the-turn one — the bytes land in the viewer inbox and their
         paths are folded into the text the agent receives, so a document needs
         no engine image capability at all. Folded BEFORE the command is parsed,
         because an attachment-only send has no text of its own to validate. */
      const { admitInboxFilePayloadAsync, inboxFileBatchToken, inboxFileText, inboxFilePaths } = await import("@/lib/inboxFiles");
      const admittedFiles = await admitInboxFilePayloadAsync({ files: body.files }, person);
      if (admittedFiles.error) {
        return stopped(NextResponse.json({ error: admittedFiles.error.error }, { status: admittedFiles.error.status }), "intake", "file-refused");
      }
      const parsed: Record<string, unknown> = { ...(parseValue as Record<string, unknown>) };
      delete parsed.files;
      const clientMessageKey = body.idempotencyKey ?? body.operationId;
      attachments.batch = inboxFileBatchToken(typeof clientMessageKey === "string" ? clientMessageKey : null);
      const text = typeof parsed.text === "string" ? parsed.text : "";
      const prepared = kind === "inject"
        ? { files: admittedFiles.files, payload: inboxFileText(text, inboxFilePaths(admittedFiles.files, attachments.batch)), textAttachment: undefined }
        : prepareMessageFiles(text, admittedFiles.files, attachments.batch);
      attachments.files = [...prepared.files];
      attachments.textAttachment = prepared.textAttachment;
      parsed.text = prepared.payload;
      parseValue = parsed;
    }
    command = parseRuntimeCommand(kind, parseValue);
  } catch (error) {
    return stopped(NextResponse.json({ error: error instanceof Error ? error.message : "runtime command is invalid" }, { status: 400 }),
      "intake", "command-invalid");
  }
  // Check the click before staging attachments or reserving a new key. A
  // replay still belongs to the original admission, even after its turn ends.
  const client = dependencies.client();
  if (command.kind === "inject" || command.kind === "steer" || (command.kind === "send"
    && (command.policy === "idle-only" || command.policy === "replace-turn" || command.policy === "steer-if-active"
      || (operatorBrowserRequest(request) && (!command.policy || command.policy === "interrupt-active"))))) {
    const refuseTarget = () => stopped(NextResponse.json({ error: "stale-turn", delivery: "refused" }, { status: 409 }),
      "intake", "command-invalid");
    if (command.kind === "inject" && command.turnId === undefined) return refuseTarget();
    if (client && priorSubmission(dependencies, command.conversationId, command.idempotencyKey) === "not-executed") {
      let session;
      try { session = await readRuntimeSession(client, { conversationId: command.conversationId }); }
      catch { session = null; }
      const specific = command.kind === "inject" || command.policy === "idle-only" || command.policy === "replace-turn";
      const recoverIdle = command.kind === "send" && command.policy === "idle-only" && command.turnId === null
        && canRecoverIdleCodexSend(session);
      if (!recoverIdle && (specific || session?.sessionKey.engine === "codex")) {
        const idle = command.turnId === null && (command.kind === "inject" || command.policy === "idle-only");
        if (!session || session.host !== "hosted" || session.sessionKey.engine !== "codex"
          || (idle ? session.turn !== "idle" || session.activeTurnId !== null
            : !command.turnId || session.turn !== "running" || session.activeTurnId !== command.turnId)
          || (command.kind === "send" && (!command.policy || command.policy === "interrupt-active"))
          || (command.kind === "inject" && !session.capabilities.inject)
          || (!idle && command.policy !== "replace-turn" && !session.capabilities.steer)) return refuseTarget();
      }
    }
  }
  /* A teammate names a stored picture only when a message brought it into a
     project they reach. Refs this route derived from inline bytes (`rawImages`)
     are the caller's own. Either way the pictures now belong to this
     conversation's project. */
  if ((command.kind === "send" || command.kind === "steer") && command.images?.length) {
    const reach = rawImages ? null : limitedImageReach(request);
    if (reach && !command.images.every((image) => imageWithinProjects(image.sha256, reach.allows))) {
      return stopped(NextResponse.json({
        error: "a stored image is outside your projects; attach it again",
        code: ATTACHMENT_OUTSIDE_PROJECT, delivery: "refused" satisfies AttachmentDeliveryOutcome,
      }, { status: 403 }), "intake", "image-refused");
    }
    await noteConversationImages(command.conversationId, command.images);
  }
  /* The key is claimed the moment a message-bearing command is known to be
     well formed — before the inbox write, before admission, before anything
     durable exists — because the whole window from here to the answer is the
     window in which the record says nothing and means nothing. Released in the
     caller's `finally`, whatever this request does next. */
  if (command.kind === "send" || command.kind === "steer" || command.kind === "inject") {
    if (!attachments.releaseAdmission) attachments.releaseAdmission = claimAdmissionInFlight(command.conversationId, command.idempotencyKey);
    attachments.subject = { conversationId: command.conversationId, clientMessageId: command.idempotencyKey, kind: command.kind };
  }
  /* Nothing has been handed to admission or to the host until this moves:
     an exit before it is a refusal whatever threw (2026-11-09). */
  let handOff: "none" | "admission" | "dispatch" = "none";
  /* #1652: the batch derives from the key alone, so a queued message or a send
     of another conversation may already hold these paths. The files are
     written the way the queue writes them — once the command is valid, never
     over a file already there — and staging, delivery and the release below
     take one turn per batch with every other request under the key. */
  if (attachments.files.length) {
    const { enterInboxBatch, InboxFileConflictError, stageInboxFilesAsync } = await import("@/lib/inboxFiles");
    attachments.leave = await enterInboxBatch(attachments.batch);
    try {
      attachments.staged = await stageInboxFilesAsync(attachments.files, attachments.batch);
    } catch (error) {
      if (error instanceof InboxFileConflictError) {
        return stopped(NextResponse.json({ error: error.message, recovery: "query or replay the original Viewer idempotency key" }, { status: 409 }),
          "intake", "idempotency-conflict");
      }
      /* The sixth exit of the same shape: the inbox write failed for something
         that is not a batch conflict, so nothing was journaled, no operation
         was minted and nothing reached a host. Classified with the other five
         — a client that reads this as possibly sent parks a bubble no receipt
         can ever settle — and it keeps `retryable`, which says the operator
         may try again, not that anything went out. */
      return stopped(refusedBeforeDispatch("the attachments could not be saved to the inbox", { retryable: true }),
        "intake", "inbox-unavailable");
    }
  }
  try {
    if (["send", "steer", "inject", "answer"].includes(command.kind)) {
      admitConversationMember(person, command.conversationId);
    }
  } catch {
    attachments.outcome = "refused";
    return stopped(refusedBeforeDispatch("conversation authority could not be recorded"), "authority", "authority-unrecorded");
  }
  try {
    const byOperator = operatorBrowserRequest(request);
    if (command.kind === "send" || command.kind === "steer" || command.kind === "inject" || command.kind === "interrupt" || command.kind === "kill") {
      const origin = byOperator ? { kind: "operator" as const }
        : person.kind === "agent" ? (() => {
          try { return agentMessageOrigin((dependencies.registry ?? agentRegistry)().readOnlySnapshot(), person.conversationId); }
          catch { return { kind: "agent" as const, role: "agent", conversationId: person.conversationId }; }
        })()
        : API_CLIENT_ORIGIN;
      command = { ...command, origin };
    }
    if ((command.kind === "send" || command.kind === "steer" || command.kind === "inject" || command.kind === "answer") && byOperator) {
      dependencies.recordOperatorRequest?.(request, {
        kind: command.kind === "answer" ? "answer" : "message",
        idempotencyKey: command.idempotencyKey,
        conversationId: command.conversationId,
      });
    }
    /* A member's words are stamped with the member (sign-in-and-team §7.1),
       against the key the feed joins the delivered record to, so the chat can
       name the sender on every device. The claim is taken here, before the
       send, only for a key no delivery record knows, and it is settled below
       only once the host admitted THIS submission: a key another message
       already holds, or a send the host refused, leaves no author and no
       event. */
    const authorClaim = command.kind === "send" || command.kind === "steer" || command.kind === "inject"
      ? claimMessageAuthor({
        actor: person,
        clientMessageId: command.idempotencyKey,
        conversationId: command.conversationId,
        text: command.text,
        priorSubmission: () => priorSubmission(dependencies, command.conversationId, command.idempotencyKey),
      })
      : null;
    /* The operator's own message is remembered at the moment it was accepted
       (Needs-you and the bridge read "the operator wrote here since"), in the
       path that accepts it, so a closed dock or a second device changes
       nothing. */
    if ((command.kind === "send" || command.kind === "steer" || command.kind === "inject") && byOperator) {
      /* Keyed by the command's own idempotency key, so a re-delivery of the
         same message keeps its first admission. */
      (dependencies.recordOperatorAdmission ?? recordOperatorMessageAdmission)(
        command.conversationId,
        new Date(),
        command.idempotencyKey,
      );
    }
    if ((command.kind === "send" || command.kind === "steer" || command.kind === "inject") && dependencies.enqueue) {
      /* In flight ⇒ the Viewer cannot say. Set BEFORE the call so an enqueue
         that throws mid-delivery keeps the attachments too (#1224). */
      attachments.outcome = "uncertain";
      handOff = "admission";
      const admitted = await dependencies.enqueue({
        path: "",
        conversationId: command.conversationId,
        clientMessageId: command.idempotencyKey,
        ...(command.operationId ? { operationId: command.operationId } : {}),
        kind: command.kind,
        ...(command.policy ? { policy: command.policy } : {}),
        ...(command.turnId !== undefined ? { turnId: command.turnId } : {}),
        text: command.text,
        ...(rawImages ? { images: rawImages } : command.images?.length ? { imageRefs: command.images } : {}),
        ...(command.runtime ? { runtime: command.runtime } : {}),
        ...(command.selectedContext ? { selectedContext: command.selectedContext } : {}),
        /* #1117: this route is the operator's own composer surface, so
           authorship is stamped HERE, server-side — never read off the body.
           Only a Viewer page is the operator; any other caller is admitted
           the same and attributed as a client of the API. */
        origin: command.origin,
      }, {
        enabled: dependencies.structuredEnabled ?? (() => structuredHostsEnabled()),
        client: () => client,
        registry: dependencies.registry ?? agentRegistry,
        kick: dependencies.kick ?? kickStructuredDeliveryQueue,
        injectionAck: dependencies.injectionAck ?? (async (conversationId, operationId) => {
          await kickStructuredDeliveryQueue(true, conversationId, operationId);
        }),
      });
      if (admitted) {
        recordDeliveryIngress(admitted.operationId, ingressAt);
        attachments.outcome = structuredAttachmentOutcome(admitted);
        if (!admitted.ok) {
          /* #2020 marks the refusals given before anything was reserved. A send
             or a steer is the same proof of absence an injection is, so the
             composer gets its words back instead of parking an unknown. */
          const refusedBeforeReservation = admitted.admission === "refused";
          return stopped(NextResponse.json({
            error: admitted.error,
            ...(refusedBeforeReservation ? { delivery: "refused" satisfies AttachmentDeliveryOutcome } : {}),
            ...(admitted.transportUncertain ? { delivery: "uncertain" satisfies AttachmentDeliveryOutcome } : {}),
            ...(admitted.code ? { code: admitted.code } : {}),
            ...(admitted.seatConversationId ? { seatConversationId: admitted.seatConversationId } : {}),
            ...(admitted.successorConversationId ? { successorConversationId: admitted.successorConversationId } : {}),
            ...(admitted.operationId ? { operationId: admitted.operationId } : {}),
            ...(admitted.receipt ? { receipt: admitted.receipt } : {}),
          }, { status: admitted.status }), "admission", refusedBeforeReservation ? "refused-before-reservation" : "failed-after-reservation");
        }
        settleMessageAuthor(authorClaim);
        /* #1131: a hold is an ACCEPTED send with a durable reservation behind
           it, so it answers with that reservation's operation id like every
           other acceptance. Without it this was the one admission a caller
           could never ask `message_receipt` about afterwards, which put
           `queued` back at the end of the story on the composer's own path. */
        if (admitted.outcome === "held") {
          /* The receipt says what the hold waits for, so the composer can
             show it at once. The hold is already durable, so a failed read
             leaves the answer without a receipt and never fails the send. */
          let send: SendReceipt | null = null;
          try {
            send = sendReceiptFor((dependencies.registry ?? agentRegistry)().deliverySnapshotForOperation(admitted.operationId), admitted.operationId);
          } catch {
            send = null;
          }
          return NextResponse.json({ held: true, operationId: admitted.operationId,
            ...(admitted.waitReason ? { waitReason: admitted.waitReason, detail: admitted.detail, deadlineAt: admitted.deadlineAt } : {}),
            ...(send ? { receipt: runtimeReceiptForSend(send) } : {}),
          }, { status: 202 });
        }
        const status = admitted.receipt.status === "pending" || admitted.receipt.status === "queued" ? 202 : 200;
        return NextResponse.json({ operationId: admitted.operationId, receipt: admitted.receipt }, { status });
      }
      /* No structured ownership. The direct command below used to own the fate
         from here, and for a SEND that is `queued` as a final answer by another
         road (#1131): the operation is admitted straight into the journal with
         no durable reservation behind it, so no receipt query can settle it and
         a lasting outage leaves it unqueryable as well as unexecuted. A send
         nothing owns is refused instead — the caller learns now, rather than
         holding an id that never becomes an answer. Controls are untouched:
         they carry no message and reserve nothing. */
      attachments.outcome = "refused";
      return stopped(refusedBeforeDispatch("structured delivery ownership is unavailable for this conversation"),
        "admission", "ownership-unavailable");
    }
    if (!client) return stopped(refusedBeforeDispatch("runtime host socket is unavailable"), "dispatch", "host-unavailable");
    /* Same fence as the queue above: the command is on the wire, so its fate is
       unknown until it answers. A transport failure or an idempotency conflict
       lands in the catch below with the attachments intact — a conflict in
       particular means an earlier attempt under this key already holds them. */
    attachments.outcome = "uncertain";
    handOff = "dispatch";
    const result = await client.command(command);
    /* The host answered, so the command was handed over: the receipt's own
       status is the composer's business, not the inbox's. Bytes stay. */
    attachments.outcome = "accepted";
    settleMessageAuthor(authorClaim);
    if (command.kind === "answer") recordConversationEvent({ actor: person, action: "question.answered", conversationId: command.conversationId });
    if (result.receipt.status === "pending" || result.receipt.status === "queued") {
      dependencies.kick?.();
    }
    if (command.kind === "send" || command.kind === "steer" || command.kind === "inject") recordDeliveryIngress(result.operationId, ingressAt);
    const status = result.receipt.status === "pending" || result.receipt.status === "queued" ? 202 : 200;
    return NextResponse.json({ operationId: result.operationId, receipt: result.receipt }, { status });
  } catch (error) {
    /* A ledger, an author claim or an origin read failed before anything was
       handed over: nothing was reserved or sent, so it is a refusal with a
       fixed reason, never an unknown fate the composer must park
       (2026-11-09). */
    if (handOff === "none") {
      attachments.outcome = "refused";
      return stopped(refusedBeforeDispatch("the send could not be recorded before delivery", { retryable: true }),
        "bookkeeping", "bookkeeping-failed");
    }
    const conflict = error instanceof RuntimeHostUnavailableError && error.code === "idempotency-conflict";
    const status = conflict ? 409 : 503;
    /* The other half of the classification (#1593): the command was on the
       wire when this threw, so the Viewer cannot say whether the host took it.
       Published as what it is, and the caller keeps every caution it has. */
    return stopped(NextResponse.json({
      error: error instanceof Error ? error.message : "runtime command failed",
      delivery: "uncertain" satisfies AttachmentDeliveryOutcome,
    }, { status }), handOff, conflict ? "idempotency-conflict" : "outcome-unknown");
  }
}

/** What the delivery record knows about a submission id before this send. A
    registry that cannot answer is read as `admitted`, which claims nothing. */
function priorSubmission(dependencies: RuntimeHttpDependencies, conversationId: string, clientMessageId: string): PriorSubmission {
  try {
    return (dependencies.registry ?? agentRegistry)().deliveryAdmissionForKey(conversationId, clientMessageId).outcome;
  } catch {
    return "admitted";
  }
}

/**
 * A runtime send/steer, with its attachments' retention attached to its fate:
 * a command TERMINALLY refused leaves no bytes in the inbox, and one that was
 * admitted — or one whose delivery could not be established — keeps them,
 * because the agent still has to open the path it was handed (#1224; see
 * `attachmentRetention.ts` for why "not ok" is the wrong key).
 */
export async function handleRuntimeCommand(
  request: NextRequest,
  kind: RuntimeOperationKind,
  dependencies: RuntimeHttpDependencies = DEFAULT_DEPENDENCIES,
): Promise<NextResponse> {
  const ingressAt = new Date().toISOString();
  const attachments: CommandAttachments = { files: [], batch: "", staged: null, leave: null, outcome: "refused", releaseAdmission: null,
    subject: null, stop: null };
  try {
    const response = await dispatchRuntimeCommand(request, kind, dependencies, attachments, ingressAt);
    const textAttachment = attachments.textAttachment && attachments.outcome !== "refused" ? attachments.textAttachment : undefined;
    const subject = attachments.subject;
    const stop = subject && response.status >= 300 ? attachments.stop : null;
    /* Recorded before the in-flight claim is released below, so a lookup that
       follows this answer finds the reason with the absence. */
    if (subject && stop) {
      const body = await response.clone().json().catch(() => ({})) as Record<string, unknown>;
      recordIngressStop({
        ...subject, ...stop, status: response.status,
        delivery: body.delivery === "refused" || body.delivery === "uncertain" ? body.delivery : null,
        ingressAt, at: new Date().toISOString(),
      });
    } else if (subject && response.status < 300) {
      forgetIngressStop(subject.conversationId, subject.clientMessageId);
    }
    if (textAttachment || stop) {
      const body = await response.json();
      return NextResponse.json({ ...body, ...(textAttachment ? { textAttachment } : {}), ...(stop ? { stop } : {}) },
        { status: response.status, headers: response.headers });
    }
    return response;
  } finally {
    /* Only what this request created, and only while no other request has
       staged it since, is released; the turn ends after that. */
    try {
      if (attachments.staged) (await import("@/lib/inboxFiles")).settleInboxFiles(attachments.staged, attachments.outcome);
    } finally {
      try {
        attachments.leave?.();
      } finally {
        /* Last, and unconditionally: this request has answered, so a lookup
           under its key may read the record it left. */
        attachments.releaseAdmission?.();
      }
    }
  }
}

export interface RuntimeOperationQueryDependencies {
  client(): RuntimeHostClient | null;
  rolledBack(): boolean;
  /** The durable settlement for this id, read through the same client the
      journal half uses so both halves describe one runtime. */
  settle(operationId: string, client: RuntimeHostClient | null): Promise<SendReceipt | null>;
}

const DEFAULT_OPERATION_QUERY_DEPENDENCIES: RuntimeOperationQueryDependencies = {
  client: runtimeHostClient,
  rolledBack: () => runtimeEventsRolledBack(),
  settle: (operationId, client) => resolveSendReceipt(operationId, { client }),
};

/**
 * What became of one operation, from the two stores that can answer.
 *
 * #1131: this used to report the delivery journal's raw state and nothing else,
 * so an accepted send answered `queued` for as long as the outage lasted and
 * 503 once the socket was gone. It settles the durable record first now — and
 * settling first is also what stopped the two answers from being written in the
 * wrong order.
 *
 * ── THE CONSISTENCY RULE ──────────────────────────────────────────────────
 *
 * **A terminal durable settlement is authoritative once it is written.** The
 * journal is preferred everywhere else: while the send is still in flight, and
 * for every operation kind the durable record knows nothing about.
 *
 * It needs a rule because the two stores can be terminal in one and open in the
 * other, by design. Settlement deliberately writes the record when the journal
 * READ succeeds and the fence WRITE fails — a host whose reads work and whose
 * writes do not must not make `queued` permanent — and in that supported half
 * outage the journal still holds the operation open. Preferring the journal
 * unconditionally answered `send: failed` beside `receipt: queued`: one query,
 * two contradictory answers, and the caller left to guess which one is safe to
 * act on. Once an answer has been settled and handed out it has to stay the
 * answer, so the settled record wins and the journal's open status is not
 * reported beside it. Nothing is lost by that: the delivery queue reads the
 * same record before it actuates anything, so the operation the journal still
 * shows as open will not be delivered later either.
 */
export async function handleRuntimeOperationQuery(
  operationId: string,
  dependencies: RuntimeOperationQueryDependencies = DEFAULT_OPERATION_QUERY_DEPENDENCIES,
): Promise<NextResponse> {
  if (dependencies.rolledBack()) {
    return NextResponse.json(
      { error: "runtime events are disabled", code: RUNTIME_PLANE_ABSENT },
      { status: 503 },
    );
  }
  if (!operationId || operationId.includes(":") || /\s/.test(operationId)) {
    return NextResponse.json({ error: "operationId is invalid" }, { status: 400 });
  }
  const client = dependencies.client();
  /* The authoritative store, and a FAILABLE read of it. A settlement that could
     not be read is not a send that was never settled: answering the journal's
     still-open status from here would re-open an answer this endpoint may
     already have handed out as terminal, so an unreadable record ends the query
     rather than being converted into `queued`. */
  const settlement = await readEvidence(
    () => dependencies.settle(operationId, client),
    "delivery settlement is unavailable",
  );
  const send = settlement.readable ? settlement.value : null;
  /* The rule above, applied before anything can contradict it. */
  /* What the delivery is waiting on, beside the receipt: it explains the
     wait and decides nothing. */
  const progress = readDeliveryProgress([operationId]).get(operationId) ?? null;
  const explained = progress ? { progress } : {};
  if (send && send.state !== "in-flight") {
    return NextResponse.json({ operationId, receipt: runtimeReceiptForSend(send), send, ...explained });
  }
  /* An absent plane and an unreachable one stay distinct answers: only the
     first carries the code, and reporting a dead socket as a rolled-back plane
     is what makes an outage look like a configuration. */
  let unreachable: string | null = null;
  if (client) {
    try {
      const result = await client.operationStatus(operationId);
      /* A journal answer that is itself TERMINAL is proof on its own, and the
         record is projected from it, so the two cannot disagree about it. An
         open one can, which is exactly the case the unreadable record has to
         stop. */
      // A second journal read must not undo the identity check that left
      // settlement open. The caller can keep checking the same operation.
      if (result && send?.turnId && journalVerdict(result.receipt.status, result.receipt.reason)?.state === "delivered"
        && !matchesInputReceipt(send.turnId, send, result)) {
        return NextResponse.json({ operationId, delivery: "uncertain", retryable: true }, { status: 503 });
      }
      if (result && (settlement.readable || journalVerdict(result.receipt.status, result.receipt.reason))) {
        return NextResponse.json({
          operationId: result.operationId,
          receipt: result.receipt,
          ...(send ? { send } : {}),
          ...explained,
        });
      }
    } catch (error) {
      unreachable = error instanceof Error ? error.message : "runtime host is unavailable";
    }
  }
  /* The journal could not answer. The durable delivery record still can, and
     for an accepted send that is the whole point of settling it there. */
  if (send?.kind === "inject") {
    return NextResponse.json({ operationId, delivery: "uncertain", retryable: true }, { status: 503 });
  }
  if (send) return NextResponse.json({ operationId, receipt: runtimeReceiptForSend(send), send, ...explained });
  if (!settlement.readable) {
    /* Neither store gave a usable answer, and one of them was never read. That
       is not an operation nobody admitted, so it must not be answered as one. */
    return NextResponse.json({ error: settlement.reason, retryable: true }, { status: 503 });
  }
  if (unreachable) return NextResponse.json({ error: unreachable }, { status: 503 });
  if (!client) {
    return NextResponse.json(
      { error: "runtime host socket is unavailable", code: RUNTIME_PLANE_ABSENT },
      { status: 503 },
    );
  }
  return NextResponse.json({ error: "operation not found" }, { status: 404 });
}

export async function handleRuntimeDiscard(
  request: NextRequest,
  operationId: string,
  dependencies: RuntimeRetryHttpDependencies = DEFAULT_RETRY_DEPENDENCIES,
): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(request);
  if (rejection) return rejection;
  if (!dependencies.enabled()) return NextResponse.json({ error: "structured hosts are disabled" }, { status: 503 });
  if (!operationId || operationId.includes(":") || /\s/.test(operationId)) {
    return NextResponse.json({ error: "operationId is invalid" }, { status: 400 });
  }
  const client = dependencies.client();
  if (!client) return NextResponse.json({ error: "runtime host socket is unavailable" }, { status: 503 });
  try {
    const current = await readEvidence(
      () => client.operationStatus(operationId, { currentRetryLeaf: true }),
      "runtime operation status is unavailable",
    );
    if (!current.readable) return NextResponse.json({ error: current.reason, retryable: true }, { status: 503 });
    if (!current.value) return NextResponse.json({ error: "operation not found" }, { status: 404 });
    let operation = current.value;
    if (operation.receipt.kind !== "send" && operation.receipt.kind !== "steer") {
      return NextResponse.json({ error: "runtime operation does not support discard" }, { status: 409 });
    }
    if (!operation.receipt.conversationId.startsWith("conversation_")) {
      return NextResponse.json({ error: "runtime operation has no delivery reservation" }, { status: 409 });
    }
    const registry = (dependencies.registry ?? agentRegistry)();
    const presentationOperationId = operation.receipt.presentationOperationId ?? operation.operationId;
    const deliveryRecord = sendReceiptFor(registry.deliverySnapshotForOperation(presentationOperationId), presentationOperationId);
    const settleDelivered = async () => {
      /* Off the loop; refused, the answer still reports the journal's
         delivery and the queue's projection or the sweep writes it. */
      if (operation.receipt.conversationId.startsWith("conversation_")) {
        const settledOperationId = operation.receipt.presentationOperationId ?? operation.operationId;
        const settledConversationId = operation.receipt.conversationId as `conversation_${string}`;
        await registry.deliveryWrite({ label: "delivery.settle", operationId: settledOperationId },
          () => registry.recordDeliveryOutcomeForOperation(settledConversationId, settledOperationId, "delivered"));
      }
      return NextResponse.json({
        operationId: operation.operationId,
        receipt: runtimePresentationReceipt(operation.receipt),
      });
    };
    if (journalVerdict(operation.receipt.status, operation.receipt.reason)?.state === "delivered") return await settleDelivered();
    if (operation.receipt.status === "delivering" || operation.receipt.status === "applying") {
      return NextResponse.json({
        error: "runtime delivery is being handed over to the agent",
        operationId: operation.operationId,
        receipt: runtimePresentationReceipt(operation.receipt),
      }, { status: 409 });
    }
    let disposition: "lost" | "unverified" = "unverified";
    if (operation.receipt.status === "pending" || operation.receipt.status === "queued") {
      try {
        operation = await client.transitionOperation(
          operation.operationId,
          "failed",
          { reason: SEND_DISCARDED_REASON },
          { fromStatuses: DISCARDABLE_RECEIPT_STATUSES },
        );
        if (deliveryRecord?.duplicateRisk !== true) disposition = "lost";
      } catch (error) {
        if (error instanceof Error && /runtime delivery (?:discard|retry) already won/.test(error.message)) {
          throw error;
        }
        const moved = await client.operationStatus(operation.operationId);
        if (!moved) throw error;
        operation = moved;
        if (journalVerdict(operation.receipt.status, operation.receipt.reason)?.state === "delivered") return await settleDelivered();
        if (operation.receipt.status === "delivering" || operation.receipt.status === "applying") {
          return NextResponse.json({
            error: "runtime delivery is being handed over to the agent",
            operationId: operation.operationId,
            receipt: runtimePresentationReceipt(operation.receipt),
          }, { status: 409 });
        }
        if (operation.receipt.status !== "uncertain"
          && !(operation.receipt.status === "failed" && operation.receipt.reason === SEND_DISCARDED_REASON)) {
          throw error;
        }
      }
    } else if (operation.receipt.status !== "uncertain"
      && !(operation.receipt.status === "failed" && operation.receipt.reason === SEND_DISCARDED_REASON)
      && !(deliveryRecord?.state === "failed" && deliveryRecord.duplicateRisk)) {
      return NextResponse.json({ error: "delivery outcome is already resolved" }, { status: 409 });
    } else {
      const claim = await client.claimDeliveryAction(operation.operationId, "discard");
      if (claim.winner !== "discard") {
        return NextResponse.json({
          error: `runtime delivery ${claim.winner} already won; discard refused`,
        }, { status: 409 });
      }
    }
    /* Off the loop. Refused, nothing was recorded and the answer below is the
       existing retryable one: the journal already holds the discard, and a
       repeated discard converges on it. */
    const discardedConversationId = operation.receipt.conversationId as `conversation_${string}`;
    await registry.deliveryWrite({ label: "delivery.discard", operationId: presentationOperationId },
      () => registry.discardDeliveryForOperation(discardedConversationId, presentationOperationId, SEND_DISCARDED_REASON, disposition));
    const settled = sendReceiptFor(registry.deliverySnapshotForOperation(presentationOperationId), presentationOperationId);
    if (!settled || settled.state !== "failed" || settled.reason !== SEND_DISCARDED_REASON) {
      return NextResponse.json({
        error: "delivery discard could not be recorded durably",
        retryable: true,
      }, { status: 503 });
    }
    try { await client.acknowledgeTerminalProjection?.([operation.operationId]); }
    catch { /* The journal retains the receipt; startup reconciliation acknowledges it. */ }
    const receipt = runtimeReceiptForSend(settled);
    return NextResponse.json({
      operationId: presentationOperationId,
      receipt: {
        ...receipt,
        ...(operation.receipt.text ? { text: operation.receipt.text } : {}),
      },
      send: settled,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "runtime operation discard failed";
    const status = /unknown/.test(message)
      ? 404
      : /runtime delivery (?:discard|retry) already won|cannot discard after|moved before its transition/.test(message)
        ? 409
        : 503;
    return NextResponse.json({ error: message }, { status });
  }
}

export async function handleRuntimeRetry(
  request: NextRequest,
  operationId: string,
  dependencies: RuntimeRetryHttpDependencies = DEFAULT_RETRY_DEPENDENCIES,
  authorize: () => void = () => {},
): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(request);
  if (rejection) return rejection;
  if (!dependencies.enabled()) return NextResponse.json({ error: "structured hosts are disabled" }, { status: 503 });
  if (!operationId || operationId.includes(":") || /\s/.test(operationId)) {
    return NextResponse.json({ error: "operationId is invalid" }, { status: 400 });
  }
  const client = dependencies.client();
  if (!client) return NextResponse.json({ error: "runtime host socket is unavailable" }, { status: 503 });
  try {
    let nextIdempotencyKey: string | undefined;
    let action: "retry-uncertain" | undefined;
    const rawBody = await request.text();
    if (rawBody.trim()) {
      let value: { idempotencyKey?: unknown; action?: unknown };
      try {
        const parsed = JSON.parse(rawBody) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
        }
        value = parsed as { idempotencyKey?: unknown; action?: unknown };
      } catch {
        return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
      }
      if (value.idempotencyKey !== undefined) {
        if (typeof value.idempotencyKey !== "string"
          || !value.idempotencyKey.trim()
          || value.idempotencyKey.length > 200
          || /[\r\n]/.test(value.idempotencyKey)) {
          return NextResponse.json({ error: "idempotencyKey is invalid" }, { status: 400 });
        }
        nextIdempotencyKey = value.idempotencyKey;
      }
      if (value.action !== undefined) {
        if (value.action !== "retry-uncertain") {
          return NextResponse.json({ error: "runtime retry action is invalid" }, { status: 400 });
        }
        action = value.action;
      }
      if (action && nextIdempotencyKey) {
        return NextResponse.json({ error: "uncertain retry keeps the original idempotency key" }, { status: 400 });
      }
    }
    const retryRegistry = (dependencies.registry ?? agentRegistry)();
    const recordRetryAttempt = dependencies.recordRetryAttempt
      ?? ((previousOperationId: string, retryOperationId: string) => recordDeliveryRetryAttempt(retryRegistry, previousOperationId, retryOperationId));
    /* The attempt this call is about, and a FAILABLE read of it. Only a read
       that COMPLETED and found nothing may answer `operation not found`: the
       catch below classifies by message, and an outage whose message happens to
       carry the journal's word for a missing operation would otherwise tell a
       caller its send never existed. Unreadable ends the call retryably. */
    const status = await readEvidence(
      () => client.operationStatus(operationId, { currentRetryLeaf: true }),
      "runtime operation status is unavailable",
    );
    if (!status.readable) return NextResponse.json({ error: status.reason, retryable: true }, { status: 503 });
    let previous = status.value;
    if (!previous) return NextResponse.json({ error: "operation not found" }, { status: 404 });
    if (previous.receipt.kind !== "send" && previous.receipt.kind !== "steer") {
      return NextResponse.json({ error: "runtime operation does not support retry" }, { status: 409 });
    }
    if (previous.receipt.status === "failed" && previous.receipt.reason === SEND_DISCARDED_REASON) {
      const claim = await client.claimDeliveryAction(previous.operationId, "retry");
      return NextResponse.json({
        error: `runtime delivery ${claim.winner} already won; retry refused`,
      }, { status: 409 });
    }
    const registry = (dependencies.registry ?? agentRegistry)();
    const recipientSnapshot = registry.conversationDeliverySnapshot({ conversationId: previous.receipt.conversationId });
    const recipientIds = conversationIdsResolvingTo(recipientSnapshot,
      resolveConversationAlias(recipientSnapshot, previous.receipt.conversationId as `conversation_${string}`));
    const recipientRefusal = () => orchestratorRecipientRefusal(recipientIds,
      id => resolveConversationAlias(recipientSnapshot, id as `conversation_${string}`));
    const warmRecipientAuthority = async () => {
      authorize();
      const refusal = await orchestratorRecipientRefusalAsync(recipientIds,
        id => resolveConversationAlias(recipientSnapshot, id as `conversation_${string}`));
      if (refusal) throw Object.assign(new DeliveryAdmissionRefusedError("orchestrator-recipient-revoked"), {
        message: refusal.error, status: refusal.status, successorConversationId: refusal.successorConversationId,
      });
    };
    const recipientGuard = () => {
      authorize();
      const refusal = recipientRefusal();
      if (refusal) throw Object.assign(new DeliveryAdmissionRefusedError("orchestrator-recipient-revoked"),
        { message: refusal.error, status: refusal.status, successorConversationId: refusal.successorConversationId });
    };
    const deliverySnapshot = registry.deliverySnapshotForOperation(previous.operationId);
    if (await confirmedSend(registry.readOnlySnapshot(), previous.operationId)) {
      const confirmed = await resolveSendReceipt(previous.operationId, { registry, client });
      if (confirmed?.state === "delivered") {
        return NextResponse.json({ operationId: previous.operationId,
          receipt: runtimeReceiptForSend(confirmed), send: confirmed });
      }
    }
    const deliveryRecord = sendReceiptFor(deliverySnapshot, previous.operationId);
    if (previous.operationId === operationId
      && previous.receipt.status !== "failed"
      && previous.receipt.status !== "rejected"
      && deliveryRecord?.state === "failed"
      && deliveryRecord.resend === "safe") {
      /* A migration can cancel a held, never-actuated reservation while its
         journal operation still reads queued. The durable record proves a
         resend is safe, so fence the stale journal operation before asking it
         to mint the fresh attempt. Unknown-fate deliveries never enter here. */
      previous = await client.transitionOperation(operationId, "failed", { reason: deliveryRecord.reason });
    }
    if (deliveryRecord?.reason === SEND_DISCARDED_REASON) {
      return NextResponse.json({ error: "discarded runtime operations cannot retry" }, { status: 409 });
    }
    /* Only the composer's explicit unknown-fate action authorizes this path.
       Durable ambiguity identifies which identity must be preserved; it cannot
       act as retry authority by itself. */
    if (action === "retry-uncertain") {
      if (previous.operationId !== operationId) {
        return NextResponse.json({ error: "uncertain retry must target its original operation" }, { status: 409 });
      }
      if (previous.receipt.status === "delivering" || previous.receipt.status === "applying") {
        return NextResponse.json({
          error: "runtime delivery is being handed over to the agent",
          operationId,
          receipt: runtimePresentationReceipt(previous.receipt),
        }, { status: 409 });
      }
      if (!deliveryRecord) {
        return NextResponse.json({ error: "runtime operation has no delivery reservation" }, { status: 409 });
      }
      if (deliveryRecord.state === "delivered"
        || (deliveryRecord.state === "failed" && deliveryRecord.resend !== "verify-first")) {
        return NextResponse.json({
          operationId,
          receipt: runtimeReceiptForSend(deliveryRecord),
          send: deliveryRecord,
        });
      }
      const progress = dependencies.progress === undefined ? ownedDeliveryProgressStore() : dependencies.progress;
      /* A queue may hold the section while a host read or dispatch stalls.
         A replay that needs no mutation answers without waiting for it. */
      if ((previous.receipt.status === "queued" || previous.receipt.status === "pending") && deliveryRecord.state === "in-flight") {
        const row = deliverySnapshot.heldDeliveries[deliverySnapshot.deliveryOperationOwners[operationId]?.deliveryId ?? ""];
        if (row) recordAdmissionWait(progress, registry, row, { reason: "queued", nextWakeMs: STRUCTURED_DELIVERY_TIMING.retryMs });
        dependencies.kick();
        return NextResponse.json({ operationId, receipt: runtimePresentationReceipt(previous.receipt) }, { status: 202 });
      }
      /* Re-read after taking the section: a concurrent replay may already have
         rearmed the original operation. Its active record and clocks stand. */
      return await withConversationActuation(registry.canonicalConversationId(deliveryRecord.conversationId as `conversation_${string}`), async (lease) => {
        lease.act(operationId);
        const current = await client.operationStatus(operationId);
        if (!current) return NextResponse.json({ error: "operation not found" }, { status: 404 });
        const snapshot = registry.deliverySnapshotForOperation(operationId);
        const send = sendReceiptFor(snapshot, operationId);
        if (current.receipt.status === "delivering" || current.receipt.status === "applying") {
          return NextResponse.json({ error: "runtime delivery is being handed over to the agent" }, { status: 409 });
        }
        if ((current.receipt.status === "pending" || current.receipt.status === "queued") && send?.state === "in-flight") {
          const row = snapshot.heldDeliveries[snapshot.deliveryOperationOwners[operationId]?.deliveryId ?? ""];
          if (row) recordAdmissionWait(progress, registry, row, { reason: "queued", nextWakeMs: STRUCTURED_DELIVERY_TIMING.retryMs });
          dependencies.kick();
          return NextResponse.json({ operationId, receipt: runtimePresentationReceipt(current.receipt) }, { status: 202 });
        }
        await warmRecipientAuthority();
        recipientGuard();
        const claim = await client.claimDeliveryAction(operationId, "retry");
        if (claim.winner !== "retry") return NextResponse.json({ error: `runtime delivery ${claim.winner} already won; retry refused` }, { status: 409 });
        const rearmed = await registry.deliveryWrite({ label: "delivery.rearm", operationId },
          () => { recipientGuard(); return registry.rearmUncertainDeliveryForOperation(operationId); });
        if (!rearmed.acquired) return NextResponse.json({ error: "the delivery record's write lock is busy; nothing was re-armed", retryable: true }, { status: 503 });
        if (!rearmed.value) return NextResponse.json({ error: "runtime operation has no delivery reservation" }, { status: 409 });
        const { reservation, rearmed: newAuthorization } = rearmed.value;
        if (reservation.state === "delivered" || reservation.state === "failed") {
          const settled = sendReceiptFor(registry.deliverySnapshotForOperation(operationId), operationId);
          return settled ? NextResponse.json({ operationId, receipt: runtimeReceiptForSend(settled), send: settled })
            : NextResponse.json({ error: "delivery outcome is already resolved" }, { status: 409 });
        }
        const progressBeforeRearm = (() => {
          try { return progress?.get(operationId) ?? null; }
          catch { return null; }
        })();
        const standing = admissionRecordStanding(progress, operationId, (record) => record.executorId === null);
        const reopened = newAuthorization
          ? recordRearm(progress, registry, reservation, { reason: "checking", detail: "re-arming the delivery in the runtime journal", nextWakeMs: STRUCTURED_DELIVERY_TIMING.retryMs })
          : standing.standing !== "leave"
            ? recordWait(progress, registry, reservation, { reason: "checking", detail: "re-arming the delivery in the runtime journal", nextWakeMs: STRUCTURED_DELIVERY_TIMING.retryMs })
            : null;
        const deferred = (reason: "checking" | "evidence-unreadable", detail: string) => {
          if (stillOwnsRecord(progress, operationId, reopened)) recordWait(progress, registry, reservation,
            { reason, detail, nextWakeMs: STRUCTURED_DELIVERY_TIMING.retryMs });
          dependencies.kick();
        };
        let result;
        try {
          if (reservation.state === "assigned" && reservation.generationId) {
            const claim = await registry.beginDeliveryAttemptOffLoop(operationId, reservation.id, reservation.generationId);
            if (!claim.acquired || !claim.value) {
              deferred(claim.acquired ? "evidence-unreadable" : "checking", claim.acquired
                ? "delivery reservation ownership changed before retry admission"
                : "the delivery record's write lock stayed held before retry admission");
              return NextResponse.json({ error: "delivery reservation ownership changed before retry admission", retryable: true }, { status: 503 });
            }
          }
          const refusal = recipientRefusal();
          if (refusal) {
            if (progressBeforeRearm?.terminal?.state === "uncertain"
              && stillOwnsRecord(progress, operationId, reopened)) {
              progress?.settle?.(operationId, "uncertain", progressBeforeRearm.terminal.reason);
            }
            return NextResponse.json(refusal, { status: refusal.status });
          }
          result = current.receipt.status !== "pending" && current.receipt.status !== "queued"
            ? await client.retryOperation(operationId) : current;
        } catch (error) {
          deferred("evidence-unreadable", `${RETRY_UNACKNOWLEDGED}: ${error instanceof Error ? error.message : String(error)}`);
          throw error;
        }
        if ((result.receipt.status === "queued" || result.receipt.status === "pending")
          && stillOwnsRecord(progress, operationId, reopened)) recordWait(progress, registry, reservation,
          { reason: "queued", nextWakeMs: STRUCTURED_DELIVERY_TIMING.retryMs });
        dependencies.kick();
        return NextResponse.json({ operationId, receipt: runtimePresentationReceipt(result.receipt) }, { status: 202 });
      });
    }
    if (previous.receipt.status !== "failed" && previous.receipt.status !== "rejected") {
      if (previous.operationId !== operationId) {
        /* The network replay: an earlier call's response was lost, and the
           journal converges this one onto the SAME attempt. The id is still an
           id this response is handing out, so it needs the same durable row the
           fresh admission needs — this path used to return the leaf without
           persisting anything at all, so a lost response was enough to leave a
           caller holding an id no query and no deadline could ever settle. The
           record is idempotent: the row an earlier call wrote is the row this
           one finds. */
        const recorded = await readEvidence(
          () => recordRetryAttempt(previous.receipt.presentationOperationId ?? operationId, previous.operationId),
          RETRY_RECORD_UNAVAILABLE,
        );
        if (!recorded.readable || !recorded.value) return retryRecordUnavailable(recorded);
        const status = previous.receipt.status === "pending"
          || previous.receipt.status === "queued"
          || previous.receipt.status === "delivering"
          ? 202
          : 200;
        if (status === 202) {
          const progress = dependencies.progress === undefined ? ownedDeliveryProgressStore() : dependencies.progress;
          const owner = retryRegistry.deliverySnapshotForOperation(previous.operationId).deliveryOperationOwners[previous.operationId];
          if (owner && admissionRecordStanding(progress, previous.operationId, retryRouteWrote).standing === "fresh") {
            recordDirectWait(progress, retryRegistry, owner, { reason: "queued", nextWakeMs: STRUCTURED_DELIVERY_TIMING.retryMs });
          }
          dependencies.kick();
        }
        return NextResponse.json({
          operationId: previous.operationId,
          receipt: runtimePresentationReceipt(previous.receipt),
        }, { status });
      }
      return NextResponse.json({ error: "only terminal failed runtime operations can start a new attempt" }, { status: 409 });
    }
    nextIdempotencyKey ??= terminalRetryIdempotencyKey(previous.operationId);
    const recover = dependencies.recover ?? recoverDeadStructuredConversation;
    await warmRecipientAuthority();
    const refusedBeforeRecovery = recipientRefusal();
    if (refusedBeforeRecovery) return NextResponse.json(refusedBeforeRecovery, { status: refusedBeforeRecovery.status });
    const recovered = await recover(
      { path: "", conversationId: previous.receipt.conversationId, admissionGuard: recipientGuard },
      { client, registry },
    );
    if (!recovered || recovered.conversationId !== previous.receipt.conversationId) {
      return NextResponse.json({
        error: "structured recovery ownership is unavailable",
        retryable: true,
      }, { status: 503 });
    }
    await warmRecipientAuthority();
    const refusedAfterRecovery = recipientRefusal();
    if (refusedAfterRecovery) return NextResponse.json(refusedAfterRecovery, { status: refusedAfterRecovery.status });
    await dependencies.republish?.(previous.receipt.conversationId);
    await warmRecipientAuthority();
    const refusedAfterRepublish = recipientRefusal();
    if (refusedAfterRepublish) return NextResponse.json(refusedAfterRepublish, { status: refusedAfterRepublish.status });
    /* A2: the attempt's row and its record exist BEFORE the retry command
       leaves the process, under the id the journal gives the attempt. A lost
       reply then leaves an attempt the settlement can end and the record can
       explain; a refused row sends nothing. An attempt the journal refused
       outright ended `lost`, and a new explicit retry reopens it. */
    const presentationOperationId = previous.receipt.presentationOperationId ?? previous.operationId;
    const attemptOperationId = terminalRetryOperationId(previous.operationId);
    let reservationRefusal: DeliveryAdmissionRefusedError | null = null;
    const preRecorded = await readEvidence(
      async () => {
        if (dependencies.recordRetryAttempt) {
          return dependencies.recordRetryAttempt(presentationOperationId, attemptOperationId);
        }
        try {
          return await recordDeliveryRetryAttempt(retryRegistry, presentationOperationId, attemptOperationId, true, recipientGuard);
        } catch (error) {
          /* The guard runs before the reservation mutation. Preserve that
             proven refusal; other write failures remain unreadable evidence. */
          if (!(error instanceof DeliveryAdmissionRefusedError)) throw error;
          reservationRefusal = error;
          return false;
        }
      },
      RETRY_RECORD_UNAVAILABLE,
    );
    if (reservationRefusal) throw reservationRefusal;
    if (!preRecorded.readable || !preRecorded.value) return retryRecordUnavailable(preRecorded);
    const attemptProgress = dependencies.progress === undefined ? ownedDeliveryProgressStore() : dependencies.progress;
    const attemptOwner = retryRegistry.deliverySnapshotForOperation(attemptOperationId).deliveryOperationOwners[attemptOperationId] ?? null;
    if (attemptOwner?.terminalState === null && attemptProgress?.get(attemptOperationId)?.terminal && attemptProgress.rearm) {
      attemptProgress.rearm(attemptOperationId, attemptOwner.runtimeConversationId, {
        waitReason: "checking", detail: ADMITTING_RETRY, nextWakeMs: STRUCTURED_DELIVERY_TIMING.retryMs,
        originalKey: attemptOwner.clientMessageId, admittedAt: attemptOwner.createdAt, kind: attemptOwner.command.kind,
      });
    }
    /* A repeat that finds the attempt's record carries on the one this route
       wrote, and leaves one the queue already leads as it stands. */
    const attemptStanding = attemptOwner
      ? admissionRecordStanding(attemptProgress, attemptOperationId, retryRouteWrote)
      : null;
    let attemptRecorded = !attemptOwner || !attemptStanding
      ? null
      : attemptStanding.standing === "fresh"
        ? recordDirectWait(attemptProgress, retryRegistry, attemptOwner, { reason: "checking", detail: ADMITTING_RETRY, nextWakeMs: STRUCTURED_DELIVERY_TIMING.retryMs })
        : attemptStanding.standing === "continue" ? attemptStanding.record : null;
    /* Every post-reservation recovery wait belongs to this attempt. Carry the
       last written step forward so a later acknowledgement or error cannot
       replace a record the queue advanced meanwhile. */
    const step = async <T>(reason: "recovering-host" | "checking", detail: string, work: () => Promise<T>): Promise<T> => {
      if (attemptOwner && stillOwnsRecord(attemptProgress, attemptOperationId, attemptRecorded)) {
        attemptRecorded = recordDirectWait(attemptProgress, retryRegistry, attemptOwner,
          { reason, detail, nextWakeMs: STRUCTURED_DELIVERY_TIMING.retryMs });
      }
      const written = attemptRecorded;
      const timer = setTimeout(() => {
        if (stillOwnsRecord(attemptProgress, attemptOperationId, written)) attemptProgress?.stalled?.(attemptOperationId);
      }, STRUCTURED_DELIVERY_TIMING.stallMs);
      timer.unref?.();
      try { return await work(); } finally { clearTimeout(timer); }
    };
    const retry = () => {
      recipientGuard();
      return client.retryOperation(previous.operationId, nextIdempotencyKey, {
        requireHostedConversationId: previous.receipt.conversationId,
      });
    };
    let result: Awaited<ReturnType<typeof retry>>;
    try {
      await warmRecipientAuthority();
      recipientGuard();
      try {
        result = await retry();
      } catch (error) {
        if (!(error instanceof Error)
          || error.message !== "structured recovery ownership changed before retry admission") throw error;
        const converged = await step("recovering-host", "recovering the host before retry admission", () => recover(
          { path: "", conversationId: previous.receipt.conversationId, admissionGuard: recipientGuard }, { client, registry },
        ));
        if (!converged || converged.conversationId !== previous.receipt.conversationId) {
          throw new Error("structured recovery ownership is unavailable");
        }
        await step("checking", "publishing the recovered host before retry admission", async () => dependencies.republish?.(previous.receipt.conversationId));
        result = await step("checking", ADMITTING_RETRY, retry);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attemptOwner && (definitiveRuntimeRefusal(error) || error instanceof DeliveryAdmissionRefusedError)) {
        /* The journal refused it: nothing was admitted under the attempt's id. */
        await retryRegistry.deliveryWrite({ label: "delivery.settle", operationId: attemptOperationId },
          () => retryRegistry.settleDirectAdmission(attemptOperationId, "failed", message, "lost"));
        attemptProgress?.settle?.(attemptOperationId, "failed", message);
      } else if (attemptOwner) {
        /* It may have reached the journal: the record says why it waits, the
           attempt is counted, and the queue is woken to list it. Written only
           over the record this route wrote: a queue that already listed the
           attempt owns it. */
        if (stillOwnsRecord(attemptProgress, attemptOperationId, attemptRecorded)) recordDirectWait(attemptProgress, retryRegistry, attemptOwner, {
          reason: "evidence-unreadable",
          detail: `${RETRY_UNACKNOWLEDGED}: ${message}`,
          attempted: true,
          nextWakeMs: STRUCTURED_DELIVERY_TIMING.retryMs,
        });
        dependencies.kick();
      }
      throw error;
    }
    if (attemptOwner && attemptRecorded && result.operationId === attemptOperationId
      && (result.receipt.status === "queued" || result.receipt.status === "pending")
      && attemptProgress && stillAtStep(attemptProgress.get(attemptOperationId), attemptRecorded)) {
      recordDirectWait(attemptProgress, retryRegistry, attemptOwner, { reason: "queued", nextWakeMs: STRUCTURED_DELIVERY_TIMING.retryMs });
    }
    /* Before the queue is kicked, and before the id leaves this process: the
       attempt gets a durable record keyed by the id the caller is handed
       (#1131). Without it that id named nothing — a query during a runtime
       outage found no record to answer from, no deadline could end it, and the
       delivery queue's own fence, which reads this record, had nothing to read.
       It starts non-terminal, so the attempt keeps its intended eligibility for
       one fresh execution; once the deadline settles it, the same fence is what
       stops a late recovery from delivering it after the caller was told it had
       not arrived.

       The write is failable and its result was ignored, which made the record
       best-effort and the id in the caller's hand an orphan whenever it did not
       land. A row that was not written and a row whose write could not be read
       are the same answer here: the id does not leave this process. The attempt
       itself is idempotent under its own key, so a caller that retries after
       this refusal converges on the same leaf through the replay path above and
       gets the id once the row exists. */
    const recorded = await readEvidence(
      () => recordRetryAttempt(previous.receipt.presentationOperationId ?? previous.operationId, result.operationId),
      RETRY_RECORD_UNAVAILABLE,
    );
    if (!recorded.readable || !recorded.value) return retryRecordUnavailable(recorded);
    dependencies.kick();
    return NextResponse.json({
      operationId: result.operationId,
      receipt: runtimePresentationReceipt(result.receipt),
    }, { status: 202 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "runtime operation retry failed";
    let status = 503;
    if (error instanceof DeliveryAdmissionRefusedError) status = "status" in error && error.status === 503 ? 503 : 409;
    else if (error instanceof RuntimeHostUnavailableError && error.code === "idempotency-conflict") status = 409;
    else if (/unknown/.test(message)) status = 404;
    else if (/only failed|terminal failed|fresh idempotency|does not support|runtime delivery (?:discard|retry) already won/.test(message)) status = 409;
    const retryable = message === "structured recovery ownership changed before retry admission";
    return NextResponse.json({ error: message, ...(retryable ? { retryable: true } : {}),
      ...(error instanceof DeliveryAdmissionRefusedError && "successorConversationId" in error
        ? { successorConversationId: error.successorConversationId } : {}),
    }, { status });
  }
}

export interface RuntimeAdmissionQueryDependencies {
  enabled(): boolean;
  registry(): AgentRegistry;
  /** What became of an operation the lookup found, so an admitted key can hand
      back the receipt the caller would otherwise have to ask for separately. */
  query(operationId: string): Promise<NextResponse>;
  /** Whether a send under this exact key is still being admitted in this
      process, which makes any absence in the record meaningless. */
  sendInFlight(conversationId: string, clientMessageId: string): boolean;
}

const DEFAULT_ADMISSION_QUERY_DEPENDENCIES: RuntimeAdmissionQueryDependencies = {
  enabled: runtimeEventsEnabled,
  registry: agentRegistry,
  query: (operationId) => handleRuntimeOperationQuery(operationId),
  sendInFlight: (conversationId, clientMessageId) => admissionInFlight(conversationId, clientMessageId),
};

/**
 * The keys whose send is between "the request arrived" and "the request
 * answered", in this process.
 *
 * The record a lookup reads is written DURING that window, not at its start,
 * so a lookup landing inside it sees a registry with nothing under the key and
 * would otherwise call that proof of non-execution — while the send it is
 * asking about is still on its way to the host. Counted rather than flagged,
 * because the same key can legitimately be in flight twice (a replay of an
 * admitted send answers from its reservation), and released in a `finally` so
 * a throw cannot leave a key claimed for ever.
 */
const admissionsInFlight = new Map<string, number>();

function admissionKey(conversationId: string, clientMessageId: string): string {
  return `${conversationId}\u0000${clientMessageId}`;
}

function claimAdmissionInFlight(conversationId: string, clientMessageId: string): () => void {
  const key = admissionKey(conversationId, clientMessageId);
  admissionsInFlight.set(key, (admissionsInFlight.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (admissionsInFlight.get(key) ?? 1) - 1;
    if (remaining > 0) admissionsInFlight.set(key, remaining);
    else admissionsInFlight.delete(key);
  };
}

export function admissionInFlight(conversationId: string, clientMessageId: string): boolean {
  return (admissionsInFlight.get(admissionKey(conversationId, clientMessageId)) ?? 0) > 0;
}

/**
 * WAS THIS MESSAGE EVER ADMITTED? — asked under its ORIGINAL key, answered
 * without sending anything.
 *
 * A browser that loses the response to `POST /api/runtime/send` knows only
 * that it asked. The message may be durably admitted and on its way, or it may
 * never have reached the journal at all, and those two need opposite actions.
 * Re-posting the send to find out is the one thing that must not happen: under
 * a key the server already admitted the POST is a second request against a
 * message that is already being delivered, and the safety contract for an
 * unknown outcome is a LOOKUP, never a resend.
 *
 * So this is a read. It takes the conversation and the client message id the
 * attempt was stamped with, and answers with one of three words:
 *
 * - `admitted` — a reservation or an operation owner exists under that exact
 *   key. The operation id comes back with it, and with it whatever the
 *   operation query can say about its fate. Nothing may be resent.
 * - `not-executed` — the registry was read, holds NO record under the key, and
 *   its record of this conversation is complete: no retention boundary stands
 *   between the question and the answer. Admission writes the reservation
 *   before anything reaches a host, so a send that ever started left a row
 *   behind, and here there is none. Only this answer authorizes a later
 *   attempt.
 * - `unknown` — the registry could not be read, the plane is off, a POST under
 *   this very key is still in flight, or the conversation's evidence has been
 *   compacted past the point where absence means anything. The attempt keeps
 *   its uncertainty and its bytes, and the caller may ask again. Absence that
 *   was never actually observed — or that a bounded record could have
 *   swallowed — is not evidence of anything.
 */
export async function handleRuntimeAdmissionQuery(
  request: NextRequest,
  dependencies: RuntimeAdmissionQueryDependencies = DEFAULT_ADMISSION_QUERY_DEPENDENCIES,
): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(request);
  if (rejection) return rejection;
  const conversationId = request.nextUrl.searchParams.get("conversationId") ?? "";
  const clientMessageId = request.nextUrl.searchParams.get("clientMessageId") ?? "";
  if (!/^conversation_[a-zA-Z0-9_-]+$/.test(conversationId)) {
    return NextResponse.json({ error: "conversationId is invalid" }, { status: 400 });
  }
  if (!clientMessageId.trim()) {
    return NextResponse.json({ error: "clientMessageId is required" }, { status: 400 });
  }
  if (!dependencies.enabled()) {
    return NextResponse.json({ outcome: "unknown", error: "runtime events are disabled" }, { status: 200 });
  }
  /* A POST under this key that has not finished is the other way absence
     lies: the send may be inside its own admission right now, with the
     reservation a microsecond away from existing. Asked before the record is
     read — the claim is released only when the request that took it has
     answered — so a lookup that races the send it is asking about can never
     be told that nothing was sent. */
  if (dependencies.sendInFlight(conversationId, clientMessageId.trim())) {
    return NextResponse.json({
      outcome: "unknown",
      reason: "a send under this key is still in flight, so its record is not settled yet",
    }, { status: 200 });
  }
  const record = await readEvidence(
    async () => dependencies.registry().deliveryAdmissionForKey(conversationId, clientMessageId.trim()),
    "the delivery record could not be read",
  );
  /* An unreadable registry is the `unknown` case and it answers 200: the caller
     is not being told something went wrong with its request, it is being told
     the question has no answer yet. A 503 here reads as a failed lookup the
     client should convert into a failure, which is exactly the misreading that
     loses the operator's message. */
  if (!record.readable) {
    return NextResponse.json({ outcome: "unknown", reason: record.reason }, { status: 200 });
  }
  const admission = record.value;
  if (admission.outcome === "unknown") {
    /* The registry answered, and what it answered is that its own retention
       cannot settle the question. Same word, same 200, same consequence: ask
       again, never send again. */
    return NextResponse.json({ outcome: "unknown", reason: admission.reason }, { status: 200 });
  }
  if (admission.outcome === "not-executed") {
    /* The registry holds nothing under the key. A stop this process recorded
       says the route turned the message away and why; no stop means it never
       finished reaching the route, which is the transport-loss case. */
    const stop = ingressStopFor(conversationId, clientMessageId.trim());
    return NextResponse.json({ outcome: "not-executed", conversationId, clientMessageId,
      ...(stop ? { stop: { boundary: stop.boundary, reason: stop.reason, status: stop.status, at: stop.at } } : {}),
    }, { status: 200 });
  }
  const answer = await dependencies.query(admission.operationId);
  const body = (await answer.json().catch(() => ({}))) as Record<string, unknown>;
  /* The operation query's own answer rides along when it had one. When it did
     not, admission is still proven and still forbids a resend — the fate of an
     admitted message is a separate question from whether it exists. */
  return NextResponse.json({
    outcome: "admitted",
    conversationId,
    clientMessageId,
    operationId: admission.operationId,
    state: admission.state,
    ...(body.receipt ? { receipt: body.receipt } : {}),
    ...(body.send ? { send: body.send } : {}),
  }, { status: 200 });
}
