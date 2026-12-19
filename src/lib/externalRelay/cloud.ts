import { CODEX_CLOUD_MODEL_IDS, CODEX_GPT62_SOL_MODEL, modelForLaunch } from "@/lib/agent/models";
import { collectProviderOpen, providerOpen, type ProviderOpen } from "./providerOpens";
import WebSocket from "ws";
import type { EphemeralAgentRun, EphemeralAgentResult } from "@/lib/agent/ephemeral";
import { resolveHostedCloudEnvironment } from "@/lib/pipelines/cloudHostedClient";

export const CLOUD_MODEL = CODEX_GPT62_SOL_MODEL;
export type CloudRequest = {
  model?: string | null;
  ["prompt"]: string;
  environmentId: string;
  fullAccess: boolean;
  privateContext?: boolean;
  schema?: object;
  effort?: string | null;
  timeoutMs: number;
  leaseDeadlineAt?: number;
  signal: AbortSignal;
  authorize?(): void;
  onProviderOpen?: (open: ProviderOpen) => void;
  onProgress?: (observation: { queued?: boolean; writingAnswer?: boolean }) => void;
};
/** A rejected call is safe to retry locally only when no Cloud turn remains running. */
export class CloudFailure extends Error {
  constructor(public readonly confirmed: boolean) { super("Codex Cloud unavailable"); }
}
export class CloudLeaseUnsupported extends CloudFailure {
  constructor() { super(true); }
}
/** Decoder exceptions may include private model output. Never retain their cause. */
export class CloudAnswerError extends Error {
  constructor() { super("Codex Cloud returned an invalid answer"); }
}
export type CloudTransport = (request: CloudRequest) => Promise<string>;

/** One WebSocket per one-shot thread. No local account or execution slot is used. */
type CloudSocket = {
  send(data: string): void;
  close(): void;
  on(event: "open" | "close" | "error" | "message", listener: (data: unknown) => void): unknown;
};
export function createCloudTransport(connect: (endpoint: string, headers: Record<string, string>) => CloudSocket,
  resolveEnvironment: (request: CloudRequest) => Promise<string> = request => resolveHostedCloudEnvironment(request.environmentId,
    { token: process.env.LLV_CODEX_CLOUD_TOKEN ?? "" }, { signal: request.signal, assertCurrent: () => request.signal.throwIfAborted() })): CloudTransport {
  return async request => {
    // The provider accepts an interrupt request without promising to end
    // execution by a deadline. A lease-bound turn needs a provider guarantee
    // before any remote execution can be admitted.
    if (request.leaseDeadlineAt !== undefined) throw new CloudLeaseUnsupported();
    const model = modelForLaunch("codex", request.model ?? CLOUD_MODEL);
    if (!CODEX_CLOUD_MODEL_IDS.includes(model)) throw new CloudFailure(true);
    const endpoint = process.env.LLV_CODEX_CLOUD_URL;
    if (!request.environmentId || !endpoint || !/^wss:\/\//.test(endpoint)) throw new CloudFailure(true);
    return new Promise<string>((resolve, reject) => {
      const resolutionAbort = new AbortController();
      let socket: CloudSocket;
      try { socket = connect(endpoint, process.env.LLV_CODEX_CLOUD_TOKEN
        ? { Authorization: `Bearer ${process.env.LLV_CODEX_CLOUD_TOKEN}` } : {}); }
      catch { reject(new CloudFailure(true)); return; }
      let sequence = 0, threadId: string | undefined, turnId: string | undefined;
      let started = false, settled = false, output = "";
      const messageDeltas = new Map<string, string>();
      let cancelTimer: ReturnType<typeof setTimeout> | undefined;
      const pending = new Map<number, { resolve(value: Record<string, unknown>): void; reject(error: Error): void }>();
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true; clearTimeout(timer); clearTimeout(admissionTimer); clearTimeout(cancelTimer); request.signal.removeEventListener("abort", cancel);
        resolutionAbort.abort();
        for (const call of pending.values()) call.reject(error ?? new CloudFailure(false));
        pending.clear(); socket.close();
        if (error) reject(error); else resolve(output);
      };
      const rpc = (method: string, params: object) => new Promise<Record<string, unknown>>((yes, no) => {
        if (settled) { no(new CloudFailure(!started)); return; }
        const id = ++sequence; pending.set(id, { resolve: yes, reject: no });
        socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });
      // An interruption acknowledgement alone does not prove the turn ended.
      const cancel = () => {
        cancelTimer ??= setTimeout(() => finish(new CloudFailure(false)), 1000);
        if (!started) { finish(new CloudFailure(true)); return; }
        if (threadId && turnId) void rpc("turn/interrupt", { threadId, turnId }).catch(() => finish(new CloudFailure(false)));
        else finish(new CloudFailure(false));
      };
      const timer = setTimeout(cancel, request.timeoutMs);
      const admissionTimer = setTimeout(() => finish(new CloudFailure(true)), Math.min(15_000, request.timeoutMs));
      request.signal.addEventListener("abort", cancel, { once: true });
      socket.on("error", () => finish(new CloudFailure(!started)));
      socket.on("close", () => finish(new CloudFailure(!started)));
      socket.on("message", event => {
        try {
          const message = JSON.parse(String(event));
          if (typeof message.id === "number" && pending.has(message.id)) {
            const call = pending.get(message.id)!; pending.delete(message.id);
            if (message.error) call.reject(new CloudFailure(true)); else call.resolve(message.result ?? {});
            return;
          }
          if (message.params?.threadId !== threadId) return;
          if (!request.fullAccess && ["item/started", "item/completed"].includes(message.method) && message.params.item?.type === "webSearch") {
            const open = providerOpen(message.params.item, message.method === "item/started" ? "start" : "done");
            if (open) request.onProviderOpen?.(open);
          }
          if (message.method === "item/agentMessage/delta") {
            const itemId = message.params.itemId;
            if (typeof itemId === "string") messageDeltas.set(itemId, (messageDeltas.get(itemId) ?? "") + (message.params.delta ?? ""));
          }
          if (message.method === "item/completed" && message.params.item?.type === "agentMessage") {
            const itemId = message.params.item.id;
            const deltas = typeof itemId === "string" ? messageDeltas.get(itemId) : undefined;
            if (typeof itemId === "string") messageDeltas.delete(itemId);
            if (message.params.item.phase !== "commentary") output = message.params.item.text ?? deltas ?? "";
          }
          if (message.method === "turn/started") { turnId = message.params.turn?.id; request.onProgress?.({}); }
          if (message.method === "turn/completed") {
            const status = message.params.turn?.status;
            if (status === "completed") { request.onProgress?.({ writingAnswer: true }); finish(); }
            else finish(new CloudFailure(status === "failed" || status === "interrupted"));
          }
        } catch { finish(new CloudFailure(!started)); }
      });
      socket.on("open", () => { void (async () => {
        try {
          await rpc("initialize", { clientInfo: { name: "delegatus-relay", version: "1" }, capabilities: {} });
          socket.send(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }));
          const cwd = await resolveEnvironment({ ...request, signal: AbortSignal.any([request.signal, resolutionAbort.signal]) });
          if (settled) return;
          request.signal.throwIfAborted();
          request.authorize?.();
          if (!cwd.startsWith("/") || cwd.includes("\0")) throw new CloudFailure(true);
          const response = await rpc("thread/start", {
            ...(request.privateContext ? { ephemeral: true } : {}),
            // No serviceTier: the account's default tier applies; the relay never picks one itself.
            model, allowProviderModelFallback: false, approvalPolicy: "never",
            environments: [{ environmentConfigId: request.environmentId, cwd }], deferredEnvironment: true,
            sandbox: request.fullAccess ? "danger-full-access" : "read-only",
            config: { ...(request.effort ? { model_reasoning_effort: request.effort } : {}), ...(request.fullAccess ? {} : {
              ...Object.fromEntries(["shell_tool", "unified_exec", "apps", "plugins", "goals", "memories", "browser_use", "computer_use", "sleep_tool", "view_image", "image_generation", "multi_agent"].map(feature => [`features.${feature}`, false])),
              project_doc_max_bytes: 0, "skills.include_instructions": false,
              include_environment_context: false, include_apps_instructions: false,
              include_collaboration_mode_instructions: false, include_permissions_instructions: false,
              "tools.experimental_request_user_input.enabled": false, web_search: "cached", mcp_servers: {},
            }) },
          });
          const thread = response.thread as { id?: string; ephemeral?: boolean; environments?: { environmentConfigId?: string; environmentId?: string; cwd?: string }[] } | undefined;
          if (response.model != null && response.model !== model) throw new CloudFailure(true);
          threadId = thread?.id;
          const environment = Array.isArray(thread?.environments) ? thread.environments[0] : undefined;
          if (request.privateContext && thread?.ephemeral !== true) throw new CloudFailure(true);
          if (typeof threadId !== "string" || !threadId || thread?.environments?.length !== 1 || !environment
            || environment.environmentConfigId != null && environment.environmentConfigId !== request.environmentId
            || typeof environment.environmentId !== "string" || !environment.environmentId.startsWith("ccarenv_")
            || environment.cwd !== cwd) throw new CloudFailure(true);
          request.signal.throwIfAborted();
          request.authorize?.();
          clearTimeout(admissionTimer);
          started = true;
          const turn = await rpc("turn/start", { threadId, input: [{ type: "text", text: request.prompt }], ...(request.schema ? { outputSchema: request.schema } : {}) });
          turnId = (turn.turn as { id?: string } | undefined)?.id;
        } catch (error) { finish(error instanceof CloudFailure ? error : new CloudFailure(!started)); }
      })(); });
      if (request.signal.aborted) cancel();
    });
  };
}
export const cloudTransport = createCloudTransport((endpoint, headers) => new WebSocket(endpoint, { headers, handshakeTimeout: 15_000, maxPayload: 1_048_576 }));

/** The local factory is lazy: Cloud never waits on local account admission. */
export function runCloudRelay(input: Omit<CloudRequest, "signal"> & {
  transport?: CloudTransport;
  local(): Promise<EphemeralAgentRun>;
  onFallback?(): void;
  decode?(text: string): unknown;
}): EphemeralAgentRun {
  const abort = new AbortController();
  const started = Date.now();
  let local: EphemeralAgentRun | undefined;
  const providerOpens: ProviderOpen[] = [];
  const authorizationTimer = input.authorize ? setInterval(() => {
    try { input.authorize!(); } catch { abort.abort(); local?.cancel(); }
  }, 100) : undefined;
  authorizationTimer?.unref();
  const done = (async (): Promise<EphemeralAgentResult> => {
    try {
      input.authorize?.();
      const text = await (input.transport ?? cloudTransport)({ ...input, signal: abort.signal, onProviderOpen: open => { if (!input.fullAccess) collectProviderOpen(providerOpens, open); input.onProviderOpen?.(open); } });
      let answer: unknown;
      try { answer = text.trim() ? (input.decode ? input.decode(text) : JSON.parse(text)) : null; }
      catch { throw new CloudAnswerError(); }
      return { status: "done", answer, providerOpens, durationMs: Date.now() - started, code: null, signal: null };
    } catch (error) {
      if (error instanceof CloudLeaseUnsupported) throw error;
      if (abort.signal.aborted) return { status: "cancelled", answer: null, durationMs: Date.now() - started, code: null, signal: null };
      if (!(error instanceof CloudFailure) || !error.confirmed) throw error;
      if (providerOpens.length) return { status: "violation", answer: null, providerOpens, durationMs: Date.now() - started, code: null, signal: null };
      if (Date.now() >= started + input.timeoutMs) return { status: "timeout", answer: null, durationMs: Date.now() - started, code: null, signal: null };
      input.authorize?.();
      input.onFallback?.();
      local = await input.local();
      if (abort.signal.aborted) local.cancel();
      return await local.done;
    } finally { clearInterval(authorizationTimer); }
  })();
  return { pid: null, identity: null, done, cancel() { abort.abort(); local?.cancel(); } };
}

/** Repository bindings take precedence over the target's general answer environment. */
export function cloudEnvironment(target: { project: string | null; cloudEnvironmentId?: string | null }, owner = false): string | null {
  if (target.project) {
    const bindings = JSON.parse(process.env.LLV_CODEX_CLOUD_PROJECT_ENVIRONMENTS ?? "{}") as Record<string, unknown>;
    const bound = Object.hasOwn(bindings, target.project) ? bindings[target.project] : undefined;
    if (typeof bound === "string" && bound) return bound;
  }
  if (owner) return target.project ? target.cloudEnvironmentId || null : null;
  return target.cloudEnvironmentId || process.env.LLV_CODEX_CLOUD_ENVIRONMENT_ID || null;
}
