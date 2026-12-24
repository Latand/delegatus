import { expect, test } from "bun:test";
import { DEADLINE_RETRY_PUBLICATION_PUSH_MS, DEFAULT_PUBLICATION_PUSH_MS, PIPELINE_PUBLICATION_PUSH_MS, RUNTIME_PUBLICATION_PUSH_MS,
  PUBLICATION_PACK_MARGIN_MS, publicationHookDeadline, publicationPushBudgetMs } from "./gateBudget";

const minutes = (count: number) => count * 60_000;

test("the path values stay a floor under the plan's needs", () => {
  for (const [file, floor] of [["docs/change.md", DEFAULT_PUBLICATION_PUSH_MS], ["src/lib/pipelines/git.ts", PIPELINE_PUBLICATION_PUSH_MS],
    ["Dockerfile", RUNTIME_PUBLICATION_PUSH_MS]] as const) {
    expect(publicationPushBudgetMs([file])).toBe(floor);
    expect(publicationPushBudgetMs([file], false, minutes(3))).toBe(floor);
    expect(publicationPushBudgetMs([file], false, minutes(37))).toBe(minutes(37));
  }
  expect(publicationPushBudgetMs(null, false, minutes(3))).toBe(RUNTIME_PUBLICATION_PUSH_MS);
});

test("no plan passes the cap, and a retry after a missed deadline gets it", () => {
  expect(publicationPushBudgetMs(["src/a.ts"], false, minutes(400))).toBe(DEADLINE_RETRY_PUBLICATION_PUSH_MS);
  for (const needed of [0, minutes(3), minutes(400)]) {
    expect(publicationPushBudgetMs(["docs/change.md"], true, needed)).toBe(DEADLINE_RETRY_PUBLICATION_PUSH_MS);
  }
  expect(publicationHookDeadline(DEADLINE_RETRY_PUBLICATION_PUSH_MS, 0)).toBe(minutes(45) - PUBLICATION_PACK_MARGIN_MS);
});
