type JsonObject = Record<string, unknown>;

const FAILURE = "Viewer MCP launch failed";

const STATE_DIRECTORY = "; state directory ";

export function viewerMcpLaunchFailed(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith(FAILURE);
}

/** The check ran out of time. Any other refusal is the server's final answer,
 * given after the engine's own connection retries, and a new engine would
 * only meet it again. */
export function viewerMcpCheckTimedOut(error: unknown): boolean {
  return viewerMcpLaunchFailed(error) && /timed?[ -]?out/i.test((error as Error).message.split(STATE_DIRECTORY, 1)[0]!);
}

/** Check the catalog the engine actually connected, before admitting work. */
export function assertViewerMcpTools(entries: unknown, stateDirectory: string): void {
  const viewer = Array.isArray(entries)
    ? entries.find(entry => entry && typeof entry === "object" && entry.name === "viewer") as JsonObject | undefined
    : undefined;
  const tools = viewer?.tools;
  const available = Array.isArray(tools)
    ? tools.some(tool => tool && typeof tool === "object" && typeof tool.name === "string" && tool.name.length > 0)
    : tools !== null && typeof tools === "object" && Object.keys(tools).length > 0;
  const status = viewer?.status ?? viewer?.runtimeStatus;
  const diagnostic = typeof viewer?.error === "string" ? viewer.error
    : typeof viewer?.toolsError === "string" ? viewer.toolsError : null;
  if (viewer && available && (status === undefined || status === "connected" || status === "starting")) return;
  const detail = diagnostic ?? (!viewer ? "viewer server is missing"
    : status && status !== "connected" ? `viewer server is ${status}` : "viewer has no tools");
  throw new Error(`${FAILURE}: ${detail}${STATE_DIRECTORY}${stateDirectory}`);
}
