import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { judgeNativeDelivery, NATIVE_DELIVERY_CONDITIONS, NATIVE_DELIVERY_TEST, readOutcomes, SHARDS, type CaseOutcome } from "./verify-claude-native-delivery";

const cases = [...new Set(NATIVE_DELIVERY_CONDITIONS.flatMap(row => row.cases))];
const green = () => new Map<string, CaseOutcome>(cases.map(name => [name, "passed"]));

test("a release is proven only when every case of every condition ran and passed", () => {
  expect(judgeNativeDelivery(green())).toMatchObject({ proven: true, failed: [] });
  for (const name of cases) {
    for (const outcome of ["failed", "skipped", null] as const) {
      const outcomes = green();
      if (outcome) outcomes.set(name, outcome); else outcomes.delete(name);
      const verdict = judgeNativeDelivery(outcomes);
      expect(verdict.proven).toBe(false);
      const expected = NATIVE_DELIVERY_CONDITIONS.filter(row => row.cases.includes(name)).map(row => row.condition);
      expect(verdict.conditions.filter(row => !row.proven).map(row => row.condition)).toEqual(expected);
    }
  }
  expect(judgeNativeDelivery(new Map()).conditions.some(row => row.proven)).toBe(false);
  // A failure outside the listed cases still refuses the release.
  expect(judgeNativeDelivery(green().set("another case", "failed"))).toMatchObject({ proven: false, failed: ["another case"] });
});

test("the report reader separates outcomes and keeps the worst one of a repeated name", () => {
  const outcomes = readOutcomes(`<testsuites><testsuite name="file">
    <testcase name="green &quot;quoted&quot; &amp; {1&gt;0}" classname="a" time="1" />
    <testcase name="red" time="1"><failure type="AssertionError" /></testcase>
    <testcase name="left out" time="0"><skipped /></testcase>
    <testcase name="twice" time="1"><failure type="AssertionError" /></testcase>
    <testcase name="twice" time="1" />
  </testsuite></testsuites>`);
  expect([...outcomes]).toEqual([['green "quoted" & {1>0}', "passed"], ["red", "failed"], ["left out", "skipped"], ["twice", "failed"]]);
});

test("each case runs in exactly one part, and Bun reports the names the conditions list", async () => {
  // Without a CLI binary Bun still registers every installed-CLI case, as skipped.
  const directory = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "native-names-"));
  try {
    const report = path.join(directory, "result.xml");
    const env = { ...process.env };
    delete env.LLV_CLAUDE_BINARY;
    const child = Bun.spawn([process.execPath, "test", `./${NATIVE_DELIVERY_TEST}`, "-t", "^installed Claude|^installed CLI|^combined B/C|^native Viewer|^idle contained",
      "--reporter=junit", "--reporter-outfile", report], { cwd: path.resolve(import.meta.dir, ".."), env, stdout: "ignore", stderr: "ignore" });
    await child.exited;
    const names = [...readOutcomes(fs.readFileSync(report, "utf8")).keys()];
    expect(cases.filter(name => !names.includes(name))).toEqual([]);
    for (const name of names) expect({ name, parts: SHARDS.filter(shard => new RegExp(shard).test(name)).length }).toEqual({ name, parts: 1 });
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}, 60_000);
