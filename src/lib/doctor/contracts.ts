export const CAPABILITY_IDS = [
  "engine.claude", "engine.codex", "auth.codex", "transcripts.claude",
  "transcripts.codex", "transcription.local", "viewer.server", "service.login",
] as const;
export const WSL_CAPABILITY_IDS = ["service.wsl.linger", "service.wsl.keepalive"] as const;
export type CapabilityId = "worker.mcp" | "update.node" | typeof CAPABILITY_IDS[number] | typeof WSL_CAPABILITY_IDS[number];
export type CapabilityState = "available" | "degraded" | "blocked" | "unknown";
export type ReasonCode = "MCP_WORKER_FAILED" | "NODE_MISSING" | "CLI_MISSING" | "AUTH_ABSENT" | "TRANSCRIPT_ROOT_MISSING"
  | "WHISPER_VENV_MISSING" | "WHISPER_RUNTIME_UNCHECKED" | "VIEWER_UNREACHABLE"
  | "VIEWER_AUTH_REQUIRED" | "VIEWER_UNRECOGNIZED" | "PROBE_TIMEOUT" | "PROBE_ERROR"
  | "SERVICE_NOT_INSTALLED" | "SERVICE_DISABLED" | "SERVICE_NOT_RUNNING" | "SERVICE_RESTARTING"
  | "SERVICE_FAILED" | "SERVICE_RUNNING" | "SERVICE_UNAVAILABLE"
  | "WSL_1_UNSUPPORTED" | "WSL_LINGER_OFF" | "WSL_LINGER_UNKNOWN" | "WSL_KEEPALIVE_MISSING"
  | "WSL_KEEPALIVE_INACTIVE" | "WSL_KEEPALIVE_DRIFTED" | "WSL_KEEPALIVE_UNKNOWN";

export interface CapabilityStatus {
  id: CapabilityId;
  state: CapabilityState;
  reason: ReasonCode | null;
  probedAt: string;
  durationMs: number;
  timedOut: boolean;
}

/** Presence checks describe prerequisites; they never prove login validity or a launch. */
export interface CapabilityReport {
  schemaVersion: 1;
  generatedAt: string;
  platform: { os: string; arch: string };
  capabilities: CapabilityStatus[];
}

export type Inspection = "present" | "absent" | "unreadable";
export type ViewerInspection = "reachable" | "auth-required" | "unreachable" | "unrecognized";
export interface DoctorHost {
  home: string;
  platform: NodeJS.Platform;
  arch: string;
  env: Record<string, string | undefined>;
  now(): number;
  inspect(file: string, kind: "directory" | "real-directory" | "credential" | "executable" | "file", signal?: AbortSignal): Promise<Inspection>;
  viewer(port: number, signal: AbortSignal): Promise<ViewerInspection>;
  loginService?(signal: AbortSignal): Promise<[CapabilityState, ReasonCode]>;
  wslService?: { uid: number; wsl1?: boolean; run?: typeof import("../../../bin/service-manager.mjs").serviceCommand };
}
export interface DoctorOptions { host?: DoctorHost; port?: number; standalone?: string }
