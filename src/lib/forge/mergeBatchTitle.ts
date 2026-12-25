/*
 * The merge batch's own pull request (`scripts/merge-batch.ts`): its head
 * branch and its title are a contract. The batch merges one PR and closes the
 * originals it carried, so a closed PR counts as landed only through the
 * merged batch whose title names its number (docs/design/done-section.md
 * §2.1). Both sides read this module, so the format cannot drift apart.
 */

export const MERGE_BATCH_BRANCH_PREFIX = "merge-batch/";
export const BATCH_BRANCH_PREFIX = "batch/";

const TITLE_PREFIX = "Merge batch: ";
const RUN_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Generated merger branches as stored in run state, without refs/heads/. */
export function isMergeBatchRunBranch(branch: unknown): branch is string {
  return typeof branch === "string"
    && (branch.startsWith(BATCH_BRANCH_PREFIX) || branch.startsWith(MERGE_BATCH_BRANCH_PREFIX))
    && RUN_ID.test(branch.slice(branch.indexOf("/") + 1));
}

export function isMergeBatchHead(headRefName: string): boolean {
  // Historical receipts also refer to named merge-batch heads.
  return headRefName.startsWith(MERGE_BATCH_BRANCH_PREFIX) || isMergeBatchRunBranch(headRefName);
}

/** `Merge batch: #2699, #2708`. */
export function mergeBatchTitle(numbers: readonly number[]): string {
  return `${TITLE_PREFIX}${numbers.map((number) => `#${number}`).join(", ")}`;
}

/** The numbers a batch title names, in its order; empty for any other title. */
export function parseMergeBatchTitle(title: string | null | undefined): number[] {
  if (typeof title !== "string" || !title.startsWith(TITLE_PREFIX)) return [];
  const numbers: number[] = [];
  for (const part of title.slice(TITLE_PREFIX.length).split(",")) {
    const match = /^\s*#(\d{1,9})\s*$/.exec(part);
    if (!match) return [];
    numbers.push(Number(match[1]));
  }
  return numbers;
}
