import { expect, test, tickPipelines } from "./engine.fixture";
import { current, fixture, isolatePublicationGit } from "./publicationRecovery.fixture";
import { mergeEligible } from "@/lib/forge/autoMerge";

isolatePublicationGit();

async function reviewing() {
  const f = await fixture();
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
    delete review.reviewHeadSha;
    delete review.reviewTreeSha;
    expect(mergeEligible(lane)).toBe(true);
  } finally { f.close(); }
});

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
});
