import { internalServiceHeaders } from "@/lib/agent/callerClaims";
import { viewerControlOrigin, viewerControlToken } from "@/lib/mcp/controlEndpoint";
import { outsideLegatusExecution } from "@/lib/orchestrator/legatusExecution";
import { withoutControllerPipelineScope } from "./controllerScope";

export const PIPELINE_TICK_REQUEST_MS = 45_000;

type PipelineTick = () => Promise<void>;
type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface PipelineSignalState {
  tick: PipelineTick | null;
  scheduled: boolean;
  trailing?: boolean;
}

const signalHost = globalThis as typeof globalThis & {
  __llvPipelineSignal?: PipelineSignalState;
};

/** The tick a process without an in-process controller sends after it changes
    a pipeline — the Viewer MCP server, the runtime host. It resolves its Viewer
    and credential the way every other Viewer control request does (#1685):
    agents are launched without LLV_VIEWER_CONTROL_URL, so reading only that
    sent a staging agent's tick to the production port, and a Viewer with a
    token refused the bare request unless a trusted local entry vouched for it.
    It names itself with the `controller` service tag: on a team install the
    identity gate refuses a write that names no member, and the tick is the
    Viewer's own process talking to itself, never a person (sign-in-and-team
    §4.5). */
export async function requestRemotePipelineTick(
  fetcher: Fetcher = fetch,
  env: Record<string, string | undefined> = process.env,
  serviceHeaders: () => Record<string, string> = () => internalServiceHeaders("controller"),
): Promise<void> {
  const baseUrl = viewerControlOrigin(env);
  const credential = viewerControlToken(env, baseUrl);
  let service: Record<string, string> = {};
  try {
    service = serviceHeaders();
  } catch (error) {
    /* A state directory this process cannot read leaves the tick as it was
       before: a solo Viewer still takes it, and a team Viewer's refusal is
       logged by the caller. */
    console.error("[pipeline controller] service tag unavailable", error instanceof Error ? error.message : error);
  }
  const response = await fetcher(new URL("/api/pipelines/tick", baseUrl), {
    signal: AbortSignal.timeout(PIPELINE_TICK_REQUEST_MS),
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: baseUrl,
      "sec-fetch-site": "same-origin",
      ...service,
      ...(credential ? { authorization: `Bearer ${credential}` } : {}),
    },
    body: "{}",
  });
  if (!response.ok) throw new Error(`pipeline controller request failed with status ${response.status}`);
}

async function defaultPipelineTick(): Promise<void> {
  await requestRemotePipelineTick();
}

const signal = signalHost.__llvPipelineSignal ??= { tick: defaultPipelineTick, scheduled: false };

export function registerPipelineTick(tick: PipelineTick): () => void {
  const previous = signal.tick;
  signal.tick = tick;
  return () => {
    if (signal.tick === tick) signal.tick = previous;
  };
}

export function hasLocalPipelineController(): boolean {
  return signal.tick !== null && signal.tick !== defaultPipelineTick;
}

export function requestPipelineTick(): void {
  if (signal.tick === null) return;
  if (signal.scheduled) { signal.trailing = true; return; }
  signal.scheduled = true;
  // The pass serves every lane, so it carries neither this lane's scope nor Legatus's grant.
  outsideLegatusExecution(() => withoutControllerPipelineScope(() => queueMicrotask(() => {
    // Wakes before dispatch are part of this tick. Wakes during it ask for
    // exactly one later dispatch, without adding observers to its promise.
    signal.trailing = false;
    const tick = signal.tick;
    void Promise.resolve().then(() => tick?.()).catch((error) => {
      console.error("[pipeline controller] requested tick failed", error);
    }).finally(() => {
      signal.scheduled = false;
      if (signal.trailing) requestPipelineTick();
    });
  })));
}
