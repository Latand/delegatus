import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectPullRequestText } from "../src/lib/pipelines/stagePullRequest";
import { checkEnvironment } from "./gate-cache";
import { formatPrivacyReport, sensitiveClasses, transcriptGuidance } from "./privacy-publication-gate";
import { runPrivacyTestProcess } from "./privacy-test-process";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const gate = join(import.meta.dir, "privacy-publication-gate.ts");

// Joined here so that this file never opens a line with a role and a colon.
const user = ["us", "er"].join("");
const assistant = ["assis", "tant"].join("");
const prompt = ["pro", "mpt"].join("");
const transcript = ["trans", "cript"].join("");
const spoken = `${user}: please open the synthetic file`;

function repository() {
  const root = mkdtempSync(join(tmpdir(), "privacy-source-")); roots.push(root);
  const repo = join(root, "repo"); mkdirSync(repo);
  const env = checkEnvironment(process.env);
  for (const key of Object.keys(env)) if (key.startsWith("GIT_") || key.startsWith("LLV_PRIVACY_")) delete env[key];
  for (const [key, name] of [["HOME", "home"], ["XDG_CONFIG_HOME", "config"], ["TMPDIR", "tmp"], ["LLV_STATE_DIR", "state"], ["LLV_GATE_LOCK_DIR", "lock"]]) {
    env[key] = join(root, name); mkdirSync(env[key]!);
  }
  Object.assign(env, { LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: "", GIT_AUTHOR_NAME: "Synthetic", GIT_COMMITTER_NAME: "Synthetic",
    GIT_AUTHOR_EMAIL: "noreply@fixture.invalid", GIT_COMMITTER_EMAIL: "noreply@fixture.invalid",
    GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z" });
  const git = (...args: string[]) => {
    const result = Bun.spawnSync({ cmd: ["git", "-c", "core.hooksPath=/dev/null", ...args], cwd: repo, env, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  git("init", "--quiet", "-b", "main");
  const write = (name: string, text: string | Buffer) => writeFileSync(join(repo, name), text);
  const commit = (message = "Synthetic change") => { git("add", "-A"); git("commit", "--quiet", "--allow-empty", "-m", message); return git("rev-parse", "HEAD"); };
  const scan = async (...args: string[]) => {
    const result = await runPrivacyTestProcess({
      cmd: [process.execPath, gate, "--repository", repo, ...args],
      env, cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
    });
    return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };
  return { repo, git, write, commit, scan };
}

type Scan = { exitCode: number | null; stdout: string; stderr: string };

function expectPass(result: Scan) {
  expect(result).toEqual({ exitCode: 0, stdout: "PRIVACY GATE: PASS\n", stderr: "" });
}

/** A refusal exits 1 and prints its count, located digests, the rule and the
    remedy. Every allowed line is spelled out, so any repeated text fails. */
function expectRefusal(result: Scan, count = 1) {
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toBe("");
  const heading = `PRIVACY GATE: FAIL\ntranscript_content: ${count}\n`;
  const ending = `${transcriptGuidance}\n`;
  expect(result.stdout).toStartWith(heading);
  expect(result.stdout).toEndWith(ending);
  const notices = result.stdout.slice(heading.length, -ending.length);
  expect(notices).toMatch(/^(?:(?:(?:commit_content: [0-9a-f]{12} )?file-sha256:[0-9a-f]{64}(?::\d+)?|commit_message: [0-9a-f]{12} message) transcript_content\n)*$/);
}

/** One added file, through the added-lines scan. */
async function scanAdded(name: string, contents: string) {
  const fixture = repository();
  const base = fixture.commit();
  fixture.write(name, contents);
  fixture.commit();
  return fixture.scan("--base", base, "--added-lines");
}

/** The whole-file scan, as CI runs it over each changed path. */
async function scanFile(name: string, contents: string | Buffer) {
  const fixture = repository();
  fixture.write(name, contents);
  return fixture.scan("--paths", name);
}

const codeShapes: [string, string, string][] = [
  ["a property whose value is a call", "request.ts", `const request = {\n  ${prompt}: buildPrompt(task),\n};\n`],
  ["type members", "turn.ts", `type Turn = {\n  ${assistant}: string;\n  ${transcript}: Entry[];\n  ${user}: { id: string };\n};\n`],
  ["an interface and a class field", "draft.ts", `interface Seat {\n  ${user}: string;\n}\nclass Draft {\n  ${prompt}: string = "";\n}\n`],
  ["a parameter and a binding", "send.ts", `function send(\n  ${user}: Account,\n) {}\nconst {\n  ${prompt}: draft,\n} = request;\n`],
  ["computed and index keys", "table.ts", `const table = {\n  [${user}]: 1,\n};\ntype Index = {\n  [${prompt}: string]: number;\n};\n`],
  ["an underscored name", "private.ts", `class Draft {\n  _${prompt}: string = "";\n}\n`],
  ["a YAML-like role table in a fixture", "roles.fixture.ts", `export const labels = {\n  ${user}: "User",\n  ${assistant}: "Assistant",\n};\n`],
  ["a component beside markup", "Pane.tsx", `export const Pane = () => <Draft value={{\n  ${prompt}: text,\n}} />;\n`],
  ["a plain module", "options.mjs", `export default {\n  ${prompt}: "synthetic",\n};\n`],
  ["a CommonJS script", "options.cjs", `module.exports = {\n  ${user}: process.getuid(),\n};\n`],
  ["Python annotations", "turn.py", `class Turn:\n    ${user}: str\n    ${prompt}: str = ""\n\ndef send(\n    ${transcript}: list,\n):\n    pass\n`],
  ["a literal computed key", "literal.ts", `const request = {\n  [\`${prompt}\`]: buildPrompt(task),\n};\n`],
  ["a tuple member", "pair.ts", `type Pair = [\n  ${user}: string,\n  ${assistant}: string,\n];\n`],
  ["a Python dict and a body annotation", "table.py", `def send(\n    *,\n    ${user}: str = "",\n):\n    ${prompt}: str = "é"\n    return {\n        ${user}: 1,\n    }\n`],
  ["a Swift initializer call", "Send.swift", `import Foundation\nlet request = Request(\n    ${prompt}: buildPrompt(task),\n    ${user}: account?.name ?? "none"\n)\n`],
  ["Swift parameters", "Seat.swift", `struct Seat {\n    init(\n        ${user}: Account,\n        ${transcript}: [Entry] = []\n    ) { self.owner = ${user} }\n}\nlet box = Box<Seat>(\n    ${prompt}: { [weak self] value in value / 2 }\n)\n`],
  ["a Swift dictionary display", "Fields.swift", `let prompt = "ask"\nlet fields: [String: String] = [\n    ${prompt}: buildPrompt(task),\n]\nsend([\n    ${user}: [\n        ${assistant}: 1\n    ]\n])\n`],
  ["a Swift call after a comment that touches an operator", "Sum.swift", `let n = 1 +/* note */ reply(\n    ${user}: tryAgain,\n    ${assistant}: tryLater\n)\n`],
  ["Swift arguments of every complete form", "Reply.swift", `reply(\n    ${user}: 2 + 2 == 4,\n    ${assistant}: ready ? first! : other?.name ?? "none",\n    ${prompt}: -1,\n    ${transcript}: raw as? [String: Int]\n)\n`],
  ["TypeScript class fields", "chat.ts", `class Chat {\n${user}: hello\n${assistant}: goodbye\n}\n`],
];

describe("names written in code are not transcript lines", () => {
  test.each(codeShapes)("%s", async (_shape, name, source) => {
    expectPass(await scanFile(name, source));
    expectPass(await scanAdded(name, source));
  }, 20_000);

  test("a committed key passes the added-lines scan", async () => {
    const fixture = repository();
    fixture.write("request.ts", "const task = 1;\n\n\n\n\nconst request = {\n  task,\n};\n");
    const base = fixture.commit();
    fixture.write("request.ts", `const task = 1;\n\n\n\n\nconst request = {\n  task,\n  ${prompt}: buildPrompt(task),\n};\n`);
    fixture.commit();
    expectPass(await fixture.scan("--base", base, "--added-lines"));
  }, 20_000);
});

const transcripts: [string, string, string | Buffer][] = [
  ["a Markdown dialogue", "notes.md", `${spoken}\n${assistant}: opened\n`],
  ["a Markdown code fence", "guide.md", `\`\`\`ts\n${spoken}\n\`\`\`\n`],
  ["a plain text file", "body.txt", `${spoken}\n`],
  ["an unknown file type", "capture.log", `${spoken}\n`],
  ["a file with no extension", "capture", `${spoken}\n`],
  ["a YAML file, where a key and a spoken line are the same text", "capture.yml", `${spoken}\n`],
  ["a block comment", "note.ts", `/*\n${spoken}\n*/\nexport {};\n`],
  ["a documentation comment", "doc.ts", `/**\n * ${spoken}\n */\nexport const value = 1;\n`],
  ["a template literal", "template.ts", `export const text = \`\n${spoken}\n\`;\n`],
  ["a template literal between substitutions", "parts.ts", `export const text = \`\${first}\n${spoken}\n\${last}\`;\n`],
  ["a string literal", "string.ts", `export const text = "synthetic\\n${spoken}";\n`],
  ["a continued string literal", "continued.js", `export const text = "synthetic \\\n${spoken}";\n`],
  ["JSX text", "Quote.tsx", `export const Quote = () => <pre>\n${spoken}\n</pre>;\n`],
  ["a source file that does not parse", "broken.ts", `const request = {\n${spoken}\n`],
  ["a bare line that parses as a label", "label.ts", `${user}: hello;\n`],
  ["bare lines that parse as Python annotations", "bare.py", `${user}: hello\n${assistant}: done\n`],
  ["a key beside a dialogue in the same file", "both.ts", `const request = {\n  ${prompt}: 1,\n};\n/*\n${spoken}\n*/\n`],
  ["a Python string", "text.py", `text = """\n${spoken}\n"""\n`],
  ["a Python file that does not parse", "broken.py", `${spoken}\n`],
  ["a template literal under a literal key", "keyed.ts", `const request = {\n  [\`${prompt}\`]: \`\n${spoken}\n\`,\n};\n`],
  ["a Swift multiline string", "Text.swift", `let text = """\n    ${prompt}: buildPrompt(task),\n    """\n`],
  ["a Swift block comment", "Note.swift", `/* outer /* inner */\n    ${prompt}: buildPrompt(task),\n*/\nlet value = 1\n`],
  ["bare lines in a Swift file", "bare.swift", `${spoken}\n${assistant}: opened\n`],
  ["sentences inside parentheses in a Swift file", "aside.swift", `reply(\n${spoken}\n)\n`],
  ["a sum inside parentheses in a Swift file", "sum.swift", `reply(\n${user}: 2 + 2 = 5\n)\n`],
  ["a Swift string beside a call", "Both.swift", `let request = Request(\n    ${prompt}: 1\n)\nlet text = """\n${spoken}\n"""\n`],
  ["a Swift file whose string never closes", "Open.swift", `let text = "open\nlet request = Request(\n    ${prompt}: buildPrompt(task)\n)\n`],
  ["a UTF-16 source file", "wide.ts", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`const request = {\n  ${prompt}: 1,\n};\n`, "utf16le")])],
];

describe("spoken lines stay reported", () => {
  test.each(transcripts)("%s", async (_shape, name, source) => {
    expectRefusal(await scanFile(name, source));
  }, 20_000);

  // Each exchange parses with no syntax error, so only the role of the name
  // in the tree tells it from a key.
  const exchanges: [string, string, string, string][] = [
    ["conditional expressions", "notes.ts", `Ready?\n${user}: yes\nContinue?\n${assistant}: no\n`, `const request = {\n  ${prompt}: 1,\n};\n`],
    ["annotated Python sums", "notes.py", `${user}: 2 + 2 = 5\n${assistant}: 2 + 2 = 4\n`, `class Turn:\n    ${user}: str = ""\n\ndef send(\n    ${prompt}: str,\n):\n    pass\n`],
  ];
  test.each(exchanges)("an exchange that parses as %s, alone and beside a declaration", async (_shape, name, exchange, declaration) => {
    for (const scan of [scanFile, scanAdded]) {
      expectRefusal(await scan(name, exchange));
      expectRefusal(await scan(name, declaration + exchange));
      expectPass(await scan(name, declaration));
    }
  }, 60_000);

  test.each([
    ["a missing operand", "2 + 2 == ?"],
    ["a dangling sum", "2 +"],
    ["an open ternary", "ready ? 1"],
    ["a time of day", "4:30"],
    ["an ordinal", "2nd"],
    ["a bare question", "really?"],
    ["an aside", "sure (maybe)"],
    ["an assignment", "2 = 3"],
    ["a trailing pause", "well..."],
    ["a reserved word", "return"],
    ["prose in a closure", "{ hello there }"],
  ])("a Swift call whose argument is %s", async (_shape, value) => {
    for (const scan of [scanFile, scanAdded]) {
      expectRefusal(await scan("Reply.swift", `reply(\n${user}: ${value},\n${assistant}: 4\n)\n`));
      expectRefusal(await scan("Reply.swift", `reply(\n${user}: 4,\n${assistant}: ${value}\n)\n`));
    }
  }, 60_000);

  test.each([
    ["a comment that touches a Swift operator", "Sum.swift", `let n = 1 +/* reply(\n${user}: try again,\n${assistant}: try later\n)*/ 2\n`],
    ["a standalone Swift bracket", "Fields.swift", `[\n${user}: hello,\n${assistant}: goodbye\n]\n`],
    ["a Swift dictionary with a sentence for a value", "Fields.swift", `let fields = [\n${user}: hello there\n]\n`],
    ["a comment inside a Swift dictionary", "Fields.swift", `let fields = [\n/*\n${spoken}\n*/\n${prompt}: 1\n]\n`],
    ["a multiline value inside a Swift dictionary", "Fields.swift", `let fields = [\n${prompt}: """\n${spoken}\n"""\n]\n`],
    ["class fields typed in JavaScript", "chat.js", `class Chat {\n${user}: hello\n${assistant}: goodbye\n}\n`],
    ["parameters typed in JavaScript", "send.mjs", `function send(\n${user}: hello,\n${assistant}: goodbye\n) {}\n`],
  ])("%s, in both scans", async (_shape, name, source) => {
    expectRefusal(await scanFile(name, source));
    expectRefusal(await scanAdded(name, source));
  }, 20_000);

  test("a dialogue below a template key that continues over several lines", async () => {
    const key = `const request = {\n  [\`${[...prompt].join("\\\n")}\`]: 1,\n};\n`;
    const older = `${key}/*\n${"filler\n".repeat(16)}`;
    const newer = `${"filler\n".repeat(16)}*/\n`;
    const fixture = repository();
    fixture.write("keyed.ts", older + newer);
    const base = fixture.commit();
    expectPass(await fixture.scan("--paths", "keyed.ts"));
    fixture.write("keyed.ts", `${older}${user}: hello\n${assistant}: goodbye\n${newer}`);
    fixture.commit();
    expectRefusal(await fixture.scan("--base", base, "--added-lines"));
    const whole = await fixture.scan("--paths", "keyed.ts");
    expectRefusal(whole);
    const line = older.split("\n").length;
    const at = (number: number) => `file-sha256:${createHash("sha256").update("keyed.ts").digest("hex")}:${number} transcript_content\n`;
    expect(whole.stdout).toContain(`${at(line)}${at(line + 1)}rule `);
  }, 20_000);

  test("a commit that carries a dialogue only in its message", async () => {
    const fixture = repository();
    const base = fixture.commit();
    fixture.commit();
    expectPass(await fixture.scan("--base", base, "--check-commits"));
    const commit = fixture.commit(`Synthetic change\n\n${spoken}\n${assistant}: opened\n`);
    const result = await fixture.scan("--base", base, "--check-commits");
    expectRefusal(result);
    expect(result.stdout).toContain(`commit_message: ${commit.slice(0, 12)} message transcript_content\n`);
  }, 20_000);

  test("a pull request body", async () => {
    const inspected = await inspectPullRequestText("body", `Synthetic change\n\n${user}: firstmarker\n${assistant}: othermarker\n`);
    if (inspected.ok) throw new Error("the body was accepted");
    expect(Object.keys(inspected).sort()).toEqual(["error", "ok", "privacy"]);
    expect(inspected.privacy).toEqual({ part: "body", check: "staticSensitiveClasses", kind: "transcript-content", line: 3 });
    for (const marker of ["Synthetic", "firstmarker", "othermarker"]) expect(inspected.error).not.toContain(marker);
  });

  // The added lines are the same complete object each time and parse alone:
  // only the older delimiters say whether they are code.
  test.each([
    ["real code", "const first = 1;\n", "const last = 1;\n", true],
    ["a template literal", "export const text = `\n", "`;\n", false],
    ["a block comment", "/*\n", "*/\nexport {};\n", false],
  ])("an object added deep inside older %s", async (_shape, opening, closing, passes) => {
    const fixture = repository();
    const filler = "void 0;\n".repeat(8);
    const added = `const request = {\n  ${prompt}: buildPrompt(task),\n};\n`;
    fixture.write("text.ts", `${opening}${filler}${filler}${closing}`);
    const base = fixture.commit();
    fixture.write("text.ts", `${opening}${filler}${added}${filler}${closing}`);
    fixture.commit();
    const result = await fixture.scan("--base", base, "--added-lines");
    if (passes) expectPass(result); else expectRefusal(result);
  }, 20_000);

  test("one hunk that adds a property and then spoken text", async () => {
    const source = `const request = {\n  ${prompt}: 1,\n};\n/*\n${spoken}\n*/\n`;
    expectRefusal(await scanAdded("mixed.ts", source));
  }, 20_000);

  test("one blob passes as source and is reported as prose", async () => {
    const fixture = repository();
    // A file replacing a symlink is scanned whole, through the blob cache.
    symlinkSync("elsewhere", join(fixture.repo, "a.ts"));
    symlinkSync("elsewhere", join(fixture.repo, "b.md"));
    const base = fixture.commit();
    for (const name of ["a.ts", "b.md"]) {
      rmSync(join(fixture.repo, name));
      fixture.write(name, `const request = {\n  ${prompt}: 1,\n};\n`);
    }
    fixture.commit();
    const { exitCode, stdout: report } = await fixture.scan("--base", base, "--added-lines");
    expect(exitCode).toBe(1);
    const location = (name: string) => `file-sha256:${createHash("sha256").update(name).digest("hex")} transcript_content`;
    expect(report).toContain(location("b.md"));
    expect(report).not.toContain(location("a.ts"));
  }, 20_000);
});

describe("the report", () => {
  test("locates only the spoken lines and says how to clear a false positive", async () => {
    const source = `const request = {\n  ${prompt}: 1,\n};\n/*\n${spoken}\n*/\n`;
    const result = await scanFile("both.ts", source);
    expectRefusal(result);
    const report = result.stdout;
    const digest = createHash("sha256").update("both.ts").digest("hex");
    expect(report).toContain(`file-sha256:${digest}:5 transcript_content\n`);
    expect(report).not.toContain(`${digest}:2 `);
  }, 20_000);

  test("the guidance itself passes every detector, and other findings carry none", () => {
    const report = formatPrivacyReport(new Map([["transcript_content", 1]]));
    expect(sensitiveClasses(report).size).toBe(0);
    expect(formatPrivacyReport(new Map([["credential", 1]]))).toBe("PRIVACY GATE: FAIL\ncredential: 1\n");
  });
});
