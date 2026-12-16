/* Shared check verdict rules for auto-merge and self-update. */
/** Conclusions that make a check red (§4.3). */
const RED = new Set(["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);
const GREEN = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);


export type CheckVerdict = "pending" | "green" | "red";
export type ReadCheck = {
  name: string; verdict: CheckVerdict; source?: "status" | "check"; appId?: number | null; workflow?: string | null;
  /** These hold a required gate without counting as optional failures. */
  nonPassingConclusion?: "SKIPPED" | "NEUTRAL";
};

export type PullRequestView = {
  state: string;
  isDraft: boolean;
  headRefOid: string;
  baseRefName: string;
  mergeable: string | null;
  mergeStateStatus: string | null;
  reviewDecision: string | null;
  mergeCommit: string | null;
  mergedAt: string | null;
  checks: ReadCheck[];
};

type CheckSource = "status" | "check";

function checkOf(entry: Record<string, unknown>): (ReadCheck & { source: CheckSource; at: number; workflowId?: string }) | null {
  const started = Date.parse(typeof entry.startedAt === "string" ? entry.startedAt : "");
  const at = Number.isFinite(started) ? started : 0;
  if (entry.__typename === "StatusContext" || (typeof entry.context === "string" && entry.name === undefined)) {
    const name = typeof entry.context === "string" ? entry.context : "";
    const state = String(entry.state ?? "").toUpperCase();
    if (!name) return null;
    return { name, source: "status", appId: null, workflow: null, at, verdict: state === "SUCCESS" ? "green" : RED.has(state) ? "red" : "pending" };
  }
  const name = typeof entry.name === "string" ? entry.name : "";
  if (!name) return null;
  /* A pending run answers `conclusion: ""` and a zero `completedAt`. */
  const status = String(entry.status ?? "").toUpperCase();
  const conclusion = String(entry.conclusion ?? "").toUpperCase();
  const suite = entry.checkSuite && typeof entry.checkSuite === "object" ? entry.checkSuite as Record<string, unknown> : {};
  const restApp = entry.app as { id?: unknown } | null | undefined;
  const graphqlApp = suite.app as { databaseId?: unknown } | null | undefined;
  const reportedAppId = restApp?.id ?? graphqlApp?.databaseId;
  const appId = typeof reportedAppId === "number" && Number.isSafeInteger(reportedAppId) && reportedAppId > 0 ? reportedAppId : null;
  const workflowRun = suite.workflowRun && typeof suite.workflowRun === "object" ? suite.workflowRun as Record<string, unknown> : {};
  const workflow = workflowRun.workflow && typeof workflowRun.workflow === "object"
    ? workflowRun.workflow as Record<string, unknown> : {};
  const workflowName = typeof workflow.name === "string" && workflow.name.length ? workflow.name : null;
  const workflowId = typeof workflow.id === "string" && workflow.id ? workflow.id : undefined;
  const verdict = status !== "COMPLETED" ? "pending"
    : RED.has(conclusion) ? "red" : GREEN.has(conclusion) ? "green" : "pending";
  return { name, source: "check", appId, workflow: workflowName, workflowId, at, verdict };
}

/** Keep independent sources and workflows separate; only a proved app/workflow rerun supersedes. */
export function rollupChecksWithIdentity(rollup: unknown, requireSuccess = false): ReadCheck[] {
  const byIdentity = new Map<string, NonNullable<ReturnType<typeof checkOf>> & { ambiguous?: boolean }>();
  const unproven: Array<NonNullable<ReturnType<typeof checkOf>>> = [];
  for (const entry of Array.isArray(rollup) ? rollup : []) {
    if (!entry || typeof entry !== "object") continue;
    const check = checkOf(entry as Record<string, unknown>);
    if (!check) continue;
    if (requireSuccess && check.source === "check" && check.verdict === "green") {
      const conclusion = String(entry.conclusion).toUpperCase();
      if (conclusion === "SKIPPED" || conclusion === "NEUTRAL") {
        check.nonPassingConclusion = conclusion;
        check.verdict = "red";
      }
    }
    const workflow = check.workflowId ? `id:${check.workflowId}` : check.workflow ? `name:${check.workflow}` : null;
    const identity = check.source === "status" ? `status\0${check.name}`
      : check.appId != null && workflow ? `check\0${check.appId}\0${workflow}\0${check.name}` : null;
    if (identity === null) { unproven.push(check); continue; }
    const previous = byIdentity.get(identity);
    if (!previous || check.at > previous.at) byIdentity.set(identity, check);
    else if (check.at === previous.at && check.verdict !== previous.verdict) byIdentity.set(identity, { ...check, verdict: "pending", ambiguous: true });
  }
  // Missing provenance cannot prove a rerun supersedes another result. Keep
  // every verdict: all-green duplicates are settled, and a failure or pending
  // run remains effective regardless of the order gh returned them in.
  const checks = [...byIdentity.values(), ...unproven];
  return checks
    .map(({ name, source, appId, workflow, verdict, nonPassingConclusion }) => ({
      name, verdict, source, appId, workflow, ...(nonPassingConclusion && { nonPassingConclusion }),
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || (a.source ?? "").localeCompare(b.source ?? "")
      || (a.workflow ?? "").localeCompare(b.workflow ?? "") || (a.appId ?? -1) - (b.appId ?? -1));
}

/** Compact projection used by consumers that only need names and verdicts. */
export function rollupChecks(rollup: unknown): ReadCheck[] {
  return rollupChecksWithIdentity(rollup).map(({ name, verdict }) => ({ name, verdict }));
}

/** Legacy REST readers receive check runs grouped by app but without workflow
 * provenance. Preserve their same-name rerun ordering; identity-sensitive
 * callers must use rollupChecksWithIdentity instead. */
export function rollupLatestChecksByName(rollup: unknown): ReadCheck[] {
  const byName = new Map<string, NonNullable<ReturnType<typeof checkOf>>>();
  for (const entry of Array.isArray(rollup) ? rollup : []) {
    if (!entry || typeof entry !== "object") continue;
    const check = checkOf(entry as Record<string, unknown>);
    if (!check) continue;
    const previous = byName.get(check.name);
    if (!previous || check.at >= previous.at) byName.set(check.name, check);
  }
  return [...byName.values()].map(({ name, verdict }) => ({ name, verdict }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
