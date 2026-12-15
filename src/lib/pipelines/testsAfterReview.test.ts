import { expect, test, fs, path, rawPatchPipeline, savePipelines, tickPipelines } from "./engine.fixture";
import { current, fixture, isolatePublicationGit, stages } from "./publicationRecovery.fixture";
import { reconcileDraftLabel } from "./stagePullRequest";
import { withDeliveryPublicationDetail } from "./store";
import { settledPublicationForHead } from "./publicationEvidence";
import { realExec } from "@/lib/workflows/provision";
import { mergeEligible } from "@/lib/forge/autoMerge";

isolatePublicationGit();

function observePush(f: Awaited<ReturnType<typeof fixture>>, refusal = "") {
  const log = path.join(f.hooks, "plans");
  fs.writeFileSync(path.join(f.hooks, "pre-push"), `#!/bin/sh
echo "$LLV_GATE_PUBLICATION_POLICY $(git rev-parse HEAD)" >> "$(dirname "$0")/plans"
${refusal}
`, { mode: 0o700 });
  return () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [];
}

function loop(maxRounds: number) {
  return [stages[0]!, { ...stages[1]!, onFail: { to: "fix", maxRounds, onExhausted: "advance" } },
    { ...stages[0]!, id: "fix", prompt: "Fix the findings" }];
}

async function reviewing() {
  const f = await fixture(undefined, undefined, "new");
  try {
    const sha = await f.commit("implementation");
    await f.finish();
    await tickPipelines([], f.h.ports);
    expect(current().cursor, current().stateDetail ?? "").toMatchObject({ stageId: "review", state: "running" });
    expect(current().runs[1]!.attempts[0]!.expectedReviewHeadSha).toBe(sha);
    return { ...f, sha };
  } catch (error) { f.close(); throw error; }
}

test("settlement records the exact input tree and merge eligibility reads the durable review", async () => {
  const f = await reviewing();
  try {
    const tree = await f.git(f.lane(), "rev-parse", "HEAD^{tree}");
    await f.finish(2);
    const lane = current();
    expect(lane.state, lane.stateDetail ?? "").toBe("completed");
    const review = lane.runs[1]!.attempts[0]!;
    expect(review).toMatchObject({ reviewHeadSha: f.sha, reviewTreeSha: tree });
    expect(lane.lastPassedCommit).toBe(f.sha);
    expect(mergeEligible(lane)).toBe(true);
    review.reviewHeadSha = "f".repeat(40);
    expect(mergeEligible(lane)).toBeFalse();
    delete review.reviewHeadSha;
    delete review.reviewTreeSha;
    expect(mergeEligible(lane)).toBe(true);
  } finally { f.close(); }
}, 30_000);

test("a concurrent commit during review parks with the expected and observed heads", async () => {
  const f = await reviewing();
  try {
    await f.git(f.lane(), "commit", "--allow-empty", "-m", "concurrent change");
    const other = await f.git(f.lane(), "rev-parse", "HEAD");
    await f.finish(2);
    const lane = current();
    expect(lane.state).toBe("needs_decision");
    expect(lane.stateDetail).toContain(f.sha);
    expect(lane.stateDetail).toContain(other);
    expect(lane.lastPassedCommit).toBe(f.sha);
    expect(lane.runs[1]!.attempts[0]!.reviewHeadSha).toBeNull();
  } finally { f.close(); }
}, 30_000);

test.each([1, 2])("the last pass alone publishes with a review budget of %i", async rounds => {
  const f = await fixture(undefined, loop(rounds), "new");
  try {
    const pushes = observePush(f);
    const branch = current().delivery!.target.branch;
    await f.commit("implementation");
    await f.finish();
    await tickPipelines([], f.h.ports);
    expect(current().delivery!.target.pr).toBeUndefined();
    expect(await f.git(f.remote, "branch", "--list", current().branch)).toBe("");
    await tickPipelines([f.h.finish("/codex/stage-2.jsonl", "fail", "repair required")], f.h.ports);
    await tickPipelines([], f.h.ports);
    expect(current().cursor?.stageId, current().stateDetail ?? "").toBe("fix");
    const final = await f.commit("corrected implementation");
    expect(pushes()).toEqual([]);
    await f.finish(3);
    if (rounds === 2) {
      await tickPipelines([], f.h.ports);
      expect(pushes()).toEqual([]);
      expect(await f.git(f.remote, "branch", "--list", current().branch)).toBe("");
      await f.finish(4);
      expect(current().runs[1]!.attempts.at(-1)?.reviewHeadSha).toBe(final);
    }
    expect(current().state, current().stateDetail ?? "").toBe("completed");
    expect(pushes()).toEqual([`full ${final}`]);
    expect(current().publishedCommit).toBe(final);
    expect(await f.git(f.remote, "rev-parse", branch)).toBe(final);
    expect(current().delivery!.target.pr).toBe(17);
  } finally { f.close(); }
}, 30_000);

test("internal lanes finish locally, even after the last review", async () => {
  const f = await fixture(undefined, stages, "new");
  try {
    const row = current();
    row.publication = "internal";
    savePipelines([row]);
    const pushes = observePush(f);
    const sha = await f.commit("local implementation");
    await f.finish();
    await tickPipelines([], f.h.ports);
    await f.finish(2);
    expect(current().state, current().stateDetail ?? "").toBe("completed");
    expect(current().lastPassedCommit).toBe(sha);
    expect(current().delivery?.operation).toBeUndefined();
    expect(pushes()).toEqual([]);
  } finally { f.close(); }
}, 30_000);

test("a conflict refresh leaves its merger cursor before a single final publication", async () => {
  const f = await fixture(undefined, [{ ...stages[0]!, id: "refresh" }, stages[1]!], "new");
  try {
    const row = current();
    row.refreshOf = { pipelineId: "prior-lane", base: row.baseRef };
    savePipelines([row]);
    const pushes = observePush(f);
    const sha = await f.commit("resolution");
    await f.finish();
    expect(current().cursor?.stageId, current().stateDetail ?? "").toBe("review");
    expect(pushes()).toEqual([]);
    await tickPipelines([], f.h.ports);
    await f.finish(2);
    expect(pushes()).toEqual([`full ${sha}`]);
    expect(current().state).toBe("completed");
  } finally { f.close(); }
}, 30_000);

test("a retained lane still publishes before its local review", async () => {
  const f = await fixture();
  try {
    const pushes = observePush(f);
    const sha = await f.commit("implementation");
    await f.finish();
    expect(current().publishedCommit).toBe(sha);
    expect(pushes()).toEqual([`full ${sha}`]);
    await tickPipelines([], f.h.ports);
    await f.finish(2);
    expect(current().state).toBe("completed");
    expect(pushes()).toHaveLength(1);
  } finally { f.close(); }
}, 30_000);

test.each([false, true])("a final refusal repairs the accepted writer without a review round (budget spent %s)", async spent => {
  const f = await fixture(undefined, spent ? loop(1) : stages, "new");
  try {
    const pushes = observePush(f, `echo 'pre-push: touched tests' >&2
git show HEAD:file.txt | grep -q 'passing fix' && exit 0
echo 'NEW example.test.ts: assertion failed' >&2
exit 1`);
    let head = await f.commit("implementation");
    await f.finish();
    await tickPipelines([], f.h.ports);
    if (spent) {
      await tickPipelines([f.h.finish("/codex/stage-2.jsonl", "fail", "review findings")], f.h.ports);
      await tickPipelines([], f.h.ports);
      head = await f.commit("last review fix");
      await f.finish(3);
    } else await f.finish(2);
    expect(pushes()).toEqual([`full ${head}`]);
    await tickPipelines([], f.h.ports);
    await tickPipelines([], f.h.ports);
    expect(current().cursor, current().stateDetail ?? "").toMatchObject({ stageId: spent ? "fix" : "build", state: "running" });
    expect(current().publicationProducerRepairs).toBe(1);
    const fixed = await f.commit("passing fix");
    await f.finish(spent ? 4 : 3);
    expect(current().state, current().stateDetail ?? "").toBe("completed");
    expect(current().runs[1]!.attempts).toHaveLength(1);
    expect(current().publishedCommit).toBe(fixed);
    expect(pushes()).toEqual([`full ${head}`, `full ${fixed}`]);
    expect(mergeEligible(current())).toBeTrue();
  } finally { f.close(); }
}, 30_000);

test("two failed final repairs exhaust the durable budget with the hook diagnostic intact", async () => {
  const f = await reviewing();
  try {
    f.refuse();
    await f.finish(2);
    for (const n of [3, 4]) {
      await tickPipelines([], f.h.ports);
      await tickPipelines([], f.h.ports);
      await f.commit("repair " + n);
      await f.finish(n);
    }
    await tickPipelines([], f.h.ports);
    const lane = current();
    expect(lane.state).toBe("needs_decision");
    expect(lane.stateDetail?.split("\n")[0]).toContain("touched tests");
    expect(lane.stateDetail).toContain("exhausted after 2");
    expect(lane.publicationProducerRepairs).toBe(2);
    expect(lane.runs[1]!.attempts).toHaveLength(1);
  } finally { f.close(); }
}, 30_000);

test("a comparator deadline retains the reviewed head and retry across a process restart", async () => {
  const f = await reviewing();
  try {
    f.h.ports.now = () => "2026-11-06T10:00:00.000Z";
    const pushes = observePush(f, `echo 'pre-push: touched tests' >&2
echo 'touched-tests: no verdict: head: test run exceeded its 15 minute budget; 58 of 70 files completed; nothing was judged' >&2
echo 'pre-push: touched tests: failed (75)' >&2
exit 75`);
    await f.finish(2);
    const lane = current();
    expect(lane.publicationRecovery?.[f.sha]?.history[0]).toMatchObject({
      cause: "infrastructure-deadline", retryAt: "2026-11-06T10:01:00.000Z",
    });
    const reopened = await realExec(process.execPath, ["-e", `
      const { loadPipelines } = await import("./src/lib/pipelines/store.ts");
      const lane = loadPipelines()[0];
      console.log(JSON.stringify([lane.publishAfterReview, lane.delivery.operation, lane.publicationRecovery]));
    `], process.cwd(), { ...process.env }, { timeoutMs: 30_000 });
    expect(reopened.code, reopened.stderr).toBe(0);
    expect(JSON.parse(reopened.stdout)).toEqual([true, lane.delivery!.operation, lane.publicationRecovery]);
    observePush(f);
    f.h.ports.now = () => "2026-11-06T10:01:00.000Z";
    await tickPipelines([], f.h.ports);
    expect(current().publishedCommit, current().stateDetail ?? "").toBe(f.sha);
    expect(pushes()).toEqual([`full ${f.sha}`, `full ${f.sha}`]);
    expect(current().runs[1]!.attempts).toHaveLength(1);
    expect(current().publicationProducerRepairs).toBeUndefined();
  } finally { f.close(); }
}, 45_000);

function observePrivacy(f: Awaited<ReturnType<typeof fixture>>) {
  const calls: string[][] = [];
  const execute = f.h.ports.exec;
  f.h.ports.exec = async (command, args, ...rest) => {
    if (args[0]?.endsWith("privacy-publication-gate.ts")) {
      calls.push([...args]);
      return { code: 0, stdout: "PRIVACY GATE: PASS", stderr: "" };
    }
    return execute(command, args, ...rest);
  };
  return calls;
}

test("early publication is authorized, privacy checked and cannot satisfy final publication at the same SHA", async () => {
  const f = await reviewing();
  try {
    const pushes = observePush(f);
    const privacy = observePrivacy(f);
    // Use real PR settlement, including draft creation and read-back.
    // Only the forge API is simulated. Git still talks to the bare remote.
    const lane = current();
    const remote = "https://github.com/example/widgets.git";
    lane.delivery!.target.remote = remote;
    savePipelines([lane]);
    const execute = f.h.ports.exec;
    let created = false, draft = false, labelled = false;
    const edits: string[] = [];
    f.h.ports.exec = async (command, args, ...rest) => {
      if (command !== "gh") return execute(command, args.map(arg => arg === remote ? f.remote : arg), ...rest);
      if (args[0] === "pr" && args[1] === "create") {
        created = true;
        draft = args.includes("--draft");
      }
      if (args[0] === "pr" && args[1] === "edit") {
        labelled = args.includes("--add-label");
        edits.push(args.at(-1)!);
      }
      if (args[0] === "pr" && (args[1] === "list" || args[1] === "view")) {
        const row = { number: 17, state: "OPEN", headRefOid: await f.git(f.remote, "rev-parse", lane.delivery!.target.branch),
          headRefName: lane.branch, baseRefName: lane.baseBranch, isCrossRepository: false, isDraft: draft,
          labels: labelled ? [{ name: "not tested yet" }] : [] };
        return { code: 0, stdout: JSON.stringify(args[1] === "view" ? row : created ? [row] : []), stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    for (const action of ["publish-early", "publish"] as const) {
      expect((await rawPatchPipeline(current().id, { action }, f.h.ports, null)).status).toBe(403);
    }
    expect(current().delivery?.operation).toBeUndefined();
    const requested = await rawPatchPipeline(current().id, { action: "publish-early" }, f.h.ports);
    expect(requested.error).toBeUndefined();
    await tickPipelines([], f.h.ports);
    const interim = current();
    expect(interim.delivery?.operation?.result, interim.stateDetail ?? "").toMatchObject({ ok: true, remote: "published" });
    expect(pushes()).toEqual([]);
    expect(privacy).toHaveLength(1);
    expect(interim.delivery?.operation?.policy).toBe("light");
    expect(await f.git(f.remote, "rev-parse", interim.delivery!.target.branch)).toBe(f.sha);
    expect(privacy[0]).toContain("--added-lines");
    expect(interim.delivery?.target.pr).toBe(17);
    expect(created && draft && labelled).toBeTrue();
    expect(withDeliveryPublicationDetail(interim).stateDetail).toContain("not tested yet");
    expect(settledPublicationForHead(interim, f.sha)).toBeNull();
    await f.finish(2);
    expect(current().state, current().stateDetail ?? "").toBe("completed");
    expect(pushes()).toEqual([`full ${f.sha}`]);
    expect(edits).toEqual(["not tested yet", "not tested yet"]);
    expect(labelled).toBeFalse();
    expect(settledPublicationForHead(current(), f.sha)).toMatchObject({ remote: "published" });
    expect(withDeliveryPublicationDetail(current()).stateDetail ?? "").not.toContain("not tested yet");
  } finally { f.close(); }
}, 30_000);

test("interim privacy refusal prevents both remote transfer and draft creation", async () => {
  const f = await reviewing();
  try {
    const execute = f.h.ports.exec;
    f.h.ports.exec = async (command, args, ...rest) => args[0]?.endsWith("privacy-publication-gate.ts")
      ? { code: 1, stdout: "", stderr: "publication refused" } : execute(command, args, ...rest);
    const request = await rawPatchPipeline(current().id, { action: "publish-early" }, f.h.ports);
    expect(request.error).toBeUndefined();
    await tickPipelines([], f.h.ports);
    expect(current().delivery?.operation?.result).toMatchObject({ ok: false });
    expect(current().delivery?.target.pr).toBeUndefined();
    expect(await f.git(f.remote, "branch", "--list", current().branch)).toBe("");
  } finally { f.close(); }
}, 30_000);

test("a Cloud successor receives a light push before it can start", async () => {
  const f = await fixture(undefined, stages, "new");
  try {
    const row = current();
    const review = row.stages[1]!;
    review.runtime = "codex-cloud";
    review.model = "gpt-6.1-sol";
    review.effectiveRole = { ...review.effectiveRole, engine: "codex", model: review.model };
    savePipelines([row]);
    const pushes = observePush(f);
    const privacy = observePrivacy(f);
    const sha = await f.commit("implementation");
    await f.finish();
    expect(pushes(), current().stateDetail ?? "").toEqual([]);
    expect(current().delivery?.operation?.policy).toBe("light");
    expect(await f.git(f.remote, "rev-parse", current().delivery!.target.branch)).toBe(sha);
    expect(privacy).toHaveLength(1);
    expect(current().publishedCommit).toBe(sha);
    expect(current().cursor?.stageId).toBe("review");
    expect(current().delivery?.target.pr).toBe(17);
  } finally { f.close(); }
}, 30_000);

test("the draft label follows exact forge evidence even after a lost reply", async () => {
  const head = "b".repeat(40);
  let draft = false, labelled = false, owner = true;
  const calls: string[] = [];
  const mark = (early: boolean) => reconcileDraftLabel("fixture/project", 7, head, early, ".", async (_, args) => {
    calls.push(args[1]!);
    if (args[1] === "view") return { code: 0, stderr: "", stdout: JSON.stringify({
      headRefOid: head, state: "OPEN", isDraft: draft, labels: labelled ? [{ name: "not tested yet" }] : [],
    }) };
    if (args[1] === "ready") draft = true;
    if (args[1] === "edit") labelled = args.includes("--add-label");
    return { code: 1, stderr: "reply lost", stdout: "" };
  }, () => owner);
  expect((await mark(true)).ok).toBeTrue();
  expect(draft && labelled).toBeTrue();
  owner = false;
  expect((await mark(false)).ok).toBeFalse();
  expect(labelled).toBeTrue();
  owner = true;
  expect((await mark(false)).ok).toBeTrue();
  expect(labelled).toBeFalse();
  expect(calls.filter(call => call === "edit")).toHaveLength(2);
});
