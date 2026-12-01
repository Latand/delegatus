import { createHash } from "node:crypto";
import path from "node:path";
import sharp from "sharp";
import { z } from "zod";

import { statePath } from "@/lib/configDir";
import { operatorLocale } from "@/lib/operator/settings";
import { DocumentRefusal, readUnderRoots } from "@/lib/telegram/bot/documents";
import { telegramBotService } from "@/lib/telegram/bot/service";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { ExternalRelayError, relayCall } from "./client";
import {
  CLONE_AVATAR_OUTCOME_WRITE_MS, cloneAvatarAnswer, cloneAvatarExpired, cloneAvatarRunning, clonePreviewDataUrl, generateCloneAvatars,
  makeClonePreview, newCloneAvatarJob, readCloneCandidate, removeClonePreviews, trackCloneAvatar,
} from "./cloneAvatar";
import { cloneAvatarPrompt, createUrlAllowed, deriveCloneUsername, offersCloneCreate, randomCloneName, validCloneName, validCloneUsername } from "./cloneNames";
import { knownRelay } from "./knownRelays";
import { refreshRelayTargets } from "./poller";
import { targetSchema } from "./protocol";
import { answeredElsewhereResponse } from "./targetOwnership";
import {
  readRelayStore, RELAY_DEFAULT_MODEL, RelayStoreBusy, withRelayStoreLock, withFileLockAsync,
  type PairedRelay, type RelayCloneAvatarJob, type RelayCloneCreated, type RelayCloneRequest, type RelayCloneSetupFailure,
} from "./store";

export const cloneId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const cloneRequestStartedSchema = z.object({
  request_id: cloneId,
  create_url: z.url(),
  expires_at: z.iso.datetime({ offset: true }),
});
export const cloneRequestStatusSchema = z.object({
  status: z.enum(["pending", "created", "expired", "failed"]),
  target_id: cloneId.nullish(),
  username: z.string().max(32).nullish(),
  reason: z.string().max(300).nullish(),
});
export type CloneRequestStatus = z.infer<typeof cloneRequestStatusSchema> & { setup?: RelayCloneSetupFailure };
type AssertCaller = () => void;

const CLONE_PHOTO_MAX_BYTES = 8 * 1024 * 1024;
const CLONE_CALL_MS = 5_000;
export const CLONE_POLL_MS = 30_000;

function pairedRelay(relayId: string): PairedRelay {
  const relay = readRelayStore().relays.find(item => item.id === relayId);
  if (!relay) throw new ExternalRelayError("not_found", 404);
  if (!offersCloneCreate(relay)) throw new ExternalRelayError("clone_create_unsupported", 409);
  return relay;
}

function samePairing(held: PairedRelay, live: PairedRelay): boolean {
  return held.id === live.id && held.origin === live.origin && held.pairedAt === live.pairedAt
    && held.api_base === live.api_base && held.credential === live.credential;
}

/** Each operation serializes with the other clone operations for this pairing without holding the relay store lock across HTTP. */
async function withCloneRelay<T>(relayId: string, assertCaller: AssertCaller | undefined, run: (relay: PairedRelay) => Promise<T>,
  until = Date.now() + CLONE_CALL_MS): Promise<T> {
  const key = createHash("sha256").update(relayId).digest("hex");
  let admitted = false;
  try {
    return await withFileLockAsync(statePath("external-relay", "clone-operations", key), () => {
      admitted = true;
      assertCaller?.();
      return run(pairedRelay(relayId));
    }, until);
  } catch (error) {
    if (!admitted && error instanceof RelayStoreBusy) throw new ExternalRelayError("clone_request_busy", 409);
    throw error;
  }
}

function updateCloneRelay(relay: PairedRelay, change: (live: PairedRelay) => PairedRelay, until?: number) {
  return withRelayStoreLock((store, replace) => {
    const index = store.relays.findIndex(live => samePairing(relay, live));
    if (index < 0) throw new ExternalRelayError("clone_pairing_changed", 409);
    const live = store.relays[index]!;
    const updated = change(live);
    if (updated === live) return;
    const relays = store.relays.slice();
    relays[index] = updated;
    replace({ ...store, relays });
  }, until);
}

async function cloneCall(relay: PairedRelay, route: string, method: "GET" | "POST" | "PATCH" | "DELETE",
  assertCaller?: AssertCaller, body?: unknown, check?: (live: PairedRelay) => void) {
  try {
    return await relayCall(relay.api_base, route, method, undefined, relay.credential, {
      maxBytes: relay.limits.max_response_bytes,
      timeoutMs: CLONE_CALL_MS,
      signal: AbortSignal.timeout(CLONE_CALL_MS),
      prepareBody: () => {
        assertCaller?.();
        const live = pairedRelay(relay.id);
        if (!samePairing(relay, live)) throw new ExternalRelayError("clone_pairing_changed", 409);
        check?.(live);
        return body;
      },
    });
  } catch (error) {
    if (error instanceof ExternalRelayError && error.status === 429)
      throw new ExternalRelayError("clone_daily_limit", 429, error.retryAfterSeconds);
    throw error;
  }
}

function openSummary(request: RelayCloneRequest) {
  return { requestId: request.request_id, name: request.name, username: request.username, expiresAt: request.expires_at };
}

export function listRelayClones() {
  return cloneRelays().map(relay => {
    const reason = !offersCloneCreate(relay) ? "clone_create_unsupported"
      : relay.cloneRequest ? "clone_request_open"
        : relay.cloneCreated ? "clone_setup_pending" : undefined;
    return {
      relayId: relay.id,
      name: relay.name,
      create: {
        available: reason === undefined,
        ...(reason ? { reason } : {}),
        ...(relay.cloneRequest ? { open: openSummary(relay.cloneRequest) } : {}),
      },
      clones: relay.targets.map(target => ({
        clone: target.id, name: target.name,
        username: target.username && validCloneUsername(target.username) ? target.username : null,
        active: target.active ?? true, switchedOn: target.enabled, answeredBy: target.answered_by,
        reportsFor: [],
      })),
    };
  });
}
function cloneRelays() {
  return readRelayStore().relays.filter(relay =>
    relay.origin === knownRelay("celestia")?.origin || offersCloneCreate(relay) || relay.cloneRequest || relay.cloneCreated);
}

/** With one matching pairing, the agent can omit the relay id. */
export function resolveCloneRelay(relayId?: string, requestId?: string, jobId?: string): string {
  if (relayId) return relayId;
  const relays = cloneRelays();
  if (jobId) {
    const matched = relays.find(relay => relay.avatarJob?.id === jobId);
    if (!matched) throw new ExternalRelayError("avatar_job_not_found", 404);
    return matched.id;
  }
  if (requestId) {
    const matched = relays.filter(relay =>
      relay.cloneRequest?.request_id === requestId || relay.cloneCreated?.request_id === requestId || relay.cloneResult?.request_id === requestId);
    if (matched.length === 1) return matched[0]!.id;
  }
  if (relays.length === 1) return relays[0]!.id;
  if (relays.length > 1) throw new ExternalRelayError("clone_relay_required", 400);
  throw new ExternalRelayError("clone_create_unsupported", 409);
}

export function createCloneRequest(relayId: string, input: { name?: string; username?: string }, assertCaller?: AssertCaller): Promise<RelayCloneRequest> {
  return withCloneRelay(relayId, assertCaller, async relay => {
    if (relay.cloneRequest)
      throw new ExternalRelayError("clone_request_open", 409, null, openSummary(relay.cloneRequest));
    if (relay.cloneCreated) throw new ExternalRelayError("clone_setup_pending", 409);
    const name = (input.name ?? randomCloneName(operatorLocale() ?? "en")).trim();
    const username = input.username ?? deriveCloneUsername(name);
    if (!validCloneName(name) || !validCloneUsername(username)) throw new ExternalRelayError("refused_here", 400);
    const result = await cloneCall(relay, "/clone-requests", "POST", assertCaller, { name, username, photo: null });
    const started = cloneRequestStartedSchema.parse(result.body);
    if (!createUrlAllowed(started.create_url)) throw new ExternalRelayError("malformed", 502);
    const request = { ...started, name, username, requestedAt: new Date().toISOString() };
    await updateCloneRelay(relay, live => ({ ...live, cloneRequest: request, cloneResult: undefined }));
    return request;
  });
}

function requireOpen(relay: PairedRelay, requestId: string): RelayCloneRequest {
  if (relay.cloneRequest?.request_id !== requestId) throw new ExternalRelayError("not_pending", 409);
  return relay.cloneRequest;
}

function cloneRequestPath(requestId: string): string {
  return `/clone-requests/${encodeURIComponent(requestId)}`;
}

function requireAvatarDraft(relay: PairedRelay, requestId: string) {
  const request = requireOpen(relay, requestId);
  if (Date.parse(request.expires_at) <= Date.now()) throw new ExternalRelayError("not_pending", 409);
  return request;
}

function cleanClonePreviews(id: string) {
  return removeClonePreviews(id).catch(() => console.warn("Relay clone preview cleanup deferred"));
}

function avatarFailure(job: RelayCloneAvatarJob, error: unknown): RelayCloneAvatarJob {
  const { id, requestId, startedAt, promptTruncated } = job;
  const failed = { id, requestId, startedAt, promptTruncated, state: "failed" as const };
  if (error instanceof ExternalRelayError) {
    if (error.status === 429) return {
      ...failed, code: "avatar_daily_limit", remainingToday: 0,
      retryAfterSeconds: error.retryAfterSeconds ?? undefined,
    };
    if (["not_pending", "relay_clones_refused", "staging", "clone_pairing_changed", "clone_create_unsupported", "unauthorized"].includes(error.code))
      return { ...failed, code: error.code };
  }
  return { ...failed, code: "generation_failed" };
}

export async function startCloneAvatar(
  relayId: string, requestId: string, inputPrompt: string | undefined, assertCaller: AssertCaller, assertDispatch: AssertCaller,
  inputPromptTruncated = false,
) {
  const until = Date.now() + 600;
  // An active job is joinable without the operation lock: scheduled polling
  // holds that lock across its relay GET, while the job itself runs separately.
  assertCaller();
  const active = pairedRelay(relayId);
  requireAvatarDraft(active, requestId);
  if (active.avatarJob?.state === "generating" && cloneAvatarRunning(active.avatarJob)) {
    if (active.avatarJob.requestId !== requestId) throw new ExternalRelayError("avatar_busy", 409);
    return cloneAvatarAnswer(active.avatarJob);
  }
  return withCloneRelay(relayId, assertCaller, async relay => {
    const request = requireAvatarDraft(relay, requestId);
    const previous = relay.avatarJob;
    if (previous?.state === "generating" && cloneAvatarRunning(previous)) {
      if (previous.requestId !== requestId) throw new ExternalRelayError("avatar_busy", 409);
      return cloneAvatarAnswer(previous);
    }
    const prompt = [...(inputPrompt?.trim() ? inputPrompt : cloneAvatarPrompt(request.name))];
    const job = newCloneAvatarJob(requestId, inputPromptTruncated || prompt.length > 500);
    try {
      await updateCloneRelay(relay, live => {
        assertCaller();
        requireAvatarDraft(live, requestId);
        return { ...live, avatarJob: job };
      }, until);
    } catch (error) {
      if (error instanceof RelayStoreBusy) throw new ExternalRelayError("clone_request_busy", 409);
      throw error;
    }
    if (previous) void cleanClonePreviews(previous.id);
    void trackCloneAvatar(job.id, () => withViewerOperation("external-relay.clone-avatar", async () => {
      const assertOpen = (live = pairedRelay(relayId)) => {
        if (!samePairing(relay, live)) throw new ExternalRelayError("clone_pairing_changed", 409);
        if (live.avatarJob?.id !== job.id) throw new ExternalRelayError("avatar_job_not_found", 404);
        requireAvatarDraft(live, requestId);
      };
      let outcome: RelayCloneAvatarJob;
      try {
        outcome = await generateCloneAvatars(relay, job, prompt.slice(0, 500).join(""), assertDispatch, assertOpen);
      } catch (error) {
        outcome = avatarFailure(job, error);
      }
      let keepPreviews = false;
      try {
        await updateCloneRelay(relay, live => {
          if (live.avatarJob?.id !== job.id || live.avatarJob.state !== "generating") return live;
          if (outcome.state === "ready") {
            try { assertOpen(live); }
            catch (error) { outcome = avatarFailure(job, error); }
          }
          keepPreviews = outcome.state === "ready";
          return { ...live, avatarJob: outcome };
        }, Date.now() + CLONE_AVATAR_OUTCOME_WRITE_MS);
      } catch (error) {
        keepPreviews = false;
        throw error;
      } finally {
        if (!keepPreviews) await cleanClonePreviews(job.id);
      }
    })).catch(() => console.warn("Relay clone avatar outcome could not be saved"));
    return cloneAvatarAnswer(job);
  }, until);
}

export function readCloneAvatar(relayId: string, jobId: string) {
  const job = pairedRelay(relayId).avatarJob;
  if (job?.id !== jobId || cloneAvatarExpired(job)) throw new ExternalRelayError("avatar_job_not_found", 404);
  if (job.state === "generating" && !cloneAvatarRunning(job))
    return { jobId, state: "interrupted" as const };
  return cloneAvatarAnswer(job);
}

async function clonePortrait(file: string) {
  if (!path.isAbsolute(file)) throw new ExternalRelayError("photo_outside_roots", 400);
  const { roots, environment } = telegramBotService().readDocumentRoots();
  let bytes: Buffer;
  try {
    ({ bytes } = readUnderRoots(file, roots, environment, CLONE_PHOTO_MAX_BYTES));
  } catch (error) {
    const outside = error instanceof DocumentRefusal && ["document_outside_roots", "document_forbidden_path"].includes(error.code);
    throw new ExternalRelayError(outside ? "photo_outside_roots" : "photo_unreadable", 400);
  }
  try {
    const jpeg = await sharp(bytes, { failOn: "warning", limitInputPixels: 50_000_000 })
      .rotate().resize(640, 640, { fit: "cover" }).flatten({ background: "#ffffff" })
      .jpeg({ quality: 85 }).toBuffer();
    return { jpeg, preview: clonePreviewDataUrl(await makeClonePreview(jpeg)), roots };
  } catch {
    throw new ExternalRelayError("photo_unreadable", 400);
  }
}

export function setClonePhoto(relayId: string, requestId: string, input: { file: string } | { candidate: string } | { none: true }, assertCaller?: AssertCaller) {
  return withCloneRelay(relayId, assertCaller, async relay => {
    const request = requireOpen(relay, requestId);
    const portrait = "file" in input ? await clonePortrait(input.file) : null;
    const job = relay.avatarJob;
    let photo: RelayCloneRequest["photo"];
    let wirePhoto: { kind: "candidate"; candidate_id: string } | { kind: "jpeg"; data: string } | null = null;
    if ("candidate" in input) {
      if (job?.state !== "ready" || job.requestId !== requestId) throw new ExternalRelayError("candidate_not_found", 404);
      photo = { kind: "candidate", preview: await readCloneCandidate(job, input.candidate) };
      wirePhoto = { kind: "candidate", candidate_id: input.candidate };
    } else if (portrait) {
      photo = { kind: "file", preview: portrait.preview };
      wirePhoto = { kind: "jpeg", data: portrait.jpeg.toString("base64") };
    }
    const result = await cloneCall(relay, cloneRequestPath(requestId), "PATCH", assertCaller,
      { photo: wirePhoto },
      live => {
        requireOpen(live, requestId);
        if (portrait) {
          const current = telegramBotService().readDocumentRoots().roots;
          if (current.length !== portrait.roots.length || current.some(root => !portrait.roots.includes(root)))
            throw new ExternalRelayError("photo_outside_roots", 400);
        }
      });
    const status = cloneRequestStatusSchema.parse(result.body);
    if (status.status !== "pending") throw new ExternalRelayError("not_pending", 409);
    const updated: RelayCloneRequest = { ...request, photo };
    await updateCloneRelay(relay, live => ({ ...live, cloneRequest: updated }));
    return { requestId, status: status.status };
  });
}

function createdStatus(created: RelayCloneCreated): CloneRequestStatus {
  return {
    status: "created", target_id: created.target_id, username: created.username,
    ...(created.photo_failed ? { reason: "photo_failed" } : {}),
    ...(created.setup ? { setup: created.setup } : {}),
  };
}

async function finishCloneSetup(relay: PairedRelay, created: RelayCloneCreated, assertCaller?: AssertCaller): Promise<CloneRequestStatus> {
  const targetId = created.target_id;
  let step: RelayCloneSetupFailure["failed"] = "engine";
  try {
    const currentTarget = (live: PairedRelay) => live.targets.find(item => item.id === targetId);
    assertCaller?.();
    let live = pairedRelay(relay.id);
    if (!samePairing(relay, live)) throw new ExternalRelayError("clone_pairing_changed", 409);
    if (targetId && (created.routeUnconfirmed || !currentTarget(live))) {
      if (created.routeUnconfirmed) step = "route";
      for (let attempt = 0; attempt < 2; attempt++) {
        const refreshed = await refreshRelayTargets(relay.id);
        assertCaller?.();
        if (refreshed !== "changed" && refreshed !== "unchanged")
          throw new ExternalRelayError(refreshed === "credential_rejected" ? "unauthorized" : "unreachable");
        live = pairedRelay(relay.id);
        if (!samePairing(relay, live)) throw new ExternalRelayError("clone_pairing_changed", 409);
        if (currentTarget(live) || attempt === 1) break;
      }
    }
    step = "engine";
    const target = currentTarget(live);
    if (!target || !targetId) throw new ExternalRelayError("not_found", 404);
    const username = validCloneUsername(created.username) ? created.username : undefined;
    if (!target.engine || !target.model || (username && !target.username)) {
      await updateCloneRelay(relay, item => {
        assertCaller?.();
        return {
          ...item,
          targets: item.targets.map(row => row.id !== targetId ? row : {
            ...row,
            ...(!row.engine || !row.model ? { engine: "codex-cloud" as const, model: RELAY_DEFAULT_MODEL } : {}),
            ...(!row.username && username ? { username } : {}),
          }),
        };
      });
    }
    step = "route";
    if (!target.answered_elsewhere && target.answered_by !== "install") {
      const unconfirmed: RelayCloneCreated = { ...created, routeUnconfirmed: true };
      await updateCloneRelay(relay, item => {
        assertCaller?.();
        return { ...item, cloneCreated: unconfirmed };
      });
      created = unconfirmed;
      let remote;
      try {
        const result = await cloneCall(relay, `/targets/${encodeURIComponent(targetId)}`, "PATCH", assertCaller, { answered_by: "install" }, current => {
          const row = currentTarget(current);
          if (!row?.engine || !row.model || current.cloneCreated?.request_id !== created.request_id)
            throw new ExternalRelayError("not_found", 404);
          if (row.answered_elsewhere) throw new ExternalRelayError("answered_elsewhere", 409, null, { answered_elsewhere: true });
        });
        remote = targetSchema.parse(result.body);
      } catch (error) {
        if (!(error instanceof ExternalRelayError) || !answeredElsewhereResponse(error.status, error.payload, targetId)) throw error;
        remote = { target_id: targetId, name: target.name, fallback: target.fallback, answered_by: "service" as const, answered_elsewhere: true };
      }
      if (remote.target_id !== targetId) throw new ExternalRelayError("malformed", 502);
      if (remote.answered_by !== "install" && !remote.answered_elsewhere)
        throw new ExternalRelayError("route_refused", 409);
      const { routeUnconfirmed: _unconfirmed, ...routed } = created;
      await updateCloneRelay(relay, item => ({
        ...item,
        cloneCreated: routed,
        targets: item.targets.map(row => row.id === targetId ? {
          ...row, name: remote.name, fallback: remote.fallback,
          answered_by: remote.answered_by, answered_elsewhere: remote.answered_elsewhere,
        } : row),
      }));
      created = routed;
    }
    step = "forget";
    const { setup: _setup, routeUnconfirmed: _unconfirmed, ...finished } = created;
    await updateCloneRelay(relay, item => ({ ...item, cloneCreated: undefined, cloneResult: { ...finished, status: "created" } }));
    return createdStatus(finished);
  } catch (error) {
    assertCaller?.();
    const code = error instanceof ExternalRelayError ? error.code : error instanceof z.ZodError ? "malformed" : "local_error";
    const setup = { failed: step, code };
    const knownRefusal = step === "route" && error instanceof ExternalRelayError && error.status >= 400 && error.status < 500;
    const retry = { ...created, setup, ...(knownRefusal ? { routeUnconfirmed: undefined } : {}) };
    await updateCloneRelay(relay, item => ({ ...item, cloneCreated: retry })).catch(() => undefined);
    return createdStatus({ ...created, setup });
  }
}

export function checkCloneRequest(relayId: string, requestId: string, assertCaller?: AssertCaller): Promise<CloneRequestStatus> {
  return withCloneRelay(relayId, assertCaller, async relay => {
    const setup = relay.cloneCreated?.request_id === requestId ? relay.cloneCreated : undefined;
    if (setup?.target_id) return finishCloneSetup(relay, setup, assertCaller);
    const ended = relay.cloneResult;
    if (ended?.request_id === requestId)
      return ended.status === "created" ? createdStatus(ended) : { status: ended.status, reason: ended.reason };

    const result = await cloneCall(relay, cloneRequestPath(requestId), "GET", assertCaller);
    const status = cloneRequestStatusSchema.parse(result.body);
    if (setup) {
      if (status.status !== "created" || !status.target_id) return finishCloneSetup(relay, setup, assertCaller);
      const found = { ...setup, target_id: status.target_id };
      await updateCloneRelay(relay, live => ({ ...live, cloneCreated: found }));
      return finishCloneSetup(relay, found, assertCaller);
    }
    if (status.status === "pending" || relay.cloneRequest?.request_id !== requestId) return status;
    const request = relay.cloneRequest;
    if (status.status !== "created") {
      const outcome = { request_id: requestId, status: status.status, reason: status.reason ?? undefined };
      await updateCloneRelay(relay, live => ({ ...live, cloneRequest: undefined, cloneResult: outcome }));
      return status;
    }
    const created: RelayCloneCreated = {
      request_id: requestId, target_id: status.target_id ?? null,
      name: request.name, username: status.username || request.username,
      photo_failed: status.reason === "photo_failed", createdAt: new Date().toISOString(),
    };
    await updateCloneRelay(relay, live => ({ ...live, cloneRequest: undefined, cloneCreated: created }));
    return finishCloneSetup(relay, created, assertCaller);
  });
}

export type CloneCancelResult = { cancelled: true } | { cancelled: false; status: CloneRequestStatus };

export function cancelCloneRequest(relayId: string, requestId: string, assertCaller?: AssertCaller): Promise<CloneCancelResult> {
  return withCloneRelay(relayId, assertCaller, async relay => {
    const request = requireOpen(relay, requestId);
    let deleteAccepted = false;
    try {
      await cloneCall(relay, cloneRequestPath(requestId), "DELETE", assertCaller, undefined, live => requireOpen(live, requestId));
      deleteAccepted = true;
    } catch (error) {
      if (!(error instanceof ExternalRelayError && error.status === 404)) throw error;
    }
    // DELETE can return 204 after Celestia has already applied the Telegram
    // confirmation. Read the authoritative state before dropping local work.
    let status: CloneRequestStatus;
    try {
      status = cloneRequestStatusSchema.parse((await cloneCall(relay, cloneRequestPath(requestId), "GET", assertCaller)).body);
    } catch (error) {
      if (!(error instanceof ExternalRelayError && error.status === 404)) throw error;
      await updateCloneRelay(relay, live => ({ ...live, cloneRequest: undefined }));
      return { cancelled: true };
    }
    assertCaller?.();
    if (status.status === "pending") {
      await updateCloneRelay(relay, live => ({ ...live, cloneRequest: undefined }));
      return { cancelled: true };
    }
    if (status.status === "expired" && deleteAccepted) {
      await updateCloneRelay(relay, live => ({ ...live, cloneRequest: undefined }));
      return { cancelled: true };
    }
    if (status.status === "created") {
      const created: RelayCloneCreated = {
        request_id: requestId, target_id: status.target_id ?? null,
        name: request.name, username: status.username || request.username,
        photo_failed: status.reason === "photo_failed", createdAt: new Date().toISOString(),
      };
      await updateCloneRelay(relay, live => ({ ...live, cloneRequest: undefined, cloneCreated: created }));
      return { cancelled: false, status: await finishCloneSetup(relay, created, assertCaller) };
    }
    const result = { request_id: requestId, status: status.status, reason: status.reason ?? undefined };
    await updateCloneRelay(relay, live => ({ ...live, cloneRequest: undefined, cloneResult: result }));
    return { cancelled: false, status };
  });
}

/** A pass follows active work only. Claim backoff and long polls cannot delay it. */
export async function pollCloneRequests(relays: readonly PairedRelay[], signal?: AbortSignal): Promise<void> {
  await Promise.all(relays.map(async relay => {
    const request = relay.cloneRequest ?? relay.cloneCreated;
    if (!request || !offersCloneCreate(relay)) return;
    await withViewerOperation("external-relay.clone-setup", () => checkCloneRequest(relay.id, request.request_id, () => {
      signal?.throwIfAborted();
      const live = pairedRelay(relay.id);
      if (!samePairing(relay, live) || (live.cloneRequest ?? live.cloneCreated)?.request_id !== request.request_id)
        throw new ExternalRelayError("not_pending", 409);
    })).catch(error => {
      if (signal?.aborted || error instanceof ExternalRelayError && error.code === "not_pending") return;
      console.warn("Relay clone check deferred", error instanceof ExternalRelayError ? error.code : "local_error");
    });
  }));
}
