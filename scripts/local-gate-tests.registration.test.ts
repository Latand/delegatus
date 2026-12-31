import { cliAt, expect, fixture, mkdirSync, path, processTest, root, source, spawnSync, writeFileSync } from "./local-gate-tests.fixture";

processTest("swapped outcomes for duplicate names remain a blocking regression", () => {
  const f = fixture(source(true));
  const duplicateSource = (firstFails: boolean, secondFails: boolean) => `import { test, expect } from "bun:test";
test("same name", () => expect(${!firstFails}).toBe(true));
test("same name", () => expect(${!secondFails}).toBe(true));`;
  writeFileSync(path.join(f.dir, "example.test.ts"), duplicateSource(true, false));
  f.git("add", "example.test.ts"); f.git("commit", "-m", "duplicate outcome baseline");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "example.test.ts"), duplicateSource(false, true));
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status, cli.stdout + cli.stderr).toBe(1);
  expect(cli.stdout).toContain("NEW example.test.ts: same name");
  expect(cli.stdout).not.toContain("PRE-EXISTING example.test.ts: same name");
});
processTest("an unchanged parameterized table uses its row ordinal to catch a changed failing row", () => {
  const f = fixture(`import { test, expect } from "bun:test";
import cases from "./cases";
test.each(cases)("endpoint ready", ({ online }) => expect(online).toBe(true));`);
  mkdirSync(path.join(f.dir, "cases"));
  writeFileSync(path.join(f.dir, "cases/index.ts"), `export default [{ online: false }, { online: true }];`);
  f.git("add", "cases/index.ts"); f.git("commit", "-m", "base fixture");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "cases/index.ts"), `export default [{ online: true }, { online: false }];`);
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status, cli.stdout + cli.stderr).toBe(1);
  expect(cli.stdout).toContain("NEW example.test.ts: endpoint ready");
  expect(cli.stdout).not.toContain("PRE-EXISTING example.test.ts: endpoint ready");
});
processTest.each(["inline callback", "nested local rows", "path alias rows"] as const)("reordered %s refuse a row-level allowance", variant => {
  const alias = variant === "path alias rows";
  const nested = variant === "nested local rows";
  const sourceFor = (rows: string[]) => `import { test, expect, describe } from "bun:test";
${alias ? 'import cases from "@/cases";' : ""}
describe("outer", () => {
  ${nested ? `const cases = ${JSON.stringify(rows)};` : ""}
  test.each(${alias ? "cases" : nested ? "cases" : JSON.stringify(rows)})("endpoint ready", row => {
    if (row === ${JSON.stringify(rows[0])}) throw new Error("row unavailable");
    expect(row).toBe("healthy");
  });
});`;
  const f = fixture(sourceFor(["broken", "healthy"]));
  if (alias) {
    mkdirSync(path.join(f.dir, "cases"));
    writeFileSync(path.join(f.dir, "cases/index.ts"), 'export default ["broken", "healthy"];');
    writeFileSync(path.join(f.dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["*" ] } } }));
    f.git("add", "cases/index.ts", "tsconfig.json"); f.git("commit", "-m", "add aliased row fixture");
  }
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "example.test.ts"), sourceFor(["healthy", "broken"]));
  if (alias) writeFileSync(path.join(f.dir, "cases/index.ts"), 'export default ["healthy", "broken"];');
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status, cli.stdout + cli.stderr).toBe(1);
  expect(cli.stdout).toContain("NEW example.test.ts: outer > endpoint ready");
  expect(cli.stdout).not.toContain("PRE-EXISTING example.test.ts: outer > endpoint ready");
});
processTest("an unchanged nested row registration still matches after a harmless edit", () => {
  const f = fixture(`import { test, expect, describe } from "bun:test";
describe("outer", () => {
  const rows = ["broken", "healthy"];
  test.each(rows)("endpoint ready", row => { if (row === "broken") throw new Error("offline"); expect(row).toBe("healthy"); });
});`);
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "example.test.ts"), `import { test, expect, describe } from "bun:test";
import { harmless } from "./unrelated";
describe("outer", () => {
  const rows = ["broken", "healthy"];
  test.each(rows)("endpoint ready", row => { if (row === "broken") throw new Error("offline"); expect(row).toBe("healthy"); });
  test("unrelated", () => expect(harmless).toBe(true));
});`);
  writeFileSync(path.join(f.dir, "unrelated.ts"), "export const harmless = true;");
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status, cli.stdout + cli.stderr).toBe(0);
  expect(cli.stdout).toContain("PRE-EXISTING example.test.ts: outer > endpoint ready");
  expect(cli.stdout).not.toContain("NEW example.test.ts: outer > endpoint ready");
});
processTest("a changed parameterized callback cannot inherit the old row failure", () => {
  const f = fixture(`import { test, expect } from "bun:test";
const rows = ["broken", "healthy"];
test.each(rows)("endpoint ready", row => { if (row === "broken") throw new Error("offline"); expect(row).toBe("healthy"); });`);
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "example.test.ts"), `import { test, expect } from "bun:test";
const rows = ["broken", "healthy"];
test.each(rows)("endpoint ready", row => { if (row === "broken") throw new Error("changed callback"); expect(row).toBe("healthy"); });`);
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status, cli.stdout + cli.stderr).toBe(1);
  expect(cli.stdout).toContain("NEW example.test.ts: endpoint ready");
  expect(cli.stdout).not.toContain("PRE-EXISTING example.test.ts: endpoint ready");
});
processTest("a new unrelated relative import does not alter duplicate registration matching", () => {
  const f = fixture(`import { test, expect } from "bun:test";
test("shared", () => expect(false).toBe(true));
test("shared", () => expect(true).toBe(true));`);
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "extra.ts"), "export const value = true;");
  writeFileSync(path.join(f.dir, "example.test.ts"), `import { test, expect } from "bun:test";
import { value } from "./extra";
test("shared", () => expect(false).toBe(true));
test("shared", () => expect(true).toBe(true));
test("new passing case", () => expect(value).toBe(true));`);
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status, cli.stdout + cli.stderr).toBe(0);
  expect(cli.stdout).toContain("PRE-EXISTING example.test.ts: shared");
  expect(cli.stdout).not.toContain("NEW example.test.ts: shared");
});
processTest("duplicate registrations keep their match across comments and an unrelated passing test", () => {
  const f = fixture(`import { test, expect } from "bun:test";
import cases from "./cases";
test.each(cases)("endpoint ready", ({ online }) => expect(online).toBe(true));`);
  mkdirSync(path.join(f.dir, "cases"));
  writeFileSync(path.join(f.dir, "cases/index.ts"), `export default [{ online: false }, { online: true }];`);
  f.git("add", "cases/index.ts"); f.git("commit", "-m", "base fixture");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "example.test.ts"), `import { test, expect } from "bun:test";
import cases from "./cases";
/* a harmless note
   about the test */
test.each(cases)("endpoint ready", ({ online }) => expect(online).toBe(true));
test("unrelated passing test", () => expect(true).toBe(true));`);
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status, cli.stdout + cli.stderr).toBe(0);
  expect(cli.stdout).toContain("PRE-EXISTING example.test.ts: endpoint ready");
  expect(cli.stdout).not.toContain("NEW example.test.ts: endpoint ready");
});
processTest("comment-shaped template contents stay in the row mapping when reordered", () => {
  const sourceFor = (rows: string[]) => `import { test, expect } from "bun:test";
const cases = \`${rows.join("\\n")}\`.split("\\n");
test.each(cases)("template row", row => expect(row).toBe("// secondary"));`;
  const f = fixture(sourceFor(["// primary", "// secondary"]));
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "example.test.ts"), sourceFor(["// secondary", "// primary"]));
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status, cli.stdout + cli.stderr).toBe(1);
  expect(cli.stdout).toContain("NEW example.test.ts: template row");
  expect(cli.stdout).not.toContain("PRE-EXISTING example.test.ts: template row");
});

const rowRegistration = (binding: string, callback = "row => expect(row).toBe('healthy')") =>
  `import { test, expect } from "bun:test";
${binding}
test.each(rows)("endpoint ready", ${callback});`;

function rowComparison(f: ReturnType<typeof fixture>, base: string, added: number, existing: number) {
  const result = cliAt(f, base);
  expect(result.status, result.stdout + result.stderr).toBe(added ? 1 : 0);
  expect(result.stdout).toContain(`${added} new failures, ${existing} pre-existing failures`);
  expect(result.stdout.match(/^NEW example\.test\.ts: endpoint ready/gm) ?? []).toHaveLength(added);
  expect(result.stdout.match(/^PRE-EXISTING example\.test\.ts: endpoint ready/gm) ?? []).toHaveLength(existing);
  expect(result.stdout).not.toContain("paired whole-file confirmation");
}

processTest("registration evidence: all-failing table needs stable inputs", () => {
  const f = fixture(rowRegistration('const rows = ["broken", "offline"];'));
  rowComparison(f, f.base, 0, 2);
  writeFileSync(path.join(f.dir, "example.test.ts"), rowRegistration('const rows = ["replaced", "offline"];'));
  rowComparison(f, f.base, 2, 0);
});

processTest("registration evidence: retargeted named row import", () => {
  const f = fixture(rowRegistration('import { oldRows as rows } from "./rows";'));
  writeFileSync(path.join(f.dir, "rows.ts"), 'export const oldRows = ["broken", "healthy"], nextRows = ["replaced", "healthy"];');
  f.git("add", "rows.ts"); f.git("commit", "-m", "Add named row tables");
  const base = f.git("rev-parse", "HEAD");
  rowComparison(f, base, 0, 1);
  writeFileSync(path.join(f.dir, "example.test.ts"), rowRegistration('import { nextRows as rows } from "./rows";'));
  rowComparison(f, base, 1, 0);
});

processTest("registration evidence: transitive TypeScript alias", () => {
  const f = fixture(rowRegistration('import { rows } from "./barrel";'));
  writeFileSync(path.join(f.dir, "barrel.ts"), 'export { cases as rows } from "@/cases";');
  writeFileSync(path.join(f.dir, "cases.ts"), 'export const cases = ["broken", "healthy"];');
  writeFileSync(path.join(f.dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { paths: { "@/*": ["./*"] } } }));
  f.git("add", "barrel.ts", "cases.ts", "tsconfig.json"); f.git("commit", "-m", "Add aliased row export");
  const base = f.git("rev-parse", "HEAD");
  rowComparison(f, base, 0, 1);
  writeFileSync(path.join(f.dir, "cases.ts"), 'export const cases = ["replaced", "healthy"];');
  rowComparison(f, base, 1, 0);
});

processTest("registration evidence: destructured local row binding", () => {
  const f = fixture(rowRegistration('const input = { rows: ["broken", "healthy"] }; const { rows } = input;'));
  rowComparison(f, f.base, 0, 1);
  writeFileSync(path.join(f.dir, "example.test.ts"), rowRegistration('const input = { rows: ["replaced", "healthy"] }; const { rows } = input;'));
  rowComparison(f, f.base, 1, 0);
});

processTest("registration evidence: standalone and trailing comments", () => {
  const source = rowRegistration('const rows = ["broken", "healthy"];');
  const f = fixture(source);
  for (const edited of [source.replace("test.each", "// fixture note\ntest.each"), `${source} // fixture note`]) {
    writeFileSync(path.join(f.dir, "example.test.ts"), edited);
    rowComparison(f, f.base, 0, 1);
  }
});

processTest("registration evidence: callback parameter shadows an unrelated import", () => {
  for (const [parameter, imported] of [["value", "value"], ["row", "value"]] as const) {
    const source = rowRegistration(`import { ${imported} } from "./unrelated";\nconst rows = ["broken", "healthy"];`,
      `${parameter} => expect(${parameter}).toBe('healthy')`);
    const f = fixture(source);
    const unrelated = path.join(f.dir, "unrelated.ts");
    writeFileSync(unrelated, "export const value = 1;");
    f.git("add", "unrelated.ts"); f.git("commit", "-m", "Add unrelated import");
    const base = f.git("rev-parse", "HEAD");
    writeFileSync(unrelated, "export const value = 2;");
    rowComparison(f, base, 0, 1);
  }
});

processTest("registration evidence: selected row export excludes unused exports", () => {
  const f = fixture(rowRegistration('import { rows } from "./rows";'));
  const rows = path.join(f.dir, "rows.ts");
  writeFileSync(rows, 'const first = "broken"; export const rows = [first, "healthy"], unused = 1;');
  f.git("add", "rows.ts"); f.git("commit", "-m", "Add used and unused exports");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(rows, 'const first = "broken"; export const rows = [first, "healthy"], unused = 2;');
  rowComparison(f, base, 0, 1);
  writeFileSync(rows, 'const first = "replaced"; export const rows = [first, "healthy"], unused = 2;');
  rowComparison(f, base, 1, 0);
});
