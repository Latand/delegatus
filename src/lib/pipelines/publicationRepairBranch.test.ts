import { expect, fs, path, rawPatchPipeline, test, tickPipelines } from "./engine.fixture";
import { current, fixture, isolatePublicationGit } from "./publicationRecovery.fixture";
import { stageGitReceiptDirectory } from "@/lib/git/stageAttemptGuard";

isolatePublicationGit();

const assertion = "pre-push: CPU admission for publication checks\nNEW file.test.ts: worker count exceeds limit";
const customHook = "worker limit exceeded";

async function refusedLane(diagnostic: string, continuation: boolean) {
  const f = await fixture();
  try {
    const { ports } = f.h;
    const lane = f.lane();
    const branch = current().delivery!.target.branch;
    let clock = Date.parse(ports.now());
    ports.now = () => new Date(clock).toISOString();
    if (continuation) ports.resumeSeveredTurn = async () => true;
    const refused = await f.commit("implementation");
    // Record the actual ref updates sent to the hook, including failed pushes.
    const pushes = () => fs.readFileSync(path.join(f.hooks, "proposed"), "utf8").trim().split("\n");
    fs.writeFileSync(path.join(f.hooks, "pre-push"), `#!/bin/sh
read -r local_ref sha remote_ref old || exit 1
echo "$sha" >> "$(dirname "$0")/proposed"
git show "$sha:file.txt" | grep -qx repaired && exit 0
echo '${diagnostic}' >&2
exit 1
`, { mode: 0o700 });
    await f.finish();
    expect(pushes()).toEqual([refused]);
    const first = current().runs[0]!.attempts[0]!;
    const endTurn = async () => {
      expect(first.publicationRepair?.requestedAt).toBeDefined();
      clock += 1_000;
      f.h.durableTurns.set(first.agentPath!, { turn: "terminal", message: { text: "done", ts: clock }, lastRecordAt: clock });
      await tickPipelines([], ports);
    };
    const retry = async (prompt: string) => {
      expect(current()).toMatchObject({ state: "needs_decision", lastPassedCommit: refused });
      expect(pushes()).toEqual([refused]);
      expect((await rawPatchPipeline(current().id, { action: "override-stage", stageId: "build", prompt }, ports, { kind: "operator" })).error).toBeUndefined();
      expect((await rawPatchPipeline(current().id, { action: "retry-stage" }, ports)).error).toBeUndefined();
    };
    const verifyReview = async (fixed: string) => {
      expect(await f.git(lane, "rev-parse", branch)).toBe(fixed);
      expect(await f.git(lane, "rev-parse", fixed + "^")).toBe(refused);
      expect(pushes()).toEqual([refused, fixed]);
      expect(await f.git(f.remote, "rev-parse", branch)).toBe(fixed);
      expect(current()).toMatchObject({ lastPassedCommit: fixed, publishedCommit: fixed, cursor: { stageId: "review" } });
      await tickPipelines([], ports);
      const review = current().runs[1]!.attempts[0]!;
      const receipt = path.join(stageGitReceiptDirectory(review.launchId!), "start.json");
      expect(JSON.parse(fs.readFileSync(receipt, "utf8")).head).toBe(fixed);
    };
    return { ...f, ports, lane, branch, refused, pushes, endTurn, retry, verifyReview };
  } catch (error) { f.close(); throw error; }
}

test("the controller commits the continuation's lane edits before retrying publication and starting review", async () => {
  const f = await refusedLane(assertion, true);
  try {
    fs.writeFileSync(path.join(f.lane, "file.txt"), "repaired\n");
    await f.endTurn();
    const fixed = current().runs[0]!.attempts[0]!.publicationRepair!.committedSha!;
    await f.verifyReview(fixed);
  } finally { f.close(); }
});

test.each(["empty continuation", "custom hook", "missing output"])("retry-stage uses the new producer's lane commit (%s)", async mode => {
  const custom = mode === "custom hook";
  const f = await refusedLane(custom ? customHook : assertion, !custom);
  try {
    if (!custom) await f.endTurn();
    const prompt = "Check the worker limit.";
    await f.retry(prompt);
    expect(current().runs[0]!.attempts[1]?.publicationRepairFrom).toEqual({ stageId: "build", attempt: 1, round: 1 });
    await tickPipelines([], f.ports);
    const replacement = current().runs[0]!.attempts[1]!;
    expect(replacement.definition?.prompt).toBe(prompt);
    expect(f.h.spawnInputs[1]?.cwd).toBe(f.lane);
    expect(f.pushes()).toEqual([f.refused]);
    if (mode === "missing output") {
      await f.finish(2);
      expect(current()).toMatchObject({ state: "needs_decision", lastPassedCommit: f.refused });
      expect(f.pushes()).toEqual([f.refused]);
      expect(await f.git(f.lane, "ls-remote", "origin", f.branch)).toBe("");
      return;
    }
    const fixed = await f.commit("repaired");
    expect(fs.existsSync(path.join(stageGitReceiptDirectory(replacement.launchId!), "commits", fixed))).toBe(true);
    expect(await f.git(f.lane, "rev-parse", f.branch)).toBe(fixed);
    await f.finish(2);
    await f.verifyReview(fixed);
  } finally { f.close(); }
});

test.each(["unchanged prompt", "privacy", "transport"])("a retry keeps the original producer for %s", async mode => {
  const diagnostic = mode === "privacy" ? "pre-push: privacy\nPRIVACY GATE: FAIL\nNEW file.test.ts: assertion"
    : mode === "transport" ? "fatal: unable to access remote" : customHook;
  const f = await refusedLane(diagnostic, false);
  try {
    await f.retry(mode === "unchanged prompt" ? current().stages[0]!.prompt : "Check the worker limit.");
    expect(current().runs[0]!.attempts).toHaveLength(1);
    expect(current().publicationProducerRepairs ?? 0).toBe(0);
  } finally { f.close(); }
});
