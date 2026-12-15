import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { candidateOf, git } from "./merge-batch";
import { batchView, cleanupBatchFixtures, isBatchMerge, isolateBatchGateLocks, landingFixture, restartBatch, unchangedCulprit } from "./merge-batch.fixture";

afterEach(cleanupBatchFixtures);
let restoreGateLocks: () => void;
beforeAll(() => { restoreGateLocks = isolateBatchGateLocks(); });
afterAll(() => restoreGateLocks());

for (let seed = 1; seed <= 12; seed++) {
  test(`random event sequences merge only a current reviewed membership with a green tip (seed ${seed})`, async () => {
    let randomState = seed;
    const random = () => { randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0; return randomState; };
    const events: ("culprit" | "main" | "head" | "none")[] = ["culprit", "main", "head", "main", "none", "none"];
    for (let index = events.length - 1; index > 0; index--) {
      const other = random() % (index + 1);
      [events[index], events[other]] = [events[other]!, events[index]!];
    }
    let failureFound = false, mainMoves = 0, headMoves = 0, greenTip = "", publications = 0;
    const f = landingFixture();
    const healthy = f.addPr(12, "healthy.txt", "healthy");
    const moving = f.addPr(13, "moving.txt", "moving");
    const bad = f.addPr(14, "bad.txt", "bad");
    const gh = async (args: string[]): Promise<string> => {
      if (args[0] === "pr" && args[1] === "view" && args[2] === "99" && args[4]?.includes("statusCheckRollup")) {
        const state = f.batch.read();
        const next = events.shift();
        if (next === "main") {
          f.seed(`advance-${++mainMoves}.txt`, "main advanced");
          return batchView(f, "SUCCESS", "BEHIND");
        }
        if (next === "head") {
          f.views.get(13)!.headRefOid = f.base;
          headMoves++;
          return batchView(f, "SUCCESS", "BEHIND");
        }
        if (next === "culprit") {
          failureFound = true;
          f.views.get(14)!.statusCheckRollup = [{ name: "privacy", status: "COMPLETED", conclusion: "FAILURE" }];
        }
        if (failureFound && state.rows[2]!.status === "clean") return batchView(f, "FAILURE");
        if (events.length) return batchView(f, "");
        greenTip = state.tip;
        return batchView(f);
      }
      if (isBatchMerge(args) || (args[0] === "pr" && ["create", "edit"].includes(args[1]!))) {
        const state = f.batch.read(), published = candidateOf(state);
        expect(state.gated).toBeNull();
        expect(published.main).toBe(git(f.repo, ["ls-remote", "origin", "refs/heads/main"]).split(/\s/)[0]!);
        for (const pr of published.prs) expect(f.views.get(pr.number)!.headRefOid).toBe(pr.head);
        expect(git(f.repo, ["ls-remote", "origin", `refs/heads/${state.branch}`]).split(/\s/)[0]).toBe(state.tip);
        if (isBatchMerge(args)) expect(args).toContain(`sha=${greenTip}`);
        publications++;
      }
      return f.batch.gh(args);
    };
    const batch = restartBatch(f, gh);
    await batch.build(`12@${healthy},13@${moving},14@${bad}`);
    const state = await batch.land();
    expect(events).toEqual([]);
    expect(state.rows.map(row => row.status)).toEqual(["merged", "head-moved", "culprit"]);
    unchangedCulprit(f, 14, bad);
    expect(failureFound).toBeTrue();
    expect(mainMoves).toBe(2);
    expect(headMoves).toBe(1);
    expect(publications).toBeGreaterThanOrEqual(2);
  }, 30_000);
}
