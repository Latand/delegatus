import { describe, expect, test } from "bun:test";
import { candidateArtifactExternalId, CANDIDATE_ARTIFACT_CHECK } from "@/runtime-host/candidateArtifactEvidence";
import { binding, passingArtifact } from "@/runtime-host/fixtures/candidateArtifactEvidence";
import { GreenReader } from "./green";
import { CANONICAL_REMOTE } from "./git";

const SHA = "a".repeat(40);
const HEAD = "b".repeat(40);
const TREE = "c".repeat(40);

test("the managed artifact read checks the exact target and leaves older revisions eligible", async () => {
  let contains = true;
  const calls: string[] = [];
  const subject = new GreenReader({
    fetch: (async (url: string) => { calls.push(url); return Response.json({ check_runs: [] }); }) as typeof fetch,
    treeOf: async (_repo, revision) => { expect(revision).toBe(SHA); return TREE; },
    containsArtifactWorkflow: async (_repo, revision) => { expect(revision).toBe(SHA); return contains; },
    now: () => 0,
  });
  expect(await subject.readArtifact("https://github.com/example/project", SHA, "mirror")).toMatchObject({
    state: "pending", detail: expect.stringContaining("no artifact evidence"),
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain(`/commits/${SHA}/check-runs`);
  contains = false;
  expect(await subject.readArtifact("https://github.com/example/project", SHA, "mirror")).toEqual({ state: "green" });
  expect(calls).toHaveLength(1);
  expect(await subject.readArtifact("https://github.com/example/project", SHA, "mirror", { required: true }))
    .toMatchObject({ state: "red", detail: "This revision has no supported artifact workflow" });
  expect(calls).toHaveLength(1);
});

test("required artifact evidence binds the exact tree to a successful producer", async () => {
  const evidence = passingArtifact();
  const producer = evidence.producer;
  let tree = binding.tree;
  const subject = new GreenReader({
    fetch: (async (url: string) => Response.json(url.includes("/check-runs") ? { check_runs: [{
      id: 1, name: CANDIDATE_ARTIFACT_CHECK, app: { id: 15368 }, head_sha: binding.revision,
      status: "completed", conclusion: "success", external_id: candidateArtifactExternalId(producer),
      output: { text: JSON.stringify(evidence) },
    }] } : {
      id: producer.runId, run_attempt: producer.runAttempt, path: producer.path, event: producer.event,
      head_sha: binding.revision, head_branch: "main", status: "completed", conclusion: "success",
    })) as typeof fetch,
    treeOf: async () => tree,
    containsArtifactWorkflow: async () => true,
    now: () => 0,
  });
  const check = () => subject.readArtifact("https://github.com/example/project", binding.revision, "mirror", { required: true });
  expect(await check()).toEqual({ state: "green" });
  tree = "d".repeat(40);
  expect(await check()).toMatchObject({ state: "red" });
});

function reader(options: { runs?: Record<string, unknown>[]; targetRuns?: Record<string, unknown>[]; statuses?: Record<string, unknown>[]; required?: string[]; requiredChecks?: { context: string; app_id: number }[]; workflowRuns?: Record<string, unknown>[]; pull?: boolean; mergeSha?: string; tree?: string; response?: number; invalidBranch?: boolean; unprotected?: boolean; branchStatus?: number; rules?: unknown; rulesStatus?: number; statusChecks?: unknown } = {}) {
  let reads = 0;
  let now = 1_000;
  const calls: string[] = [];
  const fetcher = async (input: string | URL | Request) => {
    const url = String(input);
    reads += 1;
    calls.push(url);
    if (options.response) return new Response("{}", { status: options.response });
    const rules = url.includes("/rules/branches/");
    if (options.rulesStatus && rules) return new Response("{}", { status: options.rulesStatus });
    if (options.branchStatus && url.includes("/branches/") && !rules) return new Response("{}", { status: options.branchStatus });
    const body = url.includes("/pulls") ? (options.pull === false ? [] : [{ merged_at: "2026-01-01", merge_commit_sha: options.mergeSha ?? SHA, base: { ref: "main" }, head: { sha: HEAD } }])
      : url.includes("/check-runs") ? { check_runs: (url.includes(`/commits/${SHA}/`) ? options.targetRuns : undefined) ?? options.runs ?? [{ name: "test", status: "completed", conclusion: "success", started_at: "2026-01-01" }] }
      : url.includes("/statuses") ? options.statuses ?? []
      : url.includes("/actions/runs?") ? { workflow_runs: options.workflowRuns ?? [] }
      : rules ? options.rules ?? []
      : url.includes("/branches/") ? (options.invalidBranch ? {} : options.unprotected ? { protected: false } : { protected: true, protection: { required_status_checks: "statusChecks" in options ? options.statusChecks : { contexts: options.required ?? [], checks: options.requiredChecks ?? [] } } })
      : { commit: { tree: { sha: options.tree ?? TREE } } };
    return Response.json(body);
  };
  const subject = new GreenReader({ fetch: fetcher as typeof fetch, treeOf: async () => TREE, now: () => now });
  return { subject, calls, reads: () => reads, advance: (ms: number) => { now += ms; } };
}

describe("green merge evidence", () => {
  test("managed Update reads required CI on the tracked SHA without a PR lookup", async () => {
    const remote = "github.com/example/project";
    const targetRuns = [{ id: 1, name: "types", status: "queued", conclusion: null as string | null }];
    const h = reader({ pull: false, targetRuns, required: ["types"] });
    const check = (fresh = false) => h.subject.read(remote, "main", SHA, "mirror", undefined, fresh, "managed-update");
    expect(await check()).toMatchObject({ state: "pending", checks: ["types"] });
    targetRuns[0]!.status = "completed";
    targetRuns[0]!.conclusion = "success";
    expect(await check()).toMatchObject({ state: "green", done: 1, total: 1 });
    const count = h.reads();
    expect(await check()).toMatchObject({ state: "green" });
    expect(h.reads()).toBe(count);
    targetRuns[0]!.conclusion = "failure";
    expect(await check(true)).toMatchObject({ state: "red", checks: ["types"] });
    expect(h.calls.filter(url => url.includes("/pulls"))).toEqual([]);
    expect(h.calls.filter(url => url.includes("/check-runs")).every(url => url.includes(`/commits/${SHA}/`))).toBe(true);
  });

  test("exact deployment reads required checks on the target while the equal-tree PR head is red", async () => {
    const targetRuns = [
      { id: 12, name: "runtime-gate", status: "in_progress", conclusion: null as string | null, app: { id: 15368 } },
      { id: 13, name: "typecheck", status: "queued", conclusion: null as string | null, app: { id: 15368 } },
      { id: 14, name: "build", status: "in_progress", conclusion: null as string | null, app: { id: 15368 } },
    ];
    const h = reader({ runs: [{ name: "Minimum macOS SQLite", status: "completed", conclusion: "failure", app: { id: 15368 } }],
      targetRuns, requiredChecks: [{ context: "runtime-gate", app_id: 15368 }, { context: "typecheck", app_id: 15368 }] });
    expect(await h.subject.read("github.com/latand/delegatus", "main", SHA, "/checkout", undefined, true, "exact-deploy"))
      .toMatchObject({ state: "pending", checks: ["runtime-gate", "typecheck"], total: 2 });
    expect(h.calls.some(url => url.includes(`/commits/${SHA}/check-runs?`))).toBe(true);
    h.advance(91 * 60_000);
    expect(await h.subject.read("github.com/latand/delegatus", "main", SHA, "/checkout", undefined, true, "exact-deploy"))
      .toMatchObject({ state: "pending", checks: ["runtime-gate", "typecheck"] });
    for (const check of targetRuns.slice(0, 2)) { check.status = "completed"; check.conclusion = "success"; }
    expect(await h.subject.read("github.com/latand/delegatus", "main", SHA, "/checkout", undefined, true, "exact-deploy"))
      .toMatchObject({ state: "green", done: 2, total: 2 });
    // The exact-deploy verdict must never authorize the automatic policy.
    expect(await h.subject.read("github.com/example/project", "main", SHA, "/checkout"))
      .toMatchObject({ state: "red", detail: "Minimum macOS SQLite" });
  });

  test.each(["success", "failure"])("an exact target required check reports %s and keeps its app binding", async conclusion => {
    const h = reader({ requiredChecks: [{ context: "runtime-gate", app_id: 15368 }], targetRuns: [
      { id: 12, name: "runtime-gate", status: "completed", conclusion, app: { id: 15368 } },
      { id: 13, name: "runtime-gate", status: "completed", conclusion: "failure", app: { id: 999 } },
      { id: 14, name: "optional-build", status: "completed", conclusion: "failure", app: { id: 15368 } },
    ] });
    expect(await h.subject.read("github.com/example/project", "main", SHA, "/checkout", undefined, true, "exact-deploy"))
      .toMatchObject(conclusion === "success" ? { state: "green" } : { state: "red", detail: "runtime-gate", checks: ["runtime-gate"] });
  });

  test("an exact target with missing required checks remains pending despite a green PR head", async () => {
    const h = reader({ targetRuns: [], required: ["runtime-gate", "typecheck"] });
    expect(await h.subject.read("github.com/example/project", "main", SHA, "/checkout", undefined, true, "exact-deploy"))
      .toMatchObject({ state: "pending", checks: ["runtime-gate", "typecheck"], total: 2 });
  });

  test("exact deploy reports another required failure while runtime-gate is still running", async () => {
    const h = reader({ tree: "different-tree", requiredChecks: [{ context: "runtime-gate", app_id: 15368 }, { context: "typecheck", app_id: 15368 }],
      workflowRuns: [{ id: 77, path: ".github/workflows/bun-runtime.yml", head_sha: SHA, event: "push", status: "in_progress", check_suite_id: 88 }],
      targetRuns: [{ id: 90, name: "typecheck", status: "completed", conclusion: "failure", app: { id: 15368 } }] });
    expect(await h.subject.read("github.com/latand/delegatus", "main", SHA, "/checkout", undefined, true, "exact-deploy"))
      .toMatchObject({ state: "red", checks: ["runtime-gate", "typecheck"] });
  });

  test("a failed runtime workflow stays red even when its check-run receipt is missing", async () => {
    const h = reader({ tree: "different-tree", requiredChecks: [{ context: "runtime-gate", app_id: 15368 }, { context: "typecheck", app_id: 15368 }],
      workflowRuns: [{ id: 77, path: ".github/workflows/bun-runtime.yml", head_sha: SHA, event: "push", status: "completed", conclusion: "failure", check_suite_id: 88 }],
      targetRuns: [] });
    expect(await h.subject.read("github.com/latand/delegatus", "main", SHA, "/checkout", undefined, true, "exact-deploy"))
      .toMatchObject({ state: "red", detail: "runtime-gate", checks: ["runtime-gate", "typecheck"] });
  });

  for (const policy of ["exact-deploy", "manual-update", "managed-update", "automatic"] as const) {
    const run = (id: number, result: string) => ({
      id, name: "audit", app: { id: 15368 },
      ...(["queued", "in_progress"].includes(result) ? { status: result, conclusion: null }
        : { status: "completed", conclusion: result }),
    });
    const check = async (runs: Record<string, unknown>[]) => {
      const h = reader({ requiredChecks: [{ context: "audit", app_id: 15368 }], runs });
      const verdict = await h.subject.read(CANONICAL_REMOTE, "main", SHA, "mirror", undefined, true, policy);
      return { verdict, url: new URL(h.calls.find(url => url.includes("/check-runs"))!) };
    };
    test.each(["queued", "in_progress", "cancelled"])(`${policy} keeps success across a %s repeat`, async repeat => {
      const { verdict, url } = await check([run(4, repeat), run(1, "failure"), run(3, "success")]);
      expect(verdict).toMatchObject({ state: "green", done: 1, total: 1 });
      expect(url.searchParams.get("filter")).toBe("all");
    });
    test.each(["queued", "in_progress", "cancelled"])(`${policy} waits without success after %s`, async repeat => {
      const { verdict } = await check([run(4, repeat), { ...run(3, "success"), app: { id: 999 } }]);
      expect(verdict).toMatchObject({ state: "pending", checks: ["audit"], done: policy === "automatic" ? 1 : 0 });
    });
    test(`${policy} keeps the newer failure across unfinished and cancelled repeats`, async () => {
      const { verdict } = await check([run(4, "queued"), run(2, "failure"), run(3, "cancelled"), run(1, "success")]);
      expect(verdict).toMatchObject({ state: "red", detail: "audit", checks: ["audit"] });
    });
    // Oldest to newest. Only a success or a failure decides.
    test.each([
      [["skipped", "cancelled"], "pending"],
      [["skipped"], "pending"],
      [["neutral"], "pending"],
      [["failure", "queued"], "pending"],
      [["failure", "skipped"], "red"],
      [["success", "skipped", "neutral", "queued"], "green"],
      [["success", "timed_out", "cancelled"], "red"],
      [["success", "failure", "neutral", "queued"], "red"],
      [["success", "failure", "queued", "success", "in_progress"], "green"],
    ] as const)(`${policy} reads the required history %j as %s`, async (history, state) => {
      const { verdict } = await check([...history.map((result, index) => run(index + 1, result)),
        { ...run(90, "success"), name: "build" }]);
      expect(verdict).toMatchObject(state === "green" ? { state } : { state, checks: ["audit"] });
    });
    test.each([
      [["success", "pending"], "green"],
      [["success", "failure", "pending"], "red"],
      [["success", "error", "pending"], "red"],
      [["failure", "success", "pending"], "green"],
      [["failure", "pending"], "pending"],
      [["pending"], "pending"],
    ] as const)(`${policy} reads the required status history %j as %s`, async (history, state) => {
      // The endpoint answers newest first, here within one second.
      const statuses = history.map((result, index) => ({ id: index + 1, context: "build", state: result, created_at: "2026-01-01T00:00:00Z" })).reverse();
      const h = reader({ runs: [], required: ["build"], statuses });
      expect(await h.subject.read(CANONICAL_REMOTE, "main", SHA, "mirror", undefined, true, policy))
        .toMatchObject(state === "green" ? { state } : { state, checks: ["build"] });
    });
    test(`${policy} cannot borrow a success from a different commit`, async () => {
      const { verdict } = await check([run(1, "queued"), { ...run(2, "success"), head_sha: TREE }]);
      expect(verdict).toMatchObject({ state: "pending", checks: ["audit"] });
    });
  }
  test("a queued rerun supersedes an older failure before it has a start time", async () => {
    const h = reader({ required: ["build", "privacy"], runs: [
      { id: 12, name: "build", status: "queued", conclusion: null, started_at: null, app: { id: 15368 } },
      { id: 11, name: "build", status: "completed", conclusion: "failure", started_at: "2026-01-01", app: { id: 15368 } },
      { id: 13, name: "privacy", status: "in_progress", conclusion: null, started_at: null, app: { id: 15368 } },
    ] });
    expect(await h.subject.read("github.com/example/project", "main", SHA, "/checkout", undefined, true, "exact-deploy"))
      .toMatchObject({ state: "pending", checks: ["build", "privacy"] });
  });
  test("green check runs need no commit statuses, and a settled verdict is cached", async () => {
    const h = reader({ runs: [{ name: "privacy", status: "completed", conclusion: "success", started_at: "2026-01-01" }], required: ["privacy"] });
    expect((await h.subject.read("https://github.com/example/project.git", "main", SHA, "/checkout")).state).toBe("green");
    const count = h.reads();
    await h.subject.read("https://github.com/example/project.git", "main", SHA, "/checkout");
    expect(h.reads()).toBe(count);
  });

  test.each(["cancelled", "skipped", "neutral", "failure"])("a PR head with green required checks and an optional %s run", async conclusion => {
    const h = reader({ requiredChecks: [{ context: "runtime-gate", app_id: 15368 }], runs: [
      { name: "runtime-gate", status: "completed", conclusion: "success", app: { id: 15368 } },
      { name: "runtime-gate", status: "completed", conclusion: "cancelled", app: { id: 999 } },
      { name: "newcomer", status: "completed", conclusion, app: { id: 15368 } },
    ] });
    expect(await h.subject.read("github.com/example/project", "main", SHA, "/checkout")).toMatchObject(
      conclusion === "failure" ? { state: "red", detail: "newcomer" } : { state: "green" },
    );
    expect(h.calls.some(url => url.includes(`/commits/${HEAD}/check-runs?`))).toBe(true);
    expect(h.calls.some(url => url.includes(`/commits/${SHA}/check-runs`))).toBe(false);
  });

  test.each([null, -1, 15368])("a cancelled required check waits for a result (app binding: %s)", async appId => {
    const h = reader({
      ...(appId === null ? { required: ["newcomer"] } : { requiredChecks: [{ context: "newcomer", app_id: appId }] }),
      runs: [
        { name: "build", status: "completed", conclusion: "success", app: { id: 15368 } },
        { name: "newcomer", status: "completed", conclusion: "cancelled", app: { id: 15368 } },
      ],
    });
    expect(await h.subject.read(CANONICAL_REMOTE, "main", SHA, "mirror")).toMatchObject({ state: "pending", detail: "newcomer" });
  });

  test.each([false, true])("the next deploy read sees a successful rerun after red (previous green: %s)", async previousGreen => {
    const runs = [{ name: "build", status: "completed", conclusion: previousGreen ? "success" : "failure", started_at: "2026-01-01T00:00:00Z", app: { id: 15368 } }];
    const h = reader({ requiredChecks: [{ context: "build", app_id: 15368 }], runs });
    if (previousGreen) {
      expect((await h.subject.read("github.com/example/project", "main", SHA, "/checkout")).state).toBe("green");
      runs[0]!.conclusion = "failure";
    }
    expect(await h.subject.read("github.com/example/project", "main", SHA, "/checkout", undefined, previousGreen)).toMatchObject({ state: "red", detail: "build" });
    const count = h.reads();
    expect((await h.subject.read("github.com/example/project", "main", SHA, "/checkout")).state).toBe("red");
    expect(h.reads()).toBeGreaterThan(count);
    runs.push({ ...runs[0]!, conclusion: "success", started_at: "2026-01-01T00:01:00Z" });
    const beforeRerun = h.reads();
    expect((await h.subject.read("github.com/example/project", "main", SHA, "/checkout")).state).toBe("green");
    expect(h.reads()).toBeGreaterThan(beforeRerun);
  });

  test("fresh authorization rereads check runs and required contexts after a cached green", async () => {
    const options: { runs: { name: string; status: string; conclusion: string | null }[]; required: string[] } = { runs: [{ name: "privacy", status: "completed", conclusion: "success" }], required: ["privacy"] };
    const h = reader(options);
    expect((await h.subject.read("github.com/example/project", "main", SHA, "/checkout")).state).toBe("green");
    const count = h.reads();
    options.runs[0]!.status = "in_progress";
    options.runs[0]!.conclusion = null;
    expect((await h.subject.read("github.com/example/project", "main", SHA, "/checkout", undefined, true)).state).toBe("pending");
    expect(h.reads()).toBeGreaterThan(count);
    expect(h.calls.slice(count).some((url) => url.includes("/branches/main"))).toBe(true);
    options.runs[0]!.status = "completed";
    options.runs[0]!.conclusion = "failure";
    expect((await h.subject.read("github.com/example/project", "main", SHA, "/checkout", undefined, true)).state).toBe("red");
    options.runs[0]!.conclusion = "success";
    options.required.push("new-required-check");
    expect((await h.subject.read("github.com/example/project", "main", SHA, "/checkout", undefined, true)).state).toBe("pending");
  });

  test("a red optional status blocks an unattended update", async () => {
    const h = reader({ statuses: [{ context: "optional", state: "error", created_at: "2026-01-01" }] });
    expect(await h.subject.read("github.com/example/project", "main", SHA, "/checkout")).toMatchObject({ state: "red", detail: "optional" });
  });

  test.each([
    ["failure", "success", "red"],
    ["pending", "success", "green"],
    ["success", "failure", "green"],
  ] as const)("the latest %s status wins over an older %s with the same timestamp", async (latest, older, expected) => {
    const h = reader({ runs: [], required: ["build"], statuses: [
      { id: 20, context: "build", state: latest, created_at: "2026-01-01T00:00:00Z" },
      { id: 10, context: "build", state: older, created_at: "2026-01-01T00:00:00Z" },
    ] });
    expect(await h.subject.read("github.com/example/project", "main", SHA, "/checkout", undefined, true)).toMatchObject({ state: expected });
  });

  test("a newer successful status cannot erase a failed same-name required check run", async () => {
    const h = reader({ required: ["build"], runs: [
      { name: "build", status: "completed", conclusion: "failure", started_at: "2026-01-01T00:00:00Z" },
    ], statuses: [{ context: "build", state: "success", created_at: "2026-01-01T01:00:00Z" }] });
    expect(await h.subject.read("github.com/example/project", "main", SHA, "/checkout")).toMatchObject({ state: "red", detail: "build" });
  });

  test("an app-bound required check waits for the configured app", async () => {
    const options = { requiredChecks: [{ context: "build", app_id: 15368 }], runs: [
      { name: "build", status: "completed", conclusion: "success", started_at: "2026-01-01T00:00:00Z", app: { id: 999 } },
    ] };
    const h = reader(options);
    expect(await h.subject.read("github.com/example/project", "main", SHA, "/checkout")).toMatchObject({ state: "pending", detail: "build" });
    options.runs.push({ name: "build", status: "completed", conclusion: "success", started_at: "2026-01-01T00:01:00Z", app: { id: 15368 } });
    expect((await h.subject.read("github.com/example/project", "main", SHA, "/checkout", undefined, true)).state).toBe("green");
  });

  test("a genuine same-app rerun supersedes failure; a newer status from another source does not", async () => {
    const runs = [
      { name: "build", status: "completed", conclusion: "failure", started_at: "2026-01-01T00:00:00Z", app: { id: 15368 } },
      { name: "build", status: "completed", conclusion: "success", started_at: "2026-01-01T00:01:00Z", app: { id: 15368 } },
    ];
    const h = reader({ requiredChecks: [{ context: "build", app_id: 15368 }], runs });
    expect((await h.subject.read("github.com/example/project", "main", SHA, "/checkout")).state).toBe("green");
    const withRedStatus = reader({ requiredChecks: [{ context: "build", app_id: 15368 }], runs,
      statuses: [{ context: "build", state: "failure", created_at: "2026-01-01T00:02:00Z" }] });
    expect((await withRedStatus.subject.read("github.com/example/project", "main", SHA, "/checkout")).state).toBe("red");
  });

  test("pending checks time out after the first read", async () => {
    const h = reader({ runs: [{ name: "test", status: "in_progress", conclusion: null }] });
    expect((await h.subject.read("github.com/example/project", "main", SHA, "/checkout")).state).toBe("pending");
    h.advance(90 * 60_000);
    expect((await h.subject.read("github.com/example/project", "main", SHA, "/checkout")).state).toBe("checks-timeout");
  });

  test("a missing PR or different tree cannot authorize the target", async () => {
    expect((await reader({ pull: false }).subject.read("github.com/example/project", "main", SHA, "/checkout")).state).toBe("no-pull-request");
    expect((await reader({ mergeSha: "d".repeat(40) }).subject.read("github.com/example/project", "main", SHA, "/checkout")).state).toBe("no-pull-request");
    expect((await reader({ tree: "d".repeat(40) }).subject.read("github.com/example/project", "main", SHA, "/checkout")).state).toBe("untested-tree");
  });


  test("a mismatched PR tree can use successful checks on the exact target only with a required runtime gate", async () => {
    const runs = [
      { name: "runtime-gate", status: "completed", conclusion: "success", started_at: "2026-01-01", app: { id: 15368 }, check_suite: { id: 77 } },
      { name: "typecheck", status: "completed", conclusion: "success", started_at: "2026-01-01", app: { id: 15368 } },
    ];
    const calls: string[] = [];
    const workflow = { id: 1, created_at: "2026-01-01T00:00:00Z", path: ".github/workflows/bun-runtime.yml", head_sha: SHA, event: "push", status: "completed", conclusion: "success", check_suite_id: 77 };
    const workflows = [workflow];
    const fetcher = async (input: string | URL | Request) => {
      const url = String(input); calls.push(url);
      const body = url.includes("/pulls") ? [{ merged_at: "2026-01-01", merge_commit_sha: SHA, base: { ref: "main" }, head: { sha: HEAD } }]
        : url.includes("/check-runs") ? { check_runs: runs }
        : url.includes("/actions/runs") ? { workflow_runs: workflows }
        : url.includes("/statuses") ? []
        : url.includes("/rules/branches/") ? []
        : url.includes("/branches/") ? { protected: true, protection: { required_status_checks: { checks: [ { context: "runtime-gate", app_id: 15368 }, { context: "typecheck", app_id: 15368 } ] } } }
        : { commit: { tree: { sha: "d".repeat(40) } } };
      return Response.json(body);
    };
    const subject = new GreenReader({ fetch: fetcher as typeof fetch, treeOf: async () => TREE, now: () => 1000 });
    const read = () => subject.read(CANONICAL_REMOTE, "main", SHA, "mirror", undefined, true);
    expect((await read()).state).toBe("green");
    expect(calls.some(url => url.includes(`/commits/${SHA}/check-runs`))).toBe(true);
    expect(calls.some(url => url.includes(`/commits/${HEAD}/check-runs`))).toBe(false);
    for (const conclusion of ["skipped", "neutral", "failure"]) {
      runs[0]!.conclusion = conclusion;
      expect((await read()).state).not.toBe("green");
    }
    runs[0]!.conclusion = "success";
    runs[0]!.app.id = 999;
    expect((await read()).state).not.toBe("green");
    runs[0]!.app.id = 15368;
    for (const [key, value] of [["path", ".github/workflows/other.yml"], ["head_sha", HEAD], ["event", "pull_request"], ["check_suite_id", 78]] as const) {
      const original = workflow[key];
      Object.assign(workflow, { [key]: value });
      expect((await read()).state).not.toBe("green");
      Object.assign(workflow, { [key]: original });
    }
    workflows.push({ ...workflow, id: 2, created_at: "2026-01-02T00:00:00Z", status: "in_progress", conclusion: "" });
    expect((await read()).state).toBe("green");
    Object.assign(workflows[1]!, { status: "completed", conclusion: "cancelled" });
    expect((await read()).state).toBe("green");
    workflows[1]!.conclusion = "failure";
    expect((await read()).state).toBe("red");
    workflows.shift();
    // A rerun reuses the workflow run and suite. The gate it already passed
    // stands until the gate itself fails; without a pass the target waits.
    for (const [status, conclusion] of [["in_progress", ""], ["completed", "cancelled"]] as const) {
      Object.assign(workflows[0]!, { status, conclusion });
      expect((await read()).state).toBe("green");
      runs[0]!.conclusion = "cancelled";
      expect((await read()).state).toBe("pending");
      runs[0]!.conclusion = "success";
    }
  });

  test("neutral checks are green; absent checks are not; a missing required context waits", async () => {
    expect((await reader({ runs: [{ name: "suite", status: "completed", conclusion: "neutral" }] }).subject.read("github.com/example/project", "main", SHA, "/checkout")).state).toBe("green");
    expect((await reader({ runs: [], statuses: [] }).subject.read("github.com/example/project", "main", SHA, "/checkout")).state).toBe("no-checks");
    const h = reader({ required: ["privacy"] });
    expect((await h.subject.read("github.com/example/project", "main", SHA, "/checkout")).state).toBe("pending");
    h.advance(90 * 60_000);
    expect((await h.subject.read("github.com/example/project", "main", SHA, "/checkout")).state).toBe("checks-timeout");
  });

  test("an unreadable API and a non-GitHub remote remain unavailable", async () => {
    expect((await reader({ response: 404 }).subject.read("github.com/example/project", "main", SHA, "/checkout")).state).toBe("unknown");
    expect((await reader({ invalidBranch: true }).subject.read("github.com/example/project", "main", SHA, "/checkout")).state).toBe("unknown");
    expect((await reader().subject.read("/var/git/project", "main", SHA, "/checkout")).state).toBe("unavailable");
  });

  test("check-run pagination includes a red run beyond the first hundred", async () => {
    const first = Array.from({ length: 100 }, (_, index) => ({ name: `check-${index}`, status: "completed", conclusion: "success", started_at: "2026-01-01" }));
    const fetcher = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/pulls")) return Response.json([{ merged_at: "2026-01-01", merge_commit_sha: SHA, base: { ref: "main" }, head: { sha: HEAD } }]);
      if (url.includes("/check-runs")) return new Response(JSON.stringify({ check_runs: url.includes("page=2") ? [{ name: "late", status: "completed", conclusion: "failure" }] : first }),
        { headers: url.includes("page=2") ? {} : { link: `<https://api.github.com/repos/example/project/commits/${HEAD}/check-runs?per_page=100&page=2>; rel="next"` } });
      if (url.includes("/statuses")) return Response.json([]);
      if (url.includes("/rules/branches/")) return Response.json([]);
      if (url.includes("/branches/")) return Response.json({ protected: true, protection: { required_status_checks: { contexts: [] } } });
      return Response.json({ commit: { tree: { sha: TREE } } });
    };
    const subject = new GreenReader({ fetch: fetcher as typeof fetch, treeOf: async () => TREE, now: () => 1_000 });
    expect(await subject.read("github.com/example/project", "main", SHA, "/checkout")).toMatchObject({ state: "red", detail: "late" });
  });

  test("rate-limit reset time is retained for the next attempt", async () => {
    const reset = 1_800_000_000;
    const subject = new GreenReader({ fetch: (async () => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } })) as unknown as typeof fetch,
      treeOf: async () => TREE, now: () => 1_000 });
    expect(await subject.read("github.com/example/project", "main", SHA, "/checkout")).toMatchObject({ state: "unknown", nextAt: new Date(reset * 1_000).toISOString() });
  });
});

describe("a manual update gates on the required checks alone", () => {
  const OPTIONAL_RED = [
    { id: 1, name: "Windows (native)", status: "completed", conclusion: "failure", app: { id: 15368 } },
    { id: 2, name: "Minimum macOS SQLite", status: "completed", conclusion: "failure", app: { id: 15368 } },
  ];
  const read = (h: ReturnType<typeof reader>, policy?: "manual-update" | "exact-deploy") =>
    h.subject.read("github.com/example/project", "main", SHA, "/checkout", undefined, true, policy);

  test.each([
    ["an unprotected branch", { unprotected: true }],
    ["a protected branch that requires no check", {}],
  ] as const)("%s admits an update whose failed checks are all optional and names them", async (_name, branch) => {
    const h = reader({ ...branch, runs: [...OPTIONAL_RED, { id: 3, name: "typecheck", status: "completed", conclusion: "success", app: { id: 15368 } }] });
    expect(await read(h, "manual-update")).toEqual({ state: "green", done: 0, total: 0, optionalCheckFailures: ["Minimum macOS SQLite", "Windows (native)"] });
  });

  test("an unprotected branch does not wait for an optional check that is still running", async () => {
    const h = reader({ unprotected: true, runs: [...OPTIONAL_RED, { id: 3, name: "build", status: "in_progress", conclusion: null, app: { id: 15368 } }] });
    expect(await read(h, "manual-update")).toMatchObject({ state: "green", optionalCheckFailures: ["Minimum macOS SQLite", "Windows (native)"] });
  });

  test("an unprotected branch with nothing red admits without a warning", async () => {
    const h = reader({ unprotected: true, runs: [{ id: 1, name: "test", status: "completed", conclusion: "success", app: { id: 15368 } }] });
    const verdict = await read(h, "manual-update");
    expect(verdict.state).toBe("green");
    expect(verdict.optionalCheckFailures).toBeUndefined();
  });

  test("an unprotected branch that reports no check at all stays refused", async () => {
    expect(await read(reader({ unprotected: true, runs: [] }), "manual-update")).toMatchObject({ state: "no-checks" });
  });

  test("the empty required set keeps every check in scope for the automatic policy and for an exact deploy", async () => {
    for (const policy of [undefined, "exact-deploy"] as const) {
      expect(await read(reader({ unprotected: true, runs: OPTIONAL_RED }), policy))
        .toMatchObject({ state: "red", checks: ["Minimum macOS SQLite", "Windows (native)"] });
    }
  });

  test("a red required check still refuses, and the optional failures beside it are not listed", async () => {
    const h = reader({ requiredChecks: [{ context: "typecheck", app_id: 15368 }], runs: [...OPTIONAL_RED,
      { id: 3, name: "typecheck", status: "completed", conclusion: "failure", app: { id: 15368 } }] });
    const verdict = await read(h, "manual-update");
    expect(verdict).toMatchObject({ state: "red", detail: "typecheck", checks: ["typecheck"] });
    expect(verdict.optionalCheckFailures).toBeUndefined();
  });

  test.each([["forbidden", { branchStatus: 403 }], ["malformed", { invalidBranch: true }]] as const)("an unreadable branch protection (%s) refuses even when only optional checks failed", async (_name, branch) => {
    const verdict = await read(reader({ ...branch, runs: OPTIONAL_RED }), "manual-update");
    expect(verdict.state).toBe("unknown");
    expect(verdict.optionalCheckFailures).toBeUndefined();
  });

  test.each([
    ["a string", "unreadable"],
    ["null", null],
    ["a number", 7],
    ["a list", []],
  ] as const)("a status-check object that is %s is unreadable, never an empty required set", async (_name, statusChecks) => {
    const h = reader({ statusChecks, runs: [...OPTIONAL_RED, { id: 3, name: "typecheck", status: "completed", conclusion: "failure", app: { id: 15368 } }] });
    const verdict = await read(h, "manual-update");
    expect(verdict.state).toBe("unknown");
    expect(verdict.detail).toMatch(/required status checks/);
    expect(verdict.optionalCheckFailures).toBeUndefined();
  });

  test("a protected branch that confirms no status-check object requires nothing and admits optional failures", async () => {
    const h = reader({ statusChecks: undefined, runs: OPTIONAL_RED });
    expect(await read(h, "manual-update")).toMatchObject({ state: "green", optionalCheckFailures: ["Minimum macOS SQLite", "Windows (native)"] });
  });

  test.each([["a string", "unreadable"], ["a list", []]] as const)("a protection value that is %s is unreadable even on an unprotected branch", async (_name, protection) => {
    const subject = new GreenReader({ treeOf: async () => TREE, now: () => 1_000, fetch: (async (input: string | URL | Request) => {
      const url = String(input);
      return Response.json(url.includes("/pulls") ? [{ merged_at: "2026-01-01", merge_commit_sha: SHA, base: { ref: "main" }, head: { sha: HEAD } }]
        : url.includes("/check-runs") ? { check_runs: OPTIONAL_RED } : url.includes("/statuses") ? []
        : url.includes("/rules/branches/") ? [] : url.includes("/branches/") ? { protected: false, protection }
        : { commit: { tree: { sha: TREE } } });
    }) as typeof fetch });
    expect((await subject.read("github.com/example/project", "main", SHA, "/checkout", undefined, true, "manual-update")).state).toBe("unknown");
  });

  describe("a requirement that only an active branch rule carries", () => {
    const typecheckRule = (integration_id?: number | null) => [
      { type: "deletion", ruleset_source_type: "Repository", ruleset_id: 1 },
      { type: "required_status_checks", ruleset_source_type: "Repository", ruleset_id: 2,
        parameters: { strict_required_status_checks_policy: false, required_status_checks: [{ context: "typecheck", ...(integration_id === undefined ? {} : { integration_id }) }] } },
    ];
    const typecheck = (conclusion: string, app = 15368) => ({ id: 3, name: "typecheck", status: "completed", conclusion, app: { id: app } });

    test("a red ruleset-required check refuses, with classic protection requiring nothing", async () => {
      const h = reader({ rules: typecheckRule(15368), runs: [...OPTIONAL_RED, typecheck("failure")] });
      const verdict = await read(h, "manual-update");
      expect(verdict).toMatchObject({ state: "red", detail: "typecheck", checks: ["typecheck"] });
      expect(verdict.optionalCheckFailures).toBeUndefined();
      expect(h.calls.some(url => url.includes("/rules/branches/main"))).toBe(true);
    });

    test("a green ruleset-required check admits and the optional failures stay the warning", async () => {
      const h = reader({ rules: typecheckRule(15368), runs: [...OPTIONAL_RED, typecheck("success")] });
      expect(await read(h, "manual-update")).toEqual({ state: "green", done: 1, total: 1, optionalCheckFailures: ["Minimum macOS SQLite", "Windows (native)"] });
    });

    test("the rule's integration stays bound: the same name from another app does not satisfy it", async () => {
      const h = reader({ rules: typecheckRule(15368), runs: [typecheck("success", 999)] });
      expect(await read(h, "manual-update")).toMatchObject({ state: "pending", detail: "typecheck", checks: ["typecheck"] });
    });

    test("a rule without an integration accepts the check from any source", async () => {
      for (const rule of [typecheckRule(), typecheckRule(null)]) {
        expect(await read(reader({ rules: rule, runs: [typecheck("success", 999)] }), "manual-update")).toMatchObject({ state: "green", done: 1, total: 1 });
      }
    });

    test("a required check missing from the revision waits", async () => {
      expect(await read(reader({ rules: typecheckRule(15368), runs: OPTIONAL_RED }), "manual-update"))
        .toMatchObject({ state: "pending", detail: "typecheck", checks: ["typecheck"] });
    });

    test("a rule that restates a classic requirement counts it once", async () => {
      const h = reader({ requiredChecks: [{ context: "typecheck", app_id: 15368 }], rules: typecheckRule(15368), runs: [typecheck("success")] });
      expect(await read(h, "manual-update")).toMatchObject({ state: "green", done: 1, total: 1 });
    });

    test("an exact deploy follows the rule's required checks too", async () => {
      expect(await read(reader({ rules: typecheckRule(15368), runs: [...OPTIONAL_RED, typecheck("success")] }), "exact-deploy"))
        .toMatchObject({ state: "green", done: 1, total: 1 });
      expect(await read(reader({ rules: typecheckRule(15368), runs: [typecheck("failure")] }), "exact-deploy"))
        .toMatchObject({ state: "red", detail: "typecheck" });
    });

    test("rules that require no status check leave the empty required set in force", async () => {
      const h = reader({ rules: [{ type: "deletion" }, { type: "non_fast_forward" }], runs: OPTIONAL_RED });
      expect(await read(h, "manual-update")).toMatchObject({ state: "green", optionalCheckFailures: ["Minimum macOS SQLite", "Windows (native)"] });
    });

    test.each([
      ["forbidden", { rulesStatus: 403 }],
      ["not a list", { rules: { message: "unexpected" } }],
      ["a rule without a type", { rules: [{ parameters: {} }] }],
      ["a rule that is not an object", { rules: ["required_status_checks"] }],
      ["required checks that are not a list", { rules: [{ type: "required_status_checks", parameters: { required_status_checks: "typecheck" } }] }],
      ["required checks without parameters", { rules: [{ type: "required_status_checks" }] }],
      ["a required check without a context", { rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ integration_id: 15368 }] } }] }],
      ["a required check with an unreadable integration", { rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "typecheck", integration_id: "15368" }] } }] }],
    ] as const)("an unreadable rule read (%s) refuses even when only optional checks failed", async (_name, branch) => {
      const verdict = await read(reader({ ...branch, runs: OPTIONAL_RED }), "manual-update");
      expect(verdict.state).toBe("unknown");
      expect(verdict.optionalCheckFailures).toBeUndefined();
    });
  });
});
