import { cliAt, expect, fixture, path, processTest, writeFileSync } from "./local-gate-tests.fixture";

processTest.each([false, true])("Actions annotations from sibling checkouts retain changed messages (changed: %s)", changed => {
  const script = (message: string) => `import { describe, test } from "bun:test";
test("anchor", () => {});
describe("load", () => { throw new Error("${message}"); });
`;
  const f = fixture(script("offline"));
  f.env.GITHUB_ACTIONS = "true";
  f.env.GITHUB_WORKSPACE = path.join(f.scratch, "workspace");
  writeFileSync(path.join(f.dir, "example.test.ts"), "// inserted\n" + script(changed ? "changed" : "offline"));
  const result = cliAt(f, f.base);
  expect(result.stdout, result.stderr).toContain(`${changed ? "NEW" : "PRE-EXISTING"} example.test.ts: <between-tests error>`);
  expect(result.status).toBe(changed ? 1 : 0);
});

processTest.each(["insertion", "branch", "message"] as const)("between-tests CLI classifies a source insertion, separate branch or multiline message (%s)", change => {
  const program = `import { basename } from "node:path";
import { describe, test } from "bun:test";
test("anchor", () => {});
const base = basename(process.cwd()) === "baseline";
const branch = base ? 1 : ${change === "branch" ? 2 : 1};
const detail = base ? 12 : ${change === "message" ? 21 : 12};
function read(n, offset) {
  if (n === 1) {
    throw new Error("invalid record\\n  at offset 0:" + offset + ":56");
  }
  if (n === 2) {
    throw new Error("invalid record\\n  at offset 0:" + offset + ":56");
  }
}
describe("load", () => read(branch, detail));`;
  const f = fixture(program);
  if (change === "insertion") writeFileSync(path.join(f.dir, "example.test.ts"), "// inserted above read\n" + program);
  const result = cliAt(f, f.base);
  const moved = change === "insertion";
  expect(result.stdout, result.stderr).toContain(`${moved ? "PRE-EXISTING" : "NEW"} example.test.ts: <between-tests error> error: invalid record`);
  expect(result.status).toBe(moved ? 0 : 1);
});

processTest.each(["replacement", "insertion", "message"] as const)("between-tests CLI resolves a throw and caller at the same line in different files (%s)", change => {
  const f = fixture(`import { describe, test } from "bun:test";
import { read } from "./read";
test("anchor", () => {});

function getData() { read(); }
describe("load", () => getData());`);
  const reader = path.join(f.dir, "read.ts");
  const detail = change === "message"
    ? ' + "\\n      at read (" + import.meta.path + ":" + (process.cwd().endsWith("baseline") ? 4 : 5) + ":22)"'
    : "";
  const source = `export function read() {
  const old = "failure"${detail};
  const alt = "failure";
  throw new Error(old);
}`;
  const shifted = "// inserted\n" + source;
  writeFileSync(reader, change === "replacement" ? shifted : source);
  f.git("add", "read.ts");
  f.git("commit", "-m", "Add reader");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(reader, change === "replacement" ? shifted.replace("Error(old)", "Error(alt)") : shifted);
  const result = cliAt(f, base);
  const moved = change === "insertion";
  expect(result.stdout, result.stderr).toContain(`${moved ? "PRE-EXISTING" : "NEW"} example.test.ts: <between-tests error> error: failure`);
  expect(result.status).toBe(moved ? 0 : 1);
});

processTest.each([
  { change: "insertion", depth: 2 },
  { change: "insertion", depth: 1 },
  { change: "message", depth: 2 },
  { change: "message", depth: 0 },
] as const)("between-tests CLI maps recursive frames at one shifted location (%j)", ({ change, depth }) => {
  const f = fixture(`import { describe, test } from "bun:test";
import { read } from "./read";
test("anchor", () => {});
describe("load", () => { read(${depth}); });`);
  const reader = path.join(f.dir, "read.ts");
  const detail = change === "message"
    ? ' + "\\n      at read (" + import.meta.path + ":" + (process.cwd().endsWith("baseline") ? 2 : 3) + ":57)"'
    : "";
  const source = `export function read(n) {
  if (n) return 1 + read(n-1); throw new Error("failure"${detail});
}`;
  writeFileSync(reader, source);
  f.git("add", "read.ts");
  f.git("commit", "-m", "Add recursive reader");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(reader, "// inserted\n" + source);
  const result = cliAt(f, base);
  const moved = change === "insertion";
  expect(result.stdout, result.stderr).toContain(`${moved ? "PRE-EXISTING" : "NEW"} example.test.ts: <between-tests error> error: failure`);
  expect(result.status).toBe(moved ? 0 : 1);
});

processTest.each(["replacement", "insertion"] as const)("between-tests CLI blocks a duplicated source excerpt (%s)", change => {
  const shared = `export function load() {
  // Both files print the same excerpt.
  const old = "failure";
  const alt = "failure";
  // Resolve the message at the throw site.
  throw new Error(next() || alt);
}`;
  const caller = `import { describe, test } from "bun:test";
import { load as next } from "./load";
${shared}
test("anchor", () => {});
describe("load", () => load());`;
  const f = fixture(caller);
  const reader = path.join(f.dir, "load.ts");
  const source = `function next() { return ""; }

${shared}`;
  const shifted = "// inserted\n" + source;
  writeFileSync(reader, change === "replacement" ? shifted.replace("next() || alt", "next() || old") : source);
  f.git("add", "load.ts");
  f.git("commit", "-m", "Add loader");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "example.test.ts"), "// inserted\n" + caller);
  writeFileSync(reader, shifted);
  const result = cliAt(f, base);
  // Even a pure insertion must block when the excerpt cannot identify the throw.
  expect(result.stdout, result.stderr).toContain("NEW example.test.ts: <between-tests error> error: failure");
  expect(result.status).toBe(1);
});
