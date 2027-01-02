import { fixtureCommand } from "@/lib/testing/fixtureCommand";
import { expect, test } from "bun:test";
import { ensureStagePullRequest } from "./stagePullRequest";
import { publicationSummary } from "@/lib/forge/publicationLanguage";
import type { ExecPort } from "@/lib/workflows/provision";
import { engineModule, pipelineRevision, fs, tickPipelines, loadPipelines, savePipelines } from "./engine.fixture";
import { isBodyPatch, fixture, originalBudgetBody, fixSummary, finalBudgetFixFixture, publishedHeadFixture, startLegacyRecheck, unsafeSummary } from "./stagePullRequest.fixture";

async function successorReviewFixture(body: (oldHead: string) => string) {
  const f = await fixture();
  try {
    f.link();
    const lane = loadPipelines().find(row => row.id === f.id)!;
    lane.delivery!.epoch = 2;
    savePipelines([lane]);
    f.setBody(body(f.base));
    await f.commit();
    expect((await f.finish()).cursor?.stageId).toBe("review");
    expect(f.body()).toBe(body(f.base));
    expect(f.calls.filter(isBodyPatch)).toHaveLength(0);
    await tickPipelines([], f.h.ports);
    return f;
  } catch (error) { f.close(); throw error; }
}

const reviewPrefix = "Operator introduction.  \r\n<!-- delegatus:latest-pipeline-result -->";
const reviewSuffix = "<!-- /delegatus:latest-pipeline-result -->\n\n\nProducer notes.  \r\n";
const reviewBody = (head: string, outcome: string) => `${reviewPrefix}\n## Latest pipeline result\n\nHead: \`${head}\`\n\n**${outcome}**\n${reviewSuffix}`;

const ordinarySuffix = "<!-- /delegatus:latest-pipeline-result -->  \r\nAuthor notes.  \r\n";
const ordinaryBody = (head: string, result: string) =>
  `${reviewPrefix}\n## Latest pipeline result\n\nHead: \`${head}\`\n\n${result}\n${ordinarySuffix}`;

async function ordinaryFixFixture() {
  const f = await fixture(undefined, true);
  try {
    const lane = loadPipelines().find(row => row.id === f.id)!;
    lane.stages.find(stage => stage.id === "review")!.onFail!.maxRounds = 3;
    savePipelines([lane]);
    await f.commit();
    const first = await f.finish();
    expect(first.cursor?.stageId).toBe("review");
    f.setBody(ordinaryBody(first.publishedCommit!, "**No findings. Tests skipped.**"));
    await tickPipelines([], f.h.ports);
    expect((await f.finish("Internal rejection.", 2, "fail")).cursor?.stageId).toBe("build");
    await tickPipelines([], f.h.ports);
    await f.commit();
    return f;
  } catch (error) { f.close(); throw error; }
}

test("two ordinary fixes and verification refresh the same PR, including the same-head verdict", async () => {
  const f = await ordinaryFixFixture();
  try {
    const first = await f.finish("Private fix notes.", 3, "pass", "8 tests passed.");
    expect(first.cursor?.stageId).toBe("review");
    expect(f.body()).toBe(ordinaryBody(first.publishedCommit!,
      "**Awaiting verification. Previous review: 1 finding left (P2: 1).**\n\nFix result: 8 tests passed."));
    await tickPipelines([], f.h.ports);
    const rejected = await f.finish("Internal rejection.", 4, "fail", "Checks failed.", [
      { severity: "P1", text: "Internal finding." }, { severity: "P1", text: "Another finding." },
    ]);
    expect(rejected.cursor?.stageId).toBe("build");
    await tickPipelines([], f.h.ports);
    await f.commit();
    f.setLost();
    const second = await f.finish("More private notes.", 5, "pass", "10 tests passed.");
    expect(second.cursor?.stageId).toBe("review");
    expect(second.publishedCommit).not.toBe(first.publishedCommit);
    expect(f.body()).toBe(ordinaryBody(second.publishedCommit!,
      "**Awaiting verification. Previous review: 2 findings left (P1: 2).**\n\nFix result: 10 tests passed."));
    await tickPipelines([], f.h.ports);
    const verified = await f.finish("Internal review.", 6, "pass", "Typecheck passed.");
    expect(verified.state, verified.stateDetail ?? undefined).toBe("completed");
    expect(verified.delivery!.target.pr).toBe(17);
    expect(f.body()).toBe(ordinaryBody(second.publishedCommit!,
      "**Review passed with no findings on this head.**\n\nFix result: 10 tests passed.\n\nVerification result: Typecheck passed."));
    expect(f.calls.filter(isBodyPatch)).toHaveLength(3);
    expect(f.calls.filter(args => args[1] === "create")).toHaveLength(1);
  } finally { f.close(); }
}, 30_000);

test("deferred verification retains its own public results when recovery receives the fix producer", async () => {
  const f = await ordinaryFixFixture();
  try {
    f.setBody("Unmarked author notes.  \r\n");
    const exec = f.h.ports.exec;
    f.h.ports.exec = async (...input) => input[0] === "gh" && input[1][1] === "view"
      ? { code: 1, stdout: "", stderr: "unavailable" } : exec(...input);
    const fixed = await f.finish("Private notes.", 3, "pass", "Tests passed.");
    expect(fixed.delivery!.pendingPullRequestRefresh?.kind).toBe("fix-review");
    await tickPipelines([], f.h.ports);
    const lane = await f.finish("Internal review.", 4, "pass", "Typecheck passed.");
    expect(lane.state).toBe("completed");
    expect(lane.delivery!.pendingPullRequestRefresh?.summary).toContain("Typecheck passed.");
    const producer = lane.runs.find(run => run.stageId === "build")!.attempts.at(-1)!;
    expect(await ensureStagePullRequest(lane, producer, exec, lane.publishedCommit!, undefined,
      { allowTerminalRefresh: true })).toEqual({ ok: true });
    expect(lane.delivery!.pendingPullRequestRefresh).toBeUndefined();
    expect(f.body()).toContain(`Head: \`${lane.publishedCommit}\``);
    expect(f.body()).toContain("Review passed with no findings on this head.");
    expect(f.body()).toContain("Fix result: Tests passed.");
    expect(f.body()).toContain("Verification result: Typecheck passed.");
    expect(f.body()).not.toContain("Awaiting verification");
    expect(f.body().endsWith("Unmarked author notes.  \r\n")).toBe(true);
    expect(f.calls.filter(isBodyPatch)).toHaveLength(1);
  } finally { f.close(); }
}, 30_000);

test.each(["fix", "verification"])("a replacement after deferred publication removes private %s prose and keeps the verdict", async source => {
  const f = await ordinaryFixFixture();
  try {
    const exec = f.h.ports.exec;
    f.h.ports.exec = async (...input) => input[0] === "gh" && input[1][1] === "view"
      ? { code: 1, stdout: "", stderr: "unavailable" } : exec(...input);
    const fixed = await f.finish("Internal notes.", 3, "pass", source === "fix" ? unsafeSummary : "Tests passed.");
    expect(fixed.delivery!.pendingPullRequestRefresh?.kind).toBe("fix-review");
    await tickPipelines([], f.h.ports);
    f.h.ports.exec = exec;
    const parked = await f.finish("Internal review.", 4, "pass", source === "verification" ? unsafeSummary : "Typecheck passed.");
    expect(parked.state).toBe("needs_decision");
    expect(parked.stateDetail).toContain("absolute-path");
    expect(f.calls.filter(isBodyPatch)).toHaveLength(0);
    const publish = { action: "publish" as const, expectedRevision: pipelineRevision(parked) };
    expect((await engineModule.patchPipeline(f.id, { ...publish, prSummary: unsafeSummary }, f.h.ports, { kind: "operator" })).status).toBe(400);
    expect((await engineModule.patchPipeline(f.id, { ...publish, prSummary: "Public checks passed." }, f.h.ports, { kind: "operator" })).error).toBeUndefined();
    f.setLost();
    await tickPipelines([], f.h.ports);
    const lane = loadPipelines().find(row => row.id === f.id)!;
    expect(lane.state, lane.stateDetail ?? undefined).toBe("completed");
    expect(lane.publishedCommit).toBe(fixed.publishedCommit);
    expect(lane.delivery!.pendingPullRequestRefresh).toBeUndefined();
    expect(f.body()).toBe(ordinaryBody(fixed.publishedCommit!,
      "**Review passed with no findings on this head.**\n\nResult: Public checks passed."));
    expect(f.calls.filter(isBodyPatch)).toHaveLength(1);
  } finally { f.close(); }
}, 30_000);

for (const exhausted of [false, true]) {
  test.each([false, true])(`a replacement keeps the ${exhausted ? "exhausted" : "ordinary"} fix verdict (deferred=%s)`, async deferred => {
    const f = await (exhausted ? finalBudgetFixFixture() : ordinaryFixFixture());
    try {
      const before = f.body();
      const parked = await f.finish("Internal notes.", 3, "pass", unsafeSummary);
      expect(parked.state).toBe("needs_decision");
      expect(parked.stateDetail).toContain("privacy");
      expect(f.calls.filter(isBodyPatch)).toHaveLength(0);
      expect(f.body()).toBe(before);
      const exec = f.h.ports.exec;
      if (deferred) f.h.ports.exec = async (...input) => input[0] === "gh" && input[1][1] === "view"
        ? { code: 1, stdout: "", stderr: "unavailable" } : exec(...input);
      const replacement = "Corrected public result.";
      expect((await engineModule.patchPipeline(f.id, { action: "publish", expectedRevision: pipelineRevision(parked),
        prSummary: replacement }, f.h.ports, { kind: "operator" })).error).toBeUndefined();
      await tickPipelines([], f.h.ports);
      let lane = loadPipelines().find(row => row.id === f.id)!;
      const initial = deferred ? lane.delivery!.pendingPullRequestRefresh!.summary : f.body();
      expect(initial).toContain(replacement);
      if (!exhausted) {
        expect(initial).toContain("Awaiting verification");
        expect(initial).not.toContain("review budget spent");
        const fix = lane.runs.find(run => run.stageId === "build")!.attempts.at(-1)!;
        const repair = fix.publicationTextRepair!;
        for (const stale of [{ pullRequestHead: f.base }, { replacement: { ...repair.replacement!, epoch: lane.delivery!.epoch + 1 } }]) {
          fix.publicationTextRepair = { ...repair, ...stale };
          expect(await ensureStagePullRequest(lane, fix, exec)).toMatchObject({ ok: false, privacy: { kind: "absolute-path" } });
        }
        await tickPipelines([], f.h.ports);
        lane = await f.finish("Internal review.", 4, "pass", "Typecheck passed.");
      }
      expect(lane.state, lane.stateDetail ?? undefined).toBe("completed");
      if (deferred) {
        const producer = lane.runs.find(run => run.stageId === "build")!.attempts.at(-1)!;
        expect(lane.delivery!.pendingPullRequestRefresh?.summary).toContain(exhausted ? replacement : "Typecheck passed.");
        expect(await ensureStagePullRequest(lane, producer, exec, lane.publishedCommit!, undefined,
          { allowTerminalRefresh: true })).toEqual({ ok: true });
        expect(lane.delivery!.pendingPullRequestRefresh).toBeUndefined();
      }
      expect(f.body()).toContain(exhausted ? "review budget spent" : "Review passed with no findings on this head.");
      expect(f.body()).toContain(`Fix result: ${replacement}`);
      expect(f.body()).not.toContain(unsafeSummary);
      expect(f.calls.filter(isBodyPatch)).toHaveLength(deferred || exhausted ? 1 : 2);
    } finally { f.close(); }
  }, 30_000);
}

test("the successor's first review pass replaces the previous head's marked result", async () => {
  const f = await successorReviewFixture(head => reviewBody(head, "Last fix re-checked with 1 findings left (P1: 1)."));
  try {
    f.setLost();
    const lane = await f.finish("Internal review report.", 2);
    const reviews = lane.runs.find(run => run.stageId === "review")!.attempts;
    expect(lane.state, lane.stateDetail ?? undefined).toBe("completed");
    expect(reviews).toHaveLength(1);
    expect(reviews[0]!.verdict?.status).toBe("pass");
    expect(lane.publishedCommit).not.toBe(f.base);
    expect(lane.delivery!.epoch).toBe(2);
    expect(f.body()).toBe(reviewBody(lane.publishedCommit!, "Review passed with no findings on this head."));
    expect(f.calls.filter(isBodyPatch)).toHaveLength(1);
    expect(f.calls.at(-1)?.slice(0, 3)).toEqual(["pr", "view", "17"]);
  } finally { f.close(); }
});

test("a review pass leaves an unmarked PR body byte for byte", async () => {
  const original = "Operator introduction.  \r\n\r\nProducer notes.\n";
  const f = await successorReviewFixture(() => original);
  try {
    const lane = await f.finish("Internal review report.", 2);
    expect(lane.state, lane.stateDetail ?? undefined).toBe("completed");
    expect(f.body()).toBe(original);
    expect(f.calls.filter(isBodyPatch)).toHaveLength(0);
    expect(f.calls.at(-1)?.at(-1)).toContain(",body,title");
    expect(lane.delivery!.pendingPullRequestRefresh).toBeUndefined();
  } finally { f.close(); }
});

test("a passing read-only audit leaves the previous head's marked result byte for byte", async () => {
  const f = await publishedHeadFixture();
  try {
    const { pipeline, attempt, row } = f;
    const stage = pipeline.stages[0]!;
    const auditRole = { ...attempt.effectiveRole, roleId: "prod-auditor" as const, access: "read-only" as const };
    stage.role = { roleId: auditRole.roleId };
    stage.access = auditRole.access;
    stage.effectiveRole = attempt.effectiveRole = auditRole;
    attempt.verdict = { status: "pass", confidence: 1 };
    attempt.report = {
      seq: 1, at: f.h.ports.now(), actor: { kind: "agent", role: auditRole.roleId, conversationId: attempt.conversationId },
      verdict: attempt.verdict, summary: "Audit completed.", calls: 1,
      provenance: { head: row.headRefOid, branch: row.headRefName, uncommitted: [], pullRequest: null, outputs: [] },
    };
    const original = reviewBody("2".repeat(40), "Last fix re-checked with 1 findings left (P1: 1).");
    let body = original;
    const calls: string[][] = [];
    const exec: ExecPort = async (command, args) => {
      expect(command).toBe("gh");
      calls.push(args);
      if (isBodyPatch(args)) {
        const field = args.find(arg => arg.startsWith("body=@"))!;
        body = fs.readFileSync(field.slice("body=@".length), "utf8");
        return { code: 0, stdout: "", stderr: "" };
      }
      expect(args.slice(0, 3)).toEqual(["pr", "view", "17"]);
      return { code: 0, stdout: JSON.stringify({ ...row, title: pipeline.task, body }), stderr: "" };
    };
    expect(await ensureStagePullRequest(pipeline, attempt, exec)).toEqual({ ok: true });
    expect(body).toBe(original);
    expect(calls.filter(isBodyPatch)).toHaveLength(0);
  } finally { f.close(); }
});


test.each(["Checks corrected.", "Виправлено перевірки."])("PR refresh omits a localized fix report and records an advisory body hint (%s)", async result => {
  const f = await finalBudgetFixFixture();
  try {
    const p = await f.finish("Виправлено публікацію результатів.", 3, "pass", result);
    expect(f.body()).not.toContain("Виправлено");
    expect(f.body()).toContain(`Fix result: ${publicationSummary(result)}`);
    expect(f.body().endsWith(originalBudgetBody)).toBe(true);
    expect(p.cursor).toBeNull();
    expect(p.runs[0]!.attempts.at(-1)!.publicationLanguageHints?.hints).toContainEqual({ part: "body", line: 1 });
  } finally { f.close(); }
});


for (const lost of [false, true]) test(`the final budget fix refreshes the PR head and public result before completing (lost reply: ${lost})`, async () => {
  const f = await finalBudgetFixFixture();
  try {
    if (lost) f.setLost();
    const head = await f.git(f.worktree, "rev-parse", "HEAD");
    const p = await f.finish(fixSummary, 3);
    expect(p.state, p.stateDetail ?? undefined).toBe("completed");
    expect(p.cursor).toBeNull();
    expect(p.runs.find(run => run.stageId === "review")!.attempts).toHaveLength(1);
    expect(f.body()).toContain(head);
    expect(f.body()).toContain(fixSummary);
    expect(f.body()).toContain("Last fix was not re-reviewed");
    expect(f.body().endsWith(originalBudgetBody)).toBe(true);
    expect(f.body()).toContain("Fix result:");
    expect(f.calls.filter(isBodyPatch)).toHaveLength(1);
    // Restart from the durable lane and the forge's observed body. Replaying
    // settlement must keep exactly one update and must not edit again.
    const observed = { number: 17, headRefName: p.branch, baseRefName: "main", state: "OPEN",
      isCrossRepository: false, headRefOid: head, body: f.body(), title: p.task };
    const replay = await fixtureCommand(["-e", `
      const { loadPipelines } = await import("@/lib/pipelines/store");
      const { ensureStagePullRequest } = await import("@/lib/pipelines/stagePullRequest");
      const lane = loadPipelines().find(lane => lane.id === ${JSON.stringify(f.id)});
      const attempt = lane.runs.find(run => run.stageId === "build").attempts.at(-1);
      let writes = 0;
      const result = await ensureStagePullRequest(lane, attempt, async (command, args) => {
        if (command !== "gh" || args[1] !== "view") writes++;
        return { code: 0, stdout: ${JSON.stringify(JSON.stringify(observed))}, stderr: "" };
      });
      console.log(JSON.stringify({ result, writes }));
    `], process.env, 15_000);
    expect(replay.code, replay.stderr).toBe(0);
    expect(JSON.parse(replay.stdout.trim())).toEqual({ result: { ok: true }, writes: 0 });
  } finally { f.close(); }
});


for (const verdict of ["pass", "fail"] as const) for (const format of ["marked", "legacy", "localized legacy"] as const) {
  test(`terminal re-check ${verdict} replaces the public result (${format})`, async () => {
    const f = await finalBudgetFixFixture();
    try {
      const report = "src/internal.ts:42 — Notes outside this fix.\n\n---\n\nInternal investigation.";
      const internal = format === "localized legacy" ? `Виправлено перевірки.\n\n${report}` : report;
      const head = await f.git(f.worktree, "rev-parse", "HEAD");
      await f.finish(internal, 3, "pass", "Checks corrected.");
      await startLegacyRecheck(f);
      expect(f.body()).toContain("Fix result: Checks corrected.");
      expect(f.body()).not.toContain(internal);
      if (format !== "marked") f.setBody(`## Latest pipeline result\n\nHead: \`${head}\`\n\n**Last fix was not re-reviewed: review budget spent.**\n\n`
        + `Fix stage report (supersedes earlier head, checks and review-status statements):\n\n${publicationSummary(internal)}\n\n---\n\n${originalBudgetBody}`);
      // Text added outside a marked block remains byte-for-byte intact.
      const before = "Operator introduction.\n\n";
      const after = "\n\nStage-authored details.\n";
      f.setBody(before + f.body() + after);
      f.setLost();
      const lane = await f.finish("Internal review report.", 4, verdict, "Review result.", [
        { severity: "P1", text: "Internal finding A." },
        { severity: "P2", text: "Internal finding B." },
        { severity: "P2", text: "Internal finding C." },
      ]);
      expect(lane.state, lane.stateDetail ?? undefined).toBe(verdict === "pass" ? "completed" : "needs_decision");
      const status = verdict === "pass" ? "Last fix re-checked and passed." : "Last fix re-checked with 3 findings left (P1: 1, P2: 2).";
      expect(f.body()).toBe(before + `<!-- delegatus:latest-pipeline-result -->\n## Latest pipeline result\n\nHead: \`${head}\`\n\n**${status}**\n<!-- /delegatus:latest-pipeline-result -->\n\n` + originalBudgetBody + after);
      expect(f.body()).not.toContain("not re-reviewed");
      expect(f.body()).not.toContain("Notes outside this fix");
      expect(f.body()).not.toContain("Internal review report");
      expect(f.calls.filter(isBodyPatch)).toHaveLength(2);
      // Recovery of a retained failed lane must use its settled verdict.
      if (verdict === "fail") lane.delivery!.pendingPullRequestRefresh = { epoch: lane.delivery!.epoch, sha: head, number: 17, summary: internal };
      savePipelines([lane]);
      const observed = { number: 17, headRefName: lane.branch, baseRefName: "main", state: "OPEN",
        isCrossRepository: false, headRefOid: head, title: lane.task, body: f.body() };
      const replay = await fixtureCommand(["-e", `
        const { loadPipelines, savePipelines } = await import("@/lib/pipelines/store");
        const { ensureStagePullRequest } = await import("@/lib/pipelines/stagePullRequest");
        const lane = loadPipelines().find(lane => lane.id === ${JSON.stringify(lane.id)});
        const producer = lane.runs.find(run => run.stageId === "build").attempts.at(-1);
        let writes = 0;
        const result = await ensureStagePullRequest(lane, producer, async (command, args) => {
          if (command !== "gh" || args[1] !== "view") writes++;
          return { code: 0, stdout: ${JSON.stringify(JSON.stringify(observed))}, stderr: "" };
        }, lane.lastPassedCommit, undefined, { allowTerminalRefresh: true });
        savePipelines([lane]);
        console.log(JSON.stringify({ result, writes, pending: lane.delivery.pendingPullRequestRefresh ?? null }));
      `], process.env, 15_000);
      expect(replay.code, replay.stderr).toBe(0);
      expect(JSON.parse(replay.stdout.trim())).toEqual({ result: { ok: true }, writes: 0, pending: null });
      expect(f.calls.filter(isBodyPatch)).toHaveLength(2);
    } finally { f.close(); }
  });
}

test.each(["pass", "fail"] as const)("a refused terminal %s body refresh stays visible on the lane", async verdict => {
  const f = await finalBudgetFixFixture();
  try {
    await f.finish(fixSummary, 3);
    await startLegacyRecheck(f);
    f.setRefused();
    const lane = await f.finish("Internal review report.", 4, verdict);
    expect(lane.state).toBe("needs_decision");
    expect(lane.stateDetail).toContain("body refresh could not be verified");
    expect(lane.runs.find(run => run.stageId === "review")!.attempts.at(-1)!.verdict?.status).toBe(verdict);
    expect(f.body()).toContain("Last fix was not re-reviewed");
    expect(f.body()).not.toContain("Internal review report");
  } finally { f.close(); }
});
