export const BRANCH_RULES_PER_PAGE = 100;

export type RequiredCheck = { name: string; appId: number | null };

/** Read classic protection and all active rules (including inherited rulesets)
 * before accepting the required checks for a branch. */
export async function readBranchRequiredChecks(repository: string, branch: string,
  read: (path: string) => Promise<unknown>, list: (path: string) => Promise<unknown[]>): Promise<RequiredCheck[]> {
  const api = `repos/${repository}`;
  const ref = encodeURIComponent(branch);
  const [branchBody, rules] = await Promise.all([
    read(`${api}/branches/${ref}`),
    list(`${api}/rules/branches/${ref}?per_page=${BRANCH_RULES_PER_PAGE}`),
  ]);
  const branchView = branchBody as { protected?: unknown; protection?: unknown } | null;
  if (!branchView || typeof branchView !== "object" || typeof branchView.protected !== "boolean") {
    throw new Error("GitHub returned an invalid branch protection response");
  }
  const protection = branchView.protection;
  // GitHub may omit protection on an unprotected branch.
  if (protection === undefined) {
    if (branchView.protected) throw new Error("GitHub returned an invalid branch protection response");
  } else if (protection === null || typeof protection !== "object" || Array.isArray(protection)) {
    throw new Error("GitHub returned an invalid branch protection response");
  }
  // When present, required_status_checks must identify the configured set.
  const status = (protection as { required_status_checks?: unknown } | undefined)?.required_status_checks;
  if (status !== undefined && (!status || typeof status !== "object" || Array.isArray(status))) {
    throw new Error("GitHub returned an invalid required status checks response");
  }
  const { contexts, checks: configured } = (status ?? {}) as { contexts?: unknown; checks?: unknown };
  if (status !== undefined && contexts === undefined && configured === undefined) {
    throw new Error("GitHub returned required status checks without a required set");
  }
  if (contexts !== undefined && (!Array.isArray(contexts) || !contexts.every((name) => typeof name === "string"))) {
    throw new Error("GitHub returned invalid required checks");
  }
  if (configured !== undefined && (!Array.isArray(configured) || !configured.every((check) =>
    check && typeof check === "object" && typeof check.context === "string"
    && (check.app_id === null || Number.isSafeInteger(check.app_id))))) {
    throw new Error("GitHub returned invalid required check sources");
  }
  const checks = ((configured as { context: string; app_id: number | null }[] | undefined) ?? [])
    .map(({ context, app_id }) => ({ name: context, appId: app_id === -1 ? null : app_id }));
  for (const name of (contexts as string[] | undefined) ?? []) {
    if (!checks.some((check) => check.name === name)) checks.push({ name, appId: null });
  }
  // Validate every rule before accepting the combined requirements.
  for (const rule of rules) {
    const type = (rule as { type?: unknown } | null)?.type;
    if (typeof type !== "string" || !type.trim()) {
      throw new Error("GitHub returned an invalid branch rule");
    }
    if (type.trim() !== "required_status_checks") continue;
    const configuredByRule = (rule as { parameters?: { required_status_checks?: unknown } }).parameters?.required_status_checks;
    if (!Array.isArray(configuredByRule) || !configuredByRule.every((check) =>
      check && typeof check === "object" && typeof check.context === "string" && check.context
      && (check.integration_id === undefined || check.integration_id === null || Number.isSafeInteger(check.integration_id)))) {
      throw new Error("GitHub returned invalid ruleset required checks");
    }
    for (const { context, integration_id } of configuredByRule as { context: string; integration_id?: number | null }[]) {
      // An omitted integration or -1 accepts the check from any source.
      const appId = integration_id === undefined || integration_id === -1 ? null : integration_id;
      if (!checks.some((check) => check.name === context && check.appId === appId)) checks.push({ name: context, appId });
    }
  }
  return checks;
}
