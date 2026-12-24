import { expect, test } from "bun:test";
import { binding, clean, passingArtifact, passingReport, publishedBoardRegression } from "./fixtures/candidateArtifactEvidence";
import {
  CANDIDATE_ARTIFACT_CHECK, CANDIDATE_ARTIFACT_LIMIT, CANDIDATE_ARTIFACT_WORKFLOW, candidateArtifactExternalId, candidateArtifactGitHub,
  candidateArtifactVerdict, expectedCandidateArtifactRepository, parseCandidateArtifactEvidence, readCandidateArtifactEvidence,
  type CandidateArtifactEvidence,
} from "./candidateArtifactEvidence";

test("only a complete measurement for the exact image label, source tree, and scenario can pass", () => {
  const check = (evidence: CandidateArtifactEvidence) => candidateArtifactVerdict(parseCandidateArtifactEvidence(JSON.stringify(evidence)), binding);
  const evidence = passingArtifact();
  expect(check(evidence).state).toBe("pass");
  expect(() => parseCandidateArtifactEvidence(" ".repeat(CANDIDATE_ARTIFACT_LIMIT + 1))).toThrow("size");
  expect(check({ ...evidence, artifact: { ...evidence.artifact, tree: "c".repeat(40) } })).toMatchObject({ state: "refused", detail: expect.stringContaining("the candidate is") });
  expect(check({ ...evidence, artifact: { ...evidence.artifact, image: { ...evidence.artifact.image, revisionLabel: "c".repeat(40) } } })).toMatchObject({ state: "refused", detail: expect.stringContaining("image revision") });
  const report = evidence.final!.report;
  report.measurements!.dataset.rows = 0;
  expect(check(evidence)).toMatchObject({ state: "refused", detail: expect.stringContaining("registry rows") });
  report.measurements!.dataset.rows = 53_299;
  report.measurements!.dataset.scale = 0.1;
  expect(check(evidence)).toMatchObject({ state: "refused", detail: expect.stringContaining("only the full dataset") });
  report.measurements!.dataset.scale = 1;
  expect(check({ ...evidence, scenario: { ...evidence.scenario, version: 2 } })).toMatchObject({ state: "refused", detail: expect.stringContaining("disagrees with its scenario") });
});

test("the consumer recomputes load and requires complete clean paired evidence for flags", () => {
  const evidence = passingArtifact();
  const metric = "Viewer event-loop delay max";
  evidence.final!.report.measurements!.eventLoop.maxMs = 420;
  evidence.attempts[0]!.timings![metric] = 420;
  evidence.base = { revision: "d".repeat(40), runId: 2, scenarioVersion: 1, timings: { [metric]: 180 } };
  expect(candidateArtifactVerdict(evidence, binding)).toMatchObject({ state: "refused", detail: expect.stringContaining("lack three clean paired measurements") });
  evidence.confirmation = { base: { timings: { [metric]: 200 }, load: clean }, candidate: { timings: { [metric]: 410 }, load: clean } };
  const pair = [
    { ...evidence.attempts[0]!, phase: "confirmation-base" as const, timings: { [metric]: 200 } },
    { ...evidence.attempts[0]!, phase: "confirmation-candidate" as const, timings: { [metric]: 410 } },
  ];
  evidence.attempts.push(...pair);
  expect(candidateArtifactVerdict(evidence, binding)).toMatchObject({ state: "refused", detail: expect.stringContaining("lack three") });
  evidence.attempts.push(...structuredClone(pair), ...structuredClone(pair));
  evidence.attempts[4]!.load = { ...clean, stealPercent: 20 };
  expect(candidateArtifactVerdict(evidence, binding)).toMatchObject({ state: "refused", detail: expect.stringContaining("lack three") });
  evidence.attempts[4]!.load = { ...clean, stealPercent: null };
  expect(candidateArtifactVerdict(evidence, binding)).toMatchObject({ state: "refused", detail: expect.stringContaining("lack three") });
  evidence.attempts[4]!.load = clean;
  evidence.attempts[3]!.timings = { "another metric": 100 };
  expect(candidateArtifactVerdict(evidence, binding)).toMatchObject({ state: "refused", detail: expect.stringContaining("lack three") });
  evidence.attempts[3]!.timings = { [metric]: 200 };
  expect(candidateArtifactVerdict(evidence, binding)).toMatchObject({ state: "refused", detail: expect.stringContaining("artifact timing regression") });
  const noisy = { ...clean, stealPercent: 20 };
  evidence.final = { report: passingReport(noisy), load: noisy };
  expect(candidateArtifactVerdict(evidence, binding)).toMatchObject({ state: "refused", detail: expect.stringContaining("CPU steal") });
  const missing = { ...clean, stealPercent: null };
  evidence.final = { report: passingReport(missing), load: missing };
  expect(candidateArtifactVerdict(evidence, binding)).toMatchObject({
    state: "refused", detail: expect.stringContaining("missing load sensors (stealPercent)"),
  });
});

function api(evidence: CandidateArtifactEvidence, workflow: object, checkConclusion = "success") {
  return (async (url: string) => {
    expect(new URL(url).host).toBe("api.github.com");
    if (url.includes("/check-runs?")) return Response.json({ check_runs: [{
      id: 4, name: CANDIDATE_ARTIFACT_CHECK, status: "completed", conclusion: checkConclusion,
      app: { id: 15368 }, head_sha: binding.revision, output: { text: JSON.stringify(evidence) },
      external_id: candidateArtifactExternalId(evidence.producer),
    }] });
    if (url.includes("/actions/workflows/")) return Response.json({ workflow_runs: [workflow] });
    expect(url).toContain("/actions/runs/31/attempts/2");
    return Response.json({ ...workflow });
  }) as typeof fetch;
}

const successfulRun = { id: 31, run_attempt: 2, head_branch: "main", head_sha: binding.revision,
  path: CANDIDATE_ARTIFACT_WORKFLOW, event: "push", status: "completed", conclusion: "success" };

const failedRun = { ...successfulRun, conclusion: "failure" };

test("a fully populated partial final load refuses on fetch and replay", async () => {
  const evidence = passingArtifact();
  const partial = { ...clean, partial: true };
  evidence.final = { report: passingReport(partial), load: partial };
  evidence.attempts[0]!.load = partial;
  expect(candidateArtifactVerdict(evidence, binding)).toMatchObject({ state: "refused", detail: expect.stringContaining("final load summary") });
  expect(await readCandidateArtifactEvidence("example/repo", binding, api(evidence, successfulRun)))
    .toMatchObject({ state: "refused", detail: expect.stringContaining("malformed candidate artifact evidence at attempts") });
});

test.each(["base", "candidate"] as const)("a partial %s load cannot support a confirmed pass", async member => {
  const evidence = publishedBoardRegression(33_772, 19_103, 3);
  evidence.verdict = "pass";
  evidence.detail = "passed";
  evidence.comparison.regressions = [];
  expect(await readCandidateArtifactEvidence("example/repo", binding, api(evidence, successfulRun))).toMatchObject({ state: "pass" });

  const partial = { ...clean, partial: true };
  const attempt = evidence.attempts.find(({ phase }) => phase === `confirmation-${member}`)!;
  attempt.load = partial;
  expect(candidateArtifactVerdict(evidence, binding)).toMatchObject({ state: "refused", detail: expect.stringContaining("lack three clean paired measurements") });
  evidence.confirmation![member].load = partial;
  expect(candidateArtifactVerdict(evidence, binding)).toMatchObject({ state: "refused", detail: expect.stringContaining("confirmation load or timings") });
  expect(await readCandidateArtifactEvidence("example/repo", binding, api(evidence, successfulRun)))
    .toMatchObject({ state: "refused", detail: expect.stringContaining("malformed candidate artifact evidence at attempts") });
});

test("a published timing-only refusal with a 9% overrun passes with a note on fetch and replay", async () => {
  const evidence = publishedBoardRegression();
  const fetched = await readCandidateArtifactEvidence("example/repo", binding, api(evidence, failedRun, "failure"));
  expect(fetched).toMatchObject({ state: "pass", evidence, notes: expect.arrayContaining(evidence.comparison.regressions) });
  if (fetched.state === "pass") {
    const saved = parseCandidateArtifactEvidence(JSON.stringify(fetched.evidence));
    expect(candidateArtifactVerdict(saved, binding)).toEqual(fetched);
  }
});

test("a published perceptible doubling requires three clean pairs and refuses when reproduced", async () => {
  for (const [pairs, cause] of [[1, "lack three clean paired measurements"], [3, "artifact timing regression"]] as const) {
    const evidence = publishedBoardRegression(33_772, 34_890, pairs);
    expect(await readCandidateArtifactEvidence("example/repo", binding, api(evidence, failedRun, "failure")))
      .toMatchObject({ state: "refused", detail: expect.stringContaining(cause) });
  }
});

test("reconsidering a published timing refusal requires its producer and supporting readings", async () => {
  const evidence = publishedBoardRegression();
  const read = (workflow = failedRun, conclusion = "failure") =>
    readCandidateArtifactEvidence("example/repo", binding, api(evidence, workflow, conclusion));
  expect(await read({ ...failedRun, run_attempt: 1 })).toMatchObject({ state: "refused", detail: expect.stringContaining("unexpected producer") });
  expect(await read({ ...failedRun, conclusion: "cancelled" })).toMatchObject({ state: "refused" });
  expect(await read(failedRun, "success")).toMatchObject({ state: "refused" });
  const timingDetail = evidence.detail;
  evidence.detail = "a separate scenario check failed";
  expect(await read()).toMatchObject({ state: "refused", detail: expect.stringContaining(evidence.detail) });
  evidence.detail = timingDetail;
  evidence.comparison.regressions[0]!.base = 16_000;
  expect(await read()).toMatchObject({ state: "refused" });
  evidence.comparison.regressions[0]!.base = 16_886;
  evidence.attempts[2]!.breaches = [{ kind: "state", text: "a scope request failed" }];
  expect(await read()).toMatchObject({ state: "refused", detail: expect.stringContaining("a scope request failed") });
});

test("a renamed repository yields the same artifact evidence verdict", async () => {
  const reply = api(passingArtifact(), successfulRun);
  const fetcher = (async (url: string, options: RequestInit) => {
    const { pathname, search } = new URL(url);
    if (pathname.startsWith("/repos/example/old-repo/")) {
      if (options.redirect === "error") throw new TypeError("redirect disallowed by fetch");
      return new Response(null, { status: 301, headers: {
        location: pathname.replace("/repos/example/old-repo/", "/repositories/123/") + search,
      } });
    }
    expect(pathname).toMatch(/^\/(repos\/example\/new-repo|repositories\/123)\//);
    return reply(url, options);
  }) as typeof fetch;
  const current = await readCandidateArtifactEvidence("example/new-repo", binding, fetcher);
  expect(current.state).toBe("pass");
  expect(await readCandidateArtifactEvidence("example/old-repo", binding, fetcher)).toEqual(current);
});

test.each([
  [301, "https://example.invalid/repositories/123"],
  [301, "http://api.github.com/repositories/123"],
  [301, "https://api.github.com:444/repositories/123"],
  [301, "https://example:@api.github.com/repositories/123"],
  [301, ""],
  [301, "https://["],
  [302, "/repositories/123"],
  [303, "/repositories/123"],
] as const)("refuses artifact redirect %i to %s without another request", async (status, location) => {
  const calls: string[] = [];
  const fetcher = (async (url: string) => {
    calls.push(url);
    return new Response(null, { status, headers: location ? { location } : undefined });
  }) as typeof fetch;
  expect(await readCandidateArtifactEvidence("example/old-repo", binding, fetcher)).toEqual({
    state: "unavailable", detail: "artifact evidence unavailable (GitHub read failed); retry the deployment",
  });
  expect(calls).toHaveLength(1);
});

test.each([404, 301])("shares headers and one deadline across at most three redirects (fourth response: %i)", async finalStatus => {
  const statuses = [301, 307, 308, finalStatus];
  const requests: RequestInit[] = [];
  const fetcher = (async (_url: string, options: RequestInit) => {
    const status = statuses[requests.length] ?? 200;
    requests.push(options);
    return new Response("{}", { status, headers: { location: `/repositories/${requests.length}` } });
  }) as typeof fetch;
  await expect(candidateArtifactGitHub(fetcher, "example/old-repo", "/check-runs", "fixture"))
    .rejects.toThrow(finalStatus === 301 ? "GitHub artifact redirect refused" : "GitHub HTTP 404");
  expect(requests).toHaveLength(4);
  expect(requests[0]?.signal).toBeInstanceOf(AbortSignal);
  for (const request of requests) {
    expect(request.redirect).toBe("manual");
    expect(request.signal).toBe(requests[0]?.signal);
    expect(new Headers(request.headers).get("authorization")).toBe("Bearer fixture");
  }
});

test("publishing an artifact check still refuses redirects", async () => {
  const requests: RequestInit[] = [];
  const fetcher = (async (_url: string, options: RequestInit) => {
    requests.push(options);
    if (options.redirect === "error") throw new TypeError("redirect disallowed by fetch");
    return new Response(null, { status: 307, headers: { location: "/repositories/123/check-runs" } });
  }) as typeof fetch;
  await expect(candidateArtifactGitHub(fetcher, "example/old-repo", "/check-runs", "fixture", {}))
    .rejects.toThrow("redirect disallowed by fetch");
  expect(requests).toHaveLength(1);
  expect(requests[0]?.method).toBe("POST");
});

test("the check is correlated with the exact successful trusted workflow attempt", async () => {
  const evidence = passingArtifact();
  const run = successfulRun;
  const read = (input: object) => readCandidateArtifactEvidence("example/repo", binding, api(evidence, input));
  expect((await read(run)).state).toBe("pass");
  expect((await read({ ...run, status: "in_progress" })).state).toBe("pending");
  expect((await read({ ...run, conclusion: "failure" })).state).toBe("refused");
  for (const changes of [{ path: "another.yml" }, { event: "pull_request" }, { head_sha: "e".repeat(40) }, { run_attempt: 1 }, { head_branch: "topic" }]) {
    expect(await read({ ...run, ...changes })).toMatchObject({ state: "refused", detail: expect.stringContaining("unexpected producer") });
  }
});

test("pending evidence and GitHub rate limits retain distinct causes", async () => {
  const pending = (async (url: string) => url.includes("check-runs") ? Response.json({ check_runs: [] })
    : Response.json({ workflow_runs: [{ id: 6, head_sha: binding.revision, head_branch: "main", status: "queued", event: "push" }] })) as typeof fetch;
  expect(await readCandidateArtifactEvidence("example/repo", binding, pending)).toMatchObject({
    state: "pending", detail: expect.stringContaining("still being measured (run 6)"),
  });
  expect(await readCandidateArtifactEvidence("example/repo", binding, pending, { pendingLookup: false })).toMatchObject({
    state: "pending", detail: expect.stringContaining("dispatch the candidate-performance workflow"),
  });
  const limited = Object.assign(
    async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("", { status: 429, headers: { "x-ratelimit-reset": "1767225600" } }),
    { preconnect: () => {} },
  ) satisfies typeof fetch;
  expect(await readCandidateArtifactEvidence("example/repo", binding, limited)).toMatchObject({
    state: "unavailable", retryAfter: "2026-01-01T00:00:00.000Z",
  });
});

test("a dispatch is attributed to its measured SHA rather than the main head that launched it", async () => {
  const measured = "b".repeat(40);
  const mainHead = "a".repeat(40);
  const activeDispatch = { id: 64, head_sha: mainHead, head_branch: "main", display_title: `Candidate performance ${measured}`,
    status: "in_progress", event: "workflow_dispatch" };
  const fetcher = (async (url: string) => url.includes("check-runs?")
    ? Response.json({ check_runs: [] })
    : Response.json({ workflow_runs: [activeDispatch] })) as typeof fetch;
  expect(await readCandidateArtifactEvidence("example/repo", { revision: measured, tree: "c".repeat(40) }, fetcher))
    .toMatchObject({ state: "pending", detail: expect.stringContaining("run 64") });
  expect(await readCandidateArtifactEvidence("example/repo", { revision: mainHead, tree: "d".repeat(40) }, fetcher))
    .toMatchObject({ state: "pending", detail: expect.stringContaining("dispatch the candidate-performance workflow") });
});

test("a failed workflow without a published evidence check is terminal", async () => {
  const failed = { ...successfulRun, id: 32, status: "completed", conclusion: "failure" };
  const fetcher = (async (url: string) => url.includes("check-runs?")
    ? Response.json({ check_runs: [] })
    : Response.json({ workflow_runs: [failed] })) as typeof fetch;
  expect(await readCandidateArtifactEvidence("example/repo", binding, fetcher)).toMatchObject({
    state: "refused", detail: expect.stringContaining("run 32 failed before publishing evidence"),
  });
});

test("a live remeasurement supersedes an older refused artifact check", async () => {
  const evidence = passingArtifact();
  const active = { ...successfulRun, id: 32, status: "in_progress", conclusion: null };
  const fetcher = (async (url: string) => {
    if (url.includes("check-runs?")) return Response.json({ check_runs: [{
      id: 4, name: CANDIDATE_ARTIFACT_CHECK, status: "completed", conclusion: "failure",
      app: { id: 15368 }, head_sha: binding.revision, output: { text: JSON.stringify(evidence) },
      external_id: candidateArtifactExternalId(evidence.producer),
    }] });
    if (url.includes("/actions/workflows/")) return Response.json({ workflow_runs: [active] });
    return Response.json(successfulRun);
  }) as typeof fetch;
  expect(await readCandidateArtifactEvidence("example/repo", binding, fetcher)).toMatchObject({
    state: "pending", detail: expect.stringContaining("still being measured (run 32)"),
  });
});

test("a passing summary must be backed by a clean recorded attempt", () => {
  const paired = passingArtifact();
  const timings = paired.attempts[0]!.timings!;
  paired.base = { revision: "d".repeat(40), runId: 2, scenarioVersion: 1, timings };
  paired.confirmation = { base: { timings, load: clean }, candidate: { timings, load: clean } };
  paired.attempts.push(
    { ...paired.attempts[0]!, phase: "confirmation-base", startedAt: "2026-01-01T00:01:00.000Z" },
    { ...paired.attempts[0]!, phase: "confirmation-candidate", startedAt: "2026-01-01T00:02:00.000Z" },
  );
  paired.cpu.containerSeconds = [...paired.cpu.containerSeconds, clean.containerCpuSeconds, clean.containerCpuSeconds];
  expect(candidateArtifactVerdict(parseCandidateArtifactEvidence(JSON.stringify(paired)), binding).state).toBe("pass");

  const empty = passingArtifact();
  empty.attempts = [];
  expect(() => parseCandidateArtifactEvidence(JSON.stringify(empty))).toThrow("attempts");
  const spoiled = passingArtifact();
  spoiled.attempts[0]!.spoiled = true;
  expect(candidateArtifactVerdict(spoiled, binding)).toMatchObject({ state: "refused", detail: expect.stringContaining("clean attempt") });
  const contradictory = passingArtifact();
  contradictory.final!.load = { ...clean, stealPercent: 14 };
  expect(() => parseCandidateArtifactEvidence(JSON.stringify(contradictory))).toThrow("final.attempt");
});

test("older GitHub revisions and non-GitHub remotes retain the per-machine path", async () => {
  expect(await expectedCandidateArtifactRepository("https://github.com/example/repo.git", async () => true)).toBe("example/repo");
  expect(await expectedCandidateArtifactRepository("https://github.com/example/repo.git", async () => false)).toBeNull();
  expect(await expectedCandidateArtifactRepository("https://example.invalid/example/repo.git", async () => {
    throw new Error("a non-GitHub remote does not inspect a workflow");
  })).toBeNull();
});
