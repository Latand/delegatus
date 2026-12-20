import type {
  ViewerDeploymentStatus,
  ViewerHealthEvidence,
  ViewerHealthProbeObservation,
} from "@/lib/runtime/contracts";
import { redactMonitorText } from "@/lib/monitor/redact";

/* An adapter action writes diagnostics to stderr while it runs: its checkpoint
   worker inherits the stream and reports lock waits and long leases there, on
   successful work too. The refusal that ends a failed action is therefore one
   marked line, and the record reads that line alone. */
const ADAPTER_FAILURE_MARKER = "[deployment adapter failure] ";
const ADAPTER_FAILURE_CHARS = 500;

export function adapterFailureOutput(message: string): string {
  return `\n${ADAPTER_FAILURE_MARKER}${message.replace(/[\r\n]+/g, " ")}\n`;
}

/** The refusal a failed adapter action reported. An adapter that died before it
    could mark one, or that predates the marker, leaves its last words at the
    end of the stream. */
export function adapterFailureReason(stderr: string): string {
  const marked = stderr.lastIndexOf(ADAPTER_FAILURE_MARKER);
  const refusal = marked === -1
    ? stderr
    : stderr.slice(marked + ADAPTER_FAILURE_MARKER.length).split("\n", 1)[0]!;
  const redacted = redactMonitorText(refusal.replace(/[\r\n]+/g, " "))
    .replace(/\b(?:getaddrinfo\s+)?(?:ENOTFOUND|EAI_AGAIN)\s+[^\s,;]+/gi, match => `${match.slice(0, match.lastIndexOf(" "))} [redacted-host]`)
    .replace(/\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?!js\b)[a-z]{2,}\b/gi, "[redacted-host]")
    .trim();
  return marked === -1 ? redacted.slice(-ADAPTER_FAILURE_CHARS) : redacted.slice(0, ADAPTER_FAILURE_CHARS);
}

/** The deploy driver prints one sentence for a terminal failure, and that
    sentence is all an operator gets. Everything the gate observed is already in
    the durable record, so the failure path renders it instead of leaving the
    next reader to open SQLite (#790). */
export function deploymentFailureReport(status: unknown): string[] {
  if (!status || typeof status !== "object" || Array.isArray(status)) return [];
  const deployment = status as Partial<ViewerDeploymentStatus>;
  const lines: string[] = [];
  const candidate = deployment.candidate;
  if (candidate) {
    lines.push(`candidate ${candidate.revision.slice(0, 12)} at ${candidate.endpoint} (container ${candidate.container})`);
  }
  const health = Array.isArray(deployment.health) ? deployment.health : [];
  const last = health[health.length - 1] as ViewerHealthEvidence | undefined;
  if (!last) {
    lines.push("no health evidence was recorded before the failure");
    return lines;
  }
  lines.push(`health at ${last.checkedAt}: ${readinessSummary(last)}`);
  for (const observation of last.observations ?? []) lines.push(`  ${observationLine(observation)}`);
  if (!last.observations) {
    lines.push(`  root ${last.rootStatus} authenticated ${last.authenticatedStatus ?? "n/a"} unauthorized ${last.unauthorizedStatus ?? "n/a"}`);
  }
  const assets = last.assets.filter((asset) => asset.status !== 200);
  lines.push(`  assets: ${last.assets.length} referenced, ${assets.length} not 200${assets[0] ? ` (${assets[0].path} -> ${assets[0].status})` : ""}`);
  for (const observation of last.observations ?? []) {
    if (observation.body) lines.push(`  ${observation.name} body: ${observation.body}`);
  }
  const mcp = last.mcpRuntime;
  if (mcp) {
    lines.push(`  mcp runtime: process ${mcp.processReady ? "ready" : "not ready"}, deployment_status ${mcp.calls.deploymentStatus}, board_snapshot ${mcp.calls.boardSnapshot}${mcp.detail ? ` - ${mcp.detail}` : ""}`);
    /* One line per refused read, so the tool's own reason is printed even when
       the composed detail was clamped before reaching it. */
    for (const failure of mcp.callFailures ?? []) {
      lines.push(`  mcp ${failure.tool} refused${failure.code ? ` (${failure.code})` : ""}: ${failure.error}`);
    }
  }
  const runtimeHost = last.runtimeHost;
  if (runtimeHost) {
    const succession = runtimeHost.succession;
    lines.push(
      `  runtime host: ${runtimeHost.runtime}; succession ${succession.completed ? "completed" : "incomplete"}`
      + `; predecessor ready ${succession.predecessorReadyMs} ms`
      + `; successor took over ${succession.successorTookOverMs} ms`
      + `${runtimeHost.detail ? ` - ${runtimeHost.detail}` : ""}`,
    );
    lines.push(
      `  runtime host listener: ${runtimeHost.listener.answered} of ${runtimeHost.listener.polls} answered`
      + ` over ${runtimeHost.listener.windowMs} ms; ${runtimeHost.listener.abandoned} callers abandoned`,
    );
    lines.push(
      `  runtime host socket: ${runtimeHost.socket.answered} of ${runtimeHost.socket.polls} answered`
      + `; ${runtimeHost.socket.abandoned} callers abandoned`,
    );
    const runtimeLog = runtimeHost.log ?? [];
    if (runtimeLog.length > 0) {
      lines.push(`runtime host output (last ${runtimeLog.length} lines):`);
      for (const line of runtimeLog) lines.push(`  ${line}`);
    }
  }
  const log = deployment.candidateLog ?? last.containerLog ?? [];
  if (log.length > 0) {
    lines.push(`candidate output (last ${log.length} lines):`);
    for (const line of log) lines.push(`  ${line}`);
  } else {
    lines.push(deployment.candidateLogError
      ? `candidate output: capture failed (${deployment.candidateLogError})`
      : "candidate output: none was captured before the candidate was retired");
  }
  return lines;
}

function readinessSummary(evidence: ViewerHealthEvidence): string {
  const readiness = evidence.readiness;
  if (!readiness) return "no readiness accounting was recorded";
  return `${readiness.attempts} of ${readiness.maxAttempts} attempts over ${(readiness.elapsedMs / 1_000).toFixed(1)}s, ${readiness.delayMs} ms apart${readiness.firstDetail ? `; first attempt: ${readiness.firstDetail}` : ""}`;
}

function observationLine(observation: ViewerHealthProbeObservation): string {
  const answered = observation.status === 0
    ? `no response (${observation.error ?? "transport failure"})`
    : `HTTP ${observation.status}`;
  return `${observation.ok ? "pass" : "FAIL"} ${observation.name} ${observation.url} -> ${answered} in ${observation.elapsedMs} ms, expected ${observation.expected}`;
}
