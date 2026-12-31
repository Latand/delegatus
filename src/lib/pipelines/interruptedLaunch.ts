import { missingSetupProcess, REGISTRY_WRITER_BUSY, resolveConversationAlias, setupProcessMayOwn, setupTreeProvenGone, structuredClaimIdentity,
  type AgentRegistryEntry, type ProcessIdentity, type RegistryFile, type SpawnReceipt } from "@/lib/agent/registry";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import { registryKeysMatching } from "@/lib/agent/sqliteRegistryStore";
import { procBackend } from "@/lib/proc";
import { processIdentityStatus, recordedProcessMayRun } from "@/lib/processIdentity";
import { readRuntimeSnapshot } from "@/lib/runtime/snapshotReads";
import { readRuntimeSession, type RuntimeHostClient } from "@/lib/runtime/client";

const BEFORE_ADMISSION = "structured spawn interrupted before runtime admission: ";
const SETUP_WRITER_BUSY = `${REGISTRY_WRITER_BUSY} (spawn.setup-custody)`;

export function interruptedStageLaunch(failure: string): "before-admission" | "setup" | null {
  if (failure.includes(BEFORE_ADMISSION)) return "before-admission";
  if (failure.includes(SETUP_WRITER_BUSY) && failure.includes("; exit: signal SIGKILL")) return "setup";
  return null;
}

export function interruptedStageLaunchFailure(attemptError?: string | null, laneDetail?: string | null): string | null {
  if (attemptError && interruptedStageLaunch(attemptError)) return attemptError;
  return laneDetail && interruptedStageLaunch(laneDetail) ? laneDetail : null;
}

/** A setup that got as far as native exec needs confirmed cleanup of the
 * recorded processes. The disappearance of the Viewer alone proves nothing. */
function unstartedStageProcessRefusal(receipt: SpawnReceipt, cut: "before-admission" | "setup",
  failure: string, reconcileCleanup: boolean): string | null {
  if (receipt.admissionOwner && processIdentityStatus(receipt.admissionOwner) !== "dead") {
    return "the original launch still has an admission owner";
  }
  const setup = receipt.hostSetup;
  if (cut === "before-admission") {
    return setup || receipt.hostSetupStartedAt ? "the original launch reached native setup" : null;
  }
  if (!receipt.hostSetupStartedAt || !setup || setup.adoptionClaimEpoch !== undefined) {
    return "native setup custody is unavailable";
  }
  if (setup.execPermitGranted) return "the original setup granted the engine permission to start";
  if (setup.processes.some(setupProcessMayOwn)
    || setup.phase === "executing" && (!setup.processes.length
      || !setup.cleanupConfirmed && (missingSetupProcess(setup) || !(reconcileCleanup && receipt.admissionOwner)))) {
    return "native setup process cleanup is unconfirmed";
  }
  // A retained waiter counts as executing even before it starts the engine.
  // UID mapping is a sandbox setup failure before the engine can write a transcript.
  if (setup.phase === "executing" && !failure.includes("bwrap: setting up uid map")) {
    return "the original setup may have started a native session before it stopped";
  }
  return null;
}

function launchDeliveryRecorded(file: RegistryFile, { launchId, conversationId }: Pick<SpawnReceipt, "launchId" | "conversationId">): boolean {
  const messageId = `spawn_message_${launchId}`;
  return !!file.deliveryOperationOwners[messageId] || !!file.deliveryEvidenceCompactions[conversationId]
    || registryKeysMatching(file, "heldDeliveries", "command.operationId", messageId).length > 0
    || registryKeysMatching(file, "heldDeliveries", "conversationId", conversationId).length > 0
    || registryKeysMatching(file, "deliveryOperationOwners", "conversationId", conversationId).length > 0;
}

export function unstartedStageLaunchRefusal(file: RegistryFile, receipt: SpawnReceipt, failure: string,
  reconcileCleanup = false): string | null {
  const cut = interruptedStageLaunch(failure);
  if (!cut || receipt.transport !== "structured" || receipt.purpose !== "launch" || receipt.rejection
    || receipt.queuedPinnedSpawn || !["starting", "failed"].includes(receipt.state)
    || cut === "before-admission" && !failure.includes(`${BEFORE_ADMISSION}${receipt.launchId}`)) {
    return "the receipt does not identify an interrupted structured launch";
  }
  if (receipt.key || receipt.artifactPath || receipt.artifactLifecycle === "materialized" || receipt.pane || receipt.verifiedHost
    || resolveConversationAlias(file, receipt.conversationId) !== receipt.conversationId
    || registryKeysMatching(file, "conversationAliases", "alias", receipt.conversationId).length
    || file.conversations[receipt.conversationId]
    || Object.values(file.entries).some(entry => entry.structuredHostOperationId === receipt.launchId)) {
    return "the original launch has session, transcript or host evidence";
  }
  if (launchDeliveryRecorded(file, receipt)) return "the original launch has durable delivery evidence";
  return unstartedStageProcessRefusal(receipt, cut, failure, reconcileCleanup);
}

/** Absence of a receipt can also mean compaction. Cover the original admission
 * (or the time before it could have happened) in a contiguous retained tail.
 * A setup cut whose launch operation aged out of a compacted journal relies on
 * the registry proof its callers check before and after this read: a first
 * message needs a staged identity, and the receipt holds none. The retained
 * tail must still show no session, turn or first-message evidence. */
export async function prepublicationStageJournalProof(
  client: RuntimeHostClient, receipt: SpawnReceipt, failure: string, signal: AbortSignal,
): Promise<boolean> {
  const id = receipt.launchId;
  const messageId = `spawn_message_${id}`;
  const cut = interruptedStageLaunch(failure);
  if (!cut) return false;
  const readTarget = () => Promise.all([
    client.operationStatus(id), client.operationStatus(messageId),
    readRuntimeSession(client, { conversationId: receipt.conversationId }),
  ]);
  const [launch, message, session] = await readTarget();
  if (signal.aborted || message !== null) return false;
  // Setup custody follows runtime admission, so a missing launch operation is
  // a contradiction unless compaction can have removed it (checked below).
  const launchAged = cut === "setup" && launch === null;
  if (cut === "before-admission") {
    if (launch !== null || session !== null) return false;
  } else if (launch && (launch.operationId !== id || launch.receipt.operationId !== id
    || launch.receipt.kind !== "spawn" || launch.receipt.conversationId !== receipt.conversationId
    || !["failed", "rejected"].includes(launch.receipt.status))) return false;
  const setupReason = launch ? launch.receipt.reason ?? "" : failure;
  if (cut === "setup" && (interruptedStageLaunch(setupReason) !== "setup"
    || receipt.hostSetup?.phase === "executing" && !setupReason.includes("bwrap: setting up uid map"))) return false;
  // Runtime admission files its own placeholder before the native process
  // can provide a session identity. A real session or writer always wins.
  if (session && (session.sessionKey?.engine !== receipt.engine || session.sessionKey?.sessionId !== receipt.conversationId
    || session.artifactPath || session.activeTurnId || session.writerClaim || session.writerStatus
    || session.host !== "dead" || session.turn !== "idle")) return false;

  const snapshot = await readRuntimeSnapshot(client, "metadata");
  if (launchAged && snapshot.retentionFloorSeq === 0) return false;
  let cursor = Math.max(snapshot.retentionFloorSeq, snapshot.snapshotSeq - 4_096);
  let beforeAdmission = cursor === 0;
  let admitted = false;
  let first = true;
  for (let page = 0; page < 64 && cursor < snapshot.snapshotSeq; page++) {
    const previous = cursor;
    const replay = await client.events(cursor, signal);
    if (replay.reset || !replay.events.length || signal.aborted) return false;
    for (const event of replay.events) {
      if (event.seq > snapshot.snapshotSeq) break;
      if (event.seq !== cursor + 1) return false;
      cursor = event.seq;
      if (first) {
        beforeAdmission ||= Date.parse(event.recordedAt) < Date.parse(receipt.createdAt);
        first = false;
      }
      const placeholder = !!launch && event.kind === "session-status" && (
        event.producer.kind === "runtime-host" && event.producer.eventKey === `operation:${id}:session-placeholder`
        || event.producer.kind === "runtime-effect" && event.producer.eventKey === `operation:${id}:spawn-${launch.receipt.status}-session-dead`);
      const sessionEvent = event.scope.type === "session" && event.scope.id === receipt.conversationId;
      if (sessionEvent && !placeholder
        || (event.kind === "turn-started" || event.kind === "turn-ended") && event.payload.conversationId === receipt.conversationId
        || event.scope.type === "operation" && event.scope.id === messageId) return false;
      if (event.scope.type === "operation" && event.scope.id === id) {
        if (!launch) return false;
        if (event.producer.kind === "viewer-command"
          && event.producer.eventKey === `operation:${receipt.conversationId}:${launch.receipt.idempotencyKey}`) admitted = true;
      }
    }
    if (cursor === previous) return false;
  }
  if (signal.aborted || cursor !== snapshot.snapshotSeq || !(launch ? admitted : launchAged || beforeAdmission)) return false;
  // Replay may yield while a first message or native session is recorded past
  // its watermark. Recheck the original identities before returning proof.
  const [currentLaunch, currentMessage, currentSession] = await readTarget();
  return !signal.aborted && currentMessage === null
    && JSON.stringify(currentLaunch?.receipt) === JSON.stringify(launch?.receipt)
    && JSON.stringify(currentSession) === JSON.stringify(session);
}

/** Every process a host row names, and the row's captured survivors. */
export function recordedHostProcesses(entry: AgentRegistryEntry): ProcessIdentity[] {
  const host = entry.structuredHost, domain = host?.signalDomain;
  return [host?.process, host?.exitProcess, entry.hostExitProcess, entry.paneAgent, ...(host?.supportProcesses ?? []),
    domain?.monitor, domain?.bubblewrap, domain?.init, domain?.native,
    ...(entry.pendingHostExits ?? []).map(exit => exit.process), ...(entry.structuredTerminationSurvivors ?? [])]
    .filter((identity): identity is ProcessIdentity => !!identity);
}

/** Receipt states in which a launch can still go on until it is failed. */
export const OPEN_LAUNCH_STATES: ReadonlySet<string> = new Set(["starting", "path-pending"]);

const HOST_MAY_RUN = "a host process of its launch may still run";

/** Why the registry does not show that a suspended attempt's launch is over
 * (#4789). A receipt that ended unstaged never reached the provider and never
 * can: staging needs an open receipt, and the first message needs the staged
 * identity. A staged launch is over once its admitting Viewer, its writer and
 * every recorded host process are gone. `released` is an explicit retry-stage:
 * it accepts a missing receipt, a settled message or an unconfirmed cleanup,
 * but nothing recorded that may still run. */
export function suspendedLaunchRegistryRefusal(file: RegistryFile, launchId: string, conversationId: SpawnReceipt["conversationId"], released: boolean): string | null {
  const receipt = file.receipts[launchId];
  if (receipt && receipt.conversationId !== conversationId) return "its launch receipt names another conversation";
  const conversation = file.conversations[resolveConversationAlias(file, conversationId)];
  const entry = receipt?.key ? file.entries[sessionKeyId(receipt.key)] : undefined;
  if (receipt?.key ? !receipt.artifactPath || receipt.transport !== "structured" || receipt.purpose !== "launch" || receipt.pane || receipt.verifiedHost
      || entry?.structuredHostOperationId !== launchId || entry.artifactPath !== receipt.artifactPath
      || !conversation?.generations.length || conversation.generations.some(generation => generation.path !== receipt.artifactPath)
    : conversation || receipt && (receipt.artifactPath || receipt.artifactLifecycle === "materialized" || receipt.pane || receipt.verifiedHost)) {
    return "its launch recorded a session identity, so an agent may have started";
  }
  if (!released && launchDeliveryRecorded(file, { launchId, conversationId })) return "a message to its conversation is on record";
  if (!receipt) return released ? null : "its launch receipt is missing";
  if (!["starting", "failed", "conflicted"].includes(receipt.state) && !(entry && receipt.state === "path-pending")) return `its launch receipt is ${receipt.state}`;
  if (OPEN_LAUNCH_STATES.has(receipt.state) && (receipt.queuedPinnedSpawn
    || receipt.admissionOwner && processIdentityStatus(receipt.admissionOwner) !== "dead")) {
    return "its launch is still being admitted by a running Viewer";
  }
  if (entry?.claimOwner) {
    const writer = structuredClaimIdentity(entry.claimOwner);
    if (!writer || processIdentityStatus(writer) !== "dead") return "a running Viewer still holds the host of its launch";
  }
  if (entry && recordedHostProcesses(entry).some(identity => recordedProcessMayRun(identity))) return HOST_MAY_RUN;
  const setup = receipt.hostSetup;
  // The Viewer that staged a host and exited could not confirm its cleanup.
  if (setup ? (setup.cleanupConfirmed || entry) && !setup.cleanupIncomplete && setupTreeProvenGone(receipt, setup)
    : !entry && !receipt.hostSetupStartedAt) return null;
  if (setup && ([...setup.processes, ...setup.cleanupSurvivors ?? []].some(setupProcessMayOwn)
    || setup.cleanupUnresolvedPids?.some(pid => procBackend.pidAlive(pid)))) return HOST_MAY_RUN;
  return released ? null : "the cleanup of its launch's host processes is unconfirmed";
}

/** The session of the attempt's conversation is another launch's or writer's. */
export const FOREIGN_LAUNCH_SESSION = "the runtime session of its conversation belongs to another owner";

/** The journal's side of the same proof. Admission files a placeholder session
 * keyed by the conversation id, and a staged launch owns the session it staged;
 * any other session has an owner, and that is never this launch. */
export async function suspendedLaunchJournalRefusal(client: RuntimeHostClient, launchId: string, conversationId: string,
  staged: SpawnReceipt | null, released: boolean, signal: AbortSignal): Promise<string | null> {
  const messageId = `spawn_message_${launchId}`;
  if (!client.launchDispatchEvidence) return "the runtime host cannot show whether its first message was sent";
  const [message, session, evidence] = await Promise.all([client.operationStatus(messageId),
    readRuntimeSession(client, { conversationId }), client.launchDispatchEvidence(conversationId, launchId, messageId, { signal })]);
  const own = session && (session.sessionKey.sessionId === conversationId ? !session.artifactPath && !session.writerClaim
    : session.sessionKey.sessionId === staged?.key?.sessionId && (!session.artifactPath || session.artifactPath === staged.artifactPath));
  if (session && (session.conversationId !== conversationId || !own)) return FOREIGN_LAUNCH_SESSION;
  // A Viewer that exited leaves its session as hosted; the recorded exit of the host outranks that.
  const hostGone = !!staged?.hostSetup && session?.sessionKey.sessionId === staged.key?.sessionId && setupTreeProvenGone(staged, staged.hostSetup);
  if (session && !hostGone && (session.host === "hosted" || session.host === "recovering" || session.activeTurnId || session.turn === "running")) {
    return "a host of its launch may still run";
  }
  if (message && ["pending", "queued", "delivering", "applying"].includes(message.receipt.status)) return "its first message is still on its way";
  return !released && (message || evidence.messageSeen || evidence.nativeTurnSeen) ? "the runtime journal has a message or a turn of its launch" : null;
}
