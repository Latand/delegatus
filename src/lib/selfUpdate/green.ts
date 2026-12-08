import { MeasuredCache } from "@/lib/cacheTelemetry";
/* An exact-tree, merged-PR check for unattended checkout updates. */
import { githubRepositoryOfRemote } from "@/lib/forge/workLinks";
import { readBranchRequiredChecks, type RequiredCheck } from "@/lib/forge/requiredChecks";
import { rollupLatestChecksByName } from "@/lib/forge/checkRollup";
import {
  CANDIDATE_ARTIFACT_WORKFLOW, expectedCandidateArtifactRepository, readCandidateArtifactEvidence,
} from "@/runtime-host/candidateArtifactEvidence";
import { runGit } from "./git";

export type GreenVerdict = { state: "green" | "red" | "pending" | "checks-timeout" | "no-checks" | "no-pull-request" | "untested-tree" | "unknown" | "unavailable"; detail?: string; checks?: string[]; optionalCheckFailures?: string[]; done?: number; total?: number; nextAt?: string; firstReadAt?: string };
export interface GreenPorts {
  fetch: typeof fetch;
  treeOf(repo: string, sha: string): Promise<string>;
  containsArtifactWorkflow?(repo: string, sha: string): Promise<boolean>;
  now(): number;
}
const defaultPorts: GreenPorts = {
  fetch,
  async treeOf(repo, sha) {
    const result = await runGit(["rev-parse", "--verify", `${sha}^{tree}`], repo);
    if (result.code !== 0) throw new Error("target tree is unreadable");
    return result.stdout.trim();
  },
  async containsArtifactWorkflow(repo, sha) {
    const result = await runGit(["ls-tree", sha, "--", CANDIDATE_ARTIFACT_WORKFLOW], repo);
    if (result.code !== 0) throw new Error("could not read the target's artifact workflow");
    return Boolean(result.stdout.trim());
  },
  now: Date.now,
};
const TIMEOUT_MS = 15_000;
const WAIT_MS = 90 * 60_000;
class GitHubReadError extends Error {
  constructor(message: string, readonly nextAt?: string) { super(message); }
}

export class GreenReader {
  private readonly final = new MeasuredCache<string, GreenVerdict>("verdicts", "selfUpdate/green");
  private readonly firstPending = new Map<string, number>();
  private readonly required = new Map<string, { at: number; checks: RequiredCheck[] }>();
  constructor(private readonly ports: GreenPorts = defaultPorts) {}

  async readArtifact(remote: string, target: string, checkout: string, options?: { required?: boolean }): Promise<GreenVerdict> {
    if (!/^[a-f0-9]{40}$/.test(target)) return { state: "unknown", detail: "artifact revision is not an exact commit" };
    try {
      const contains = this.ports.containsArtifactWorkflow ?? defaultPorts.containsArtifactWorkflow!;
      const repository = await expectedCandidateArtifactRepository(remote, () => contains(checkout, target));
      if (!repository) return options?.required ? { state: "red", detail: "This revision has no supported artifact workflow" } : { state: "green" };
      const verdict = await readCandidateArtifactEvidence(repository, {
        revision: target, tree: await this.ports.treeOf(checkout, target),
      }, this.ports.fetch, { pendingLookup: options?.required === true });
      return verdict.state === "pass" ? { state: "green" } : {
        state: verdict.state === "refused" ? "red" : verdict.state === "unavailable" ? "unknown" : "pending",
        detail: verdict.detail, ...(verdict.retryAfter ? { nextAt: verdict.retryAfter } : {}),
      };
    } catch {
      return { state: "unknown", detail: "artifact evidence could not be checked against the target tree" };
    }
  }

  private async page(url: string): Promise<{ body: unknown; next: string | null }> {
    const response = await this.ports.fetch(url, { headers: { accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) {
      const reset = Number(response.headers.get("x-ratelimit-reset"));
      const retryAfter = response.headers.get("retry-after");
      const rateLimited = response.status === 429 || response.status === 403
        && (response.headers.get("x-ratelimit-remaining") === "0" || retryAfter !== null);
      const nextAt = rateLimited && retryAfter && /^\d{1,6}$/.test(retryAfter)
        ? new Date(this.ports.now() + Number(retryAfter) * 1_000).toISOString()
        : reset > 0 && reset < 8.64e12 ? new Date(reset * 1_000).toISOString() : undefined;
      throw new GitHubReadError(`GitHub HTTP ${response.status}${nextAt ? `; retry after ${nextAt}` : ""}`, nextAt);
    }
    const match = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get("link") ?? "");
    return { body: await response.json(), next: match?.[1] ?? null };
  }
  private async list(url: string): Promise<unknown[]> {
    const all: unknown[] = [];
    let next: string | null = url;
    for (let pages = 0; next && pages < 10; pages++) {
      if (!next.startsWith("https://api.github.com/")) throw new Error("GitHub pagination left its host");
      const page = await this.page(next);
      if (!Array.isArray(page.body)) throw new Error("GitHub returned an invalid list");
      all.push(...page.body);
      next = page.next;
    }
    if (next) throw new Error("GitHub returned too many pages");
    return all;
  }
  private async checkRuns(url: string): Promise<unknown[]> {
    const all: unknown[] = [];
    let next: string | null = url;
    for (let pages = 0; next && pages < 10; pages++) {
      if (!next.startsWith("https://api.github.com/")) throw new Error("GitHub pagination left its host");
      const page = await this.page(next);
      const runs = (page.body as { check_runs?: unknown })?.check_runs;
      if (!Array.isArray(runs)) throw new Error("GitHub returned invalid check runs");
      all.push(...runs);
      next = page.next;
    }
    if (next) throw new Error("GitHub returned too many check runs");
    return all;
  }
  private async workflowRuns(url: string): Promise<unknown[]> {
    const all: unknown[] = [];
    let next: string | null = url;
    for (let pages = 0; next && pages < 10; pages++) {
      if (!next.startsWith("https://api.github.com/")) throw new Error("GitHub pagination left its host");
      const page = await this.page(next);
      const runs = (page.body as { workflow_runs?: unknown })?.workflow_runs;
      if (!Array.isArray(runs)) throw new Error("GitHub returned invalid workflow runs");
      all.push(...runs);
      next = page.next;
    }
    if (next) throw new Error("GitHub returned too many pages");
    return all;
  }
  private async requiredChecks(repository: string, branch: string, fresh: boolean): Promise<RequiredCheck[]> {
    const key = `${repository}:${branch}`;
    const cached = this.required.get(key);
    if (!fresh && cached && this.ports.now() - cached.at < 30 * 60_000) return cached.checks;
    const checks = await readBranchRequiredChecks(repository, branch,
      async path => (await this.page(`https://api.github.com/${path}`)).body,
      path => this.list(`https://api.github.com/${path}`));
    this.required.set(key, { at: this.ports.now(), checks });
    return checks;
  }
  async read(remote: string, branch: string, target: string, checkout: string, firstReadAt?: string, fresh = false,
    policy: "automatic" | "manual-update" | "exact-deploy" | "managed-update" = "automatic"): Promise<GreenVerdict> {
    const repository = githubRepositoryOfRemote(remote);
    if (!repository) return { state: "unavailable" };
    const exactDeploy = policy === "exact-deploy";
    const managedUpdate = policy === "managed-update";
    const manualUpdate = policy === "manual-update" || managedUpdate;
    const requiredPolicy = exactDeploy || manualUpdate;
    const cacheKey = requiredPolicy ? `${target}:${policy}` : target;
    const cached = this.final.get(cacheKey);
    if (cached && !fresh) return cached;
    if (cached && managedUpdate) this.final.delete(cacheKey);
    const finish = (verdict: GreenVerdict) => {
      // A failed run can be rerun. The next deployment must read its result,
      // including when this fresh failure replaced a previously cached green.
      if (verdict.state === "red" || (managedUpdate && verdict.state !== "green")) this.final.delete(cacheKey);
      else if (!["pending", "unknown"].includes(verdict.state)) {
        this.final.set(cacheKey, verdict);
        if (this.final.size > 32) this.final.delete(this.final.keys().next().value!);
      }
      return verdict;
    };
    try {
      const api = `https://api.github.com/repos/${repository}`;
      let evidence = target;
      let exactTarget = false;
      if (!managedUpdate) {
        const pulls = await this.list(`${api}/commits/${target}/pulls?per_page=100`);
        const pull = pulls.find((item) => {
          const value = item as { merged_at?: string | null; merge_commit_sha?: string; base?: { ref?: string } };
          return value.merged_at && value.merge_commit_sha === target && value.base?.ref === branch;
        }) as { head?: { sha?: string } } | undefined;
        const head = pull?.head?.sha;
        if (!head || !/^[a-f0-9]{40}$/.test(head)) return finish({ state: "no-pull-request" });
        const commit = (await this.page(`${api}/commits/${head}`)).body as { commit?: { tree?: { sha?: string } } };
        const headTree = commit?.commit?.tree?.sha;
        if (!headTree) throw new Error("GitHub returned no head tree");
        exactTarget = headTree !== await this.ports.treeOf(checkout, target);
        // Delegatus runs its runtime gate on main as well as PRs. Only that
        // app-bound required gate can certify a different, post-merge tree.
        if (exactTarget && !["latand/delegatus", "latand/live-log-viewer-next"].includes(repository.toLowerCase())) return { state: "untested-tree" };
        evidence = exactDeploy || exactTarget ? target : head;
      }
      const [runs, statuses, required] = await Promise.all([
        this.checkRuns(`${api}/commits/${evidence}/check-runs?per_page=100`),
        this.list(`${api}/commits/${evidence}/statuses?per_page=100`),
        this.requiredChecks(repository, branch, fresh),
      ]);
      let runtimeGatePending = false;
      let runtimeGateRed = false;
      if (exactTarget) {
        const gate = required.find(check => check.name === "runtime-gate" && check.appId === 15368);
        if (!gate) return { state: "untested-tree" };
        const workflows = await this.workflowRuns(`${api}/actions/runs?head_sha=${target}&event=push&per_page=100`);
        const matching = workflows.filter(value => {
          const run = value as { path?: string; head_sha?: string; event?: string };
          return run.path === ".github/workflows/bun-runtime.yml" && run.head_sha === target && run.event === "push";
        }) as { id?: number; created_at?: string; status?: string; conclusion?: string; check_suite_id?: number }[];
        matching.sort((a, b) => (Date.parse(b.created_at ?? "") || 0) - (Date.parse(a.created_at ?? "") || 0) || (b.id ?? 0) - (a.id ?? 0));
        const workflow = matching[0];
        if (!workflow || workflow.status !== "completed" || workflow.conclusion !== "success" || !Number.isSafeInteger(workflow.check_suite_id)) {
          if (workflow?.status === "completed" && workflow.conclusion === "failure") runtimeGateRed = true;
          else runtimeGatePending = true;
        } else {
          const gates = runs.filter(run => {
            const item = run as { name?: unknown; app?: { id?: unknown }; check_suite?: { id?: number }; status?: string; conclusion?: string };
            return item.name === gate.name && item.app?.id === gate.appId && item.check_suite?.id === workflow.check_suite_id
              && item.status === "completed" && item.conclusion === "success";
          });
          runtimeGatePending = !gates.length;
        }
      }
      const runGroups = new Map<number | null, Record<string, unknown>[]>();
      for (const run of runs) {
        const item = run as Record<string, unknown>;
        const appId = (item.app as { id?: unknown } | null)?.id;
        const group = Number.isInteger(appId) ? appId as number : null;
        const entries = runGroups.get(group) ?? [];
        // Optional cancellations settle like neutral/skipped runs. Required
        // checks retain their verdict and their configured GitHub App binding.
        const optionalCancellation = item.status === "completed" && item.conclusion === "cancelled"
          && !required.some(check => check.name === item.name && (check.appId === null || check.appId === group));
        entries.push({ ...item, startedAt: item.started_at, conclusion: optionalCancellation ? "neutral" : item.conclusion });
        runGroups.set(group, entries);
      }
      // The statuses endpoint returns newest first. Keep that order when
      // created_at ties; rollupChecks cannot distinguish statuses within a second.
      const seenStatuses = new Set<string>();
      const latestStatuses = statuses.flatMap((status) => {
        if (!status || typeof status !== "object") return [];
        const item = status as Record<string, unknown>;
        const context = typeof item.context === "string" ? item.context : "";
        if (!context || seenStatuses.has(context)) return [];
        seenStatuses.add(context);
        return [{ ...item, startedAt: item.created_at }];
      });
      const checks = [
        ...[...runGroups].flatMap(([appId, entries]) => {
          if (!requiredPolicy) return rollupLatestChecksByName(entries).map(check => ({ ...check, kind: "run" as const, appId }));
          // A queued rerun has no started_at yet. REST ids still establish
          // which same-app run is newer; a missing timestamp cannot revive
          // the preceding run's failure.
          const latestIds = new Map<unknown, number>();
          for (const entry of entries) if (typeof entry.id === "number" && Number.isSafeInteger(entry.id))
            latestIds.set(entry.name, Math.max(latestIds.get(entry.name) ?? 0, entry.id));
          return rollupLatestChecksByName(entries.filter(entry => !latestIds.has(entry.name) || entry.id === latestIds.get(entry.name)))
            .map(check => ({ ...check, kind: "run" as const, appId }));
        }),
        ...rollupLatestChecksByName(latestStatuses).map((check) => ({ ...check, kind: "status" as const, appId: null })),
      ];
      const requiredOnly = requiredPolicy && required.length > 0;
      if (!checks.length) {
        if (runtimeGateRed) return finish({ state: "red", detail: "runtime-gate",
          checks: manualUpdate ? ["runtime-gate"] : [...new Set([...required.map(check => check.name), "runtime-gate"])].sort() });
        return requiredOnly ? { state: "pending", done: 0, total: required.length, checks: required.map(check => check.name).sort() }
          : finish({ state: "no-checks", checks: required.map(check => check.name).sort() });
      }
      // Manual updates and exact deploys use the same branch protection. An
      // exact deploy with an empty required set keeps every observed check in
      // scope. A manual update gates on the required checks alone, so a branch
      // that confirms none (a readable answer, never an unreadable one, which
      // is "unknown" above) leaves nothing to gate on: every observed check is
      // optional there, and a red one is the warning, not a refusal.
      const isRequired = (check: (typeof checks)[number]) => required.some(({ name, appId }) => check.name === name
        && (appId === null || (check.kind === "run" && check.appId === appId)));
      const relevant = requiredOnly ? checks.filter(isRequired) : manualUpdate ? [] : checks;
      const red = relevant.filter(check => check.verdict === "red").map(check => check.name);
      const notGreen = [...new Set([...relevant.filter(check => check.verdict !== "green").map(check => check.name),
        ...required.filter(({ name, appId }) => !checks.some(check => check.name === name && check.verdict === "green"
          && (appId === null || (check.kind === "run" && check.appId === appId)))).map(check => check.name)])].sort();
      if (red.length || runtimeGateRed) return finish({ state: "red", detail: red[0] ?? "runtime-gate",
        checks: [...new Set([...(manualUpdate ? red : notGreen), ...(runtimeGateRed || (!manualUpdate && runtimeGatePending) ? ["runtime-gate"] : [])])].sort() });
      const done = requiredOnly ? required.filter(({ name, appId }) => checks.some(check => check.name === name && check.verdict === "green"
        && (appId === null || (check.kind === "run" && check.appId === appId)))).length : relevant.filter(check => check.verdict === "green").length;
      const total = requiredOnly ? required.length : relevant.length;
      const missing = required.find(({ name, appId }) => !checks.some((check) => check.name === name && check.verdict === "green"
        && (appId === null || (check.kind === "run" && check.appId === appId))));
      if (done === total && !missing && !runtimeGatePending) {
        const optionalCheckFailures = manualUpdate
          ? [...new Set(checks.filter(check => check.verdict === "red" && !isRequired(check)).map(check => check.name))].sort() : [];
        return finish({ state: "green", done, total, ...(optionalCheckFailures.length ? { optionalCheckFailures } : {}) });
      }
      if (runtimeGatePending) return { state: "pending", done, total, detail: "runtime-gate", checks: [...new Set([...notGreen, "runtime-gate"])].sort() };
      if (requiredPolicy) return { state: "pending", done, total, detail: missing?.name, checks: notGreen };
      const persistedFirst = firstReadAt ? Date.parse(firstReadAt) : NaN;
      const first = this.firstPending.get(target) ?? (Number.isFinite(persistedFirst) ? persistedFirst : this.ports.now());
      this.firstPending.set(target, first);
      if (this.ports.now() - first >= WAIT_MS) return finish({ state: "checks-timeout", detail: missing?.name, checks: notGreen });
      return { state: "pending", done, total, detail: missing?.name, checks: notGreen, firstReadAt: new Date(first).toISOString() };
    } catch (error) {
      return { state: "unknown", detail: error instanceof Error ? error.message : String(error),
        ...(error instanceof GitHubReadError && error.nextAt ? { nextAt: error.nextAt } : {}) };
    }
  }
}
