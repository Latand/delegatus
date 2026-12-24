import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { commandRunner, git } from "./merge-batch";
import { cleanupBatchFixtures, fixtureRoot, isolateBatchGateLocks, isBatchMerge, landingFixture, restartBatch } from "./merge-batch.fixture";

afterEach(cleanupBatchFixtures);
let restoreGateLocks: () => void;
beforeAll(() => { restoreGateLocks = isolateBatchGateLocks(); });
afterAll(() => restoreGateLocks());

const reference = { number: 99, url: "https://github.com/example/fixture/pull/99" };

async function candidate() {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "healthy");
  const built = await f.batch.build(`12@${head}`);
  return { f, built };
}

test("successful gh output excludes stderr while failures retain diagnostics", async () => {
  const root = fixtureRoot("batch-cli-");
  writeFileSync(join(root, "gh"), `#!/bin/sh
echo warning >&2
echo "${reference.url}"
exit "$1"
`, { mode: 0o700 });
  const run = (code: number) => commandRunner(root, ["gh", String(code)], { ...process.env, PATH: root });
  expect(await run(0)).toEqual({ code: 0, output: reference.url + "\n" });
  expect((await run(1)).output).toContain("warning");
});

test("the fixture commits with its own Git identity and gives the caller's back", async () => {
  const keys = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];
  const identity = () => keys.map(key => process.env[key]);
  const previous = identity();
  const owner = ["142857+fixture-owner", "users.noreply.github.com"].join("@");
  // One variable stays unset, so cleanup must restore absence as well as values.
  const caller = ["Fixture Owner", owner, undefined, owner];
  const assign = (values: (string | undefined)[]) => keys.forEach((key, index) => {
    if (values[index] === undefined) delete process.env[key];
    else process.env[key] = values[index];
  });
  try {
    assign(caller);
    const { f, built } = await candidate();
    expect(git(f.repo, ["log", "-1", "--format=%an <%ae> %cn <%ce>", built.tip]))
      .toBe("Tool <noreply@example.test> Tool <noreply@example.test>");
    cleanupBatchFixtures();
    expect(identity()).toEqual(caller);
  } finally {
    cleanupBatchFixtures();
    assign(previous);
  }
});

test("land saves the canonical PR before polling even with diagnostics around the create URL", async () => {
  const { f } = await candidate();
  const batch = restartBatch(f, async args => {
    if (args[1] === "view" && args[2] === "99") expect(restartBatch(f).read().batch).toEqual(reference);
    const output = await f.batch.gh(args);
    return args[1] === "create" ? `warning: diagnostic\n${output.replace("example", "Example")}\r\nnotice\n` : output;
  });
  expect((await batch.land()).landed).toBeTrue();
  expect(restartBatch(f).read().batch).toEqual(reference);
  expect(f.calls.filter(isBatchMerge)).toHaveLength(1);
});

test.each([
  "99", "https://example.invalid/example/fixture/pull/99", "https://github.com/example/other/pull/99",
  reference.url + "/files", reference.url + "99999999999999999", reference.url + "\n" + reference.url + "1",
])("refuse an invalid or ambiguous create result %s", async output => {
  const { f } = await candidate();
  const batch = restartBatch(f, async args => args[1] === "create" ? output : f.batch.gh(args));
  await expect(batch.land()).rejects.toThrow("Invalid batch PR URL");
  expect(batch.read().batch).toBeNull();
  expect(f.calls.some(isBatchMerge)).toBeFalse();
});

test("resume recovers a created PR after a lost response and refuses mismatched lookup data", async () => {
  const { f, built } = await candidate();
  const interrupted = restartBatch(f, async args => {
    const output = await f.batch.gh(args);
    if (args[1] === "create") throw new Error("response lost");
    return output;
  });
  await expect(interrupted.land()).rejects.toThrow("response lost");
  expect(interrupted.read()).toMatchObject({ published: built.tip, batch: null });
  const pr = { ...reference, state: "OPEN", baseRefName: "main", headRefName: built.branch,
    headRefOid: built.tip, isCrossRepository: false };
  const resume = (rows: unknown[]) => restartBatch(f, async args => {
    if (args[0] !== "pr" || args[1] !== "list") return f.batch.gh(args);
    expect(args[args.indexOf("--head") + 1]).toBe(built.branch);
    return JSON.stringify(rows);
  });
  for (const rows of [[{ ...pr, number: 98 }], [{ ...pr, headRefOid: built.base }],
    [{ ...pr, isCrossRepository: true }], [pr, pr]]) {
    await expect(resume(rows).land()).rejects.toThrow("Cannot verify existing batch PR");
    expect(interrupted.read().batch).toBeNull();
  }
  expect((await resume([pr]).land()).landed).toBeTrue();
  expect(restartBatch(f).read().batch).toEqual(reference);
  expect(f.calls.filter(args => args[1] === "create")).toHaveLength(1);
}, 20000);

test("resume creates once when the previous attempt stopped before opening the PR", async () => {
  const { f } = await candidate();
  const interrupted = restartBatch(f, async args => {
    if (args[1] === "create") throw new Error("offline");
    return f.batch.gh(args);
  });
  await expect(interrupted.land()).rejects.toThrow("offline");
  const resumed = restartBatch(f, async args => args[1] === "list" ? "[]" : f.batch.gh(args));
  expect((await resumed.land()).landed).toBeTrue();
  expect(resumed.read().batch).toEqual(reference);
  expect(f.calls.filter(args => args[1] === "create")).toHaveLength(1);
});
