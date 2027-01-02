import { pipelineCheckFields } from "@/lib/mcp/compactAnswers";
import {
  create, driveWithController, expect, movingHeadHarness, PUBLISH_STAGES, publishHarness, test,
} from "./engine.fixture";

const [build, review] = PUBLISH_STAGES;
const stages = [
  build,
  { ...review, onFail: { to: "fix", maxRounds: 1, onExhausted: "advance" } },
  { ...build, id: "fix", prompt: "fix", next: null },
];

for (const publication of ["internal", "remote-branch", undefined] as const) {
  test(`terminal fix after a spent review budget with publication ${publication ?? "omitted"}`, async () => {
    const h = movingHeadHarness();
    const git = publishHarness(h);
    git.setDirty(false);
    const fixHead = "8".repeat(40);
    let builds = 0;
    h.beforeBuildPass = () => git.setLocalHead(++builds === 1 ? git.passedSha : fixHead);

    // Explicit undefined clears the fixture's internal default for the omitted case.
    await create(h.ports, stages as never, { publication });
    const { pipeline, reviews } = await driveWithController(h, new Set(["review"]));
    expect(reviews).toBe(1);
    expect(pipeline.runs.find(run => run.stageId === "review")?.attempts[0]).toMatchObject({
      state: "failed", budgetSpent: true,
    });
    expect(pipeline.runs.find(run => run.stageId === "fix")?.attempts[0]?.state).toBe("passed");
    expect(pipeline).toMatchObject({ state: "completed", lastPassedCommit: fixHead });

    const { publicationCheck } = pipelineCheckFields(pipeline);
    if (publication === "internal") {
      expect(git.order.some(action => action.startsWith("push"))).toBe(false);
      expect(git.remote()).toBeNull();
      expect(publicationCheck).toBeUndefined();
    } else {
      expect(git.remote()).toBe(fixHead);
      expect(publicationCheck).toMatchObject({
        state: "settled", sha: fixHead, result: { ok: true, remote: "published", sha: fixHead },
      });
    }
  }, 30_000);
}
