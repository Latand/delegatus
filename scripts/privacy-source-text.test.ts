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
  for (const [key, name] of [["HOME", "home"], ["XDG_CONFIG_HOME", "config"], ["TMPDIR", "tmp"], ["LLV_STATE_DIR", "state"]]) {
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
  const commit = () => { git("add", "-A"); git("commit", "--quiet", "--allow-empty", "-m", "Synthetic change"); return git("rev-parse", "HEAD"); };
  const scan = async (...args: string[]) => {
    const result = await runPrivacyTestProcess({
      cmd: [process.execPath, gate, "--repository", repo, ...args],
      env, cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
    });
    return result.stdout.toString();
  };
  return { repo, git, write, commit, scan };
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
];

describe("names written in code are not transcript lines", () => {
  test.each(codeShapes)("%s", async (_shape, name, source) => {
    expect(await scanFile(name, source)).toBe("PRIVACY GATE: PASS\n");
  }, 20_000);

  test("a committed key passes the added-lines scan", async () => {
    const fixture = repository();
    fixture.write("request.ts", "const task = 1;\n\n\n\n\nconst request = {\n  task,\n};\n");
    const base = fixture.commit();
    fixture.write("request.ts", `const task = 1;\n\n\n\n\nconst request = {\n  task,\n  ${prompt}: buildPrompt(task),\n};\n`);
    fixture.commit();
    expect(await fixture.scan("--base", base, "--added-lines")).toBe("PRIVACY GATE: PASS\n");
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
  ["a UTF-16 source file", "wide.ts", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`const request = {\n  ${prompt}: 1,\n};\n`, "utf16le")])],
];

describe("spoken lines stay reported", () => {
  test.each(transcripts)("%s", async (_shape, name, source) => {
    const report = await scanFile(name, source);
    expect(report).toContain("PRIVACY GATE: FAIL\ntranscript_content: 1\n");
    expect(report).not.toContain("please open");
  }, 20_000);

  test("a commit message and a pull request body", async () => {
    const text = `Synthetic change\n\n${spoken}\n`;
    expect(sensitiveClasses(text).has("transcript_content")).toBe(true);
    const inspected = await inspectPullRequestText("body", text);
    expect(inspected.ok).toBe(false);
    expect(JSON.stringify(inspected)).toContain("transcript-content");
  });

  test.each([
    ["template literal", "export const text = `\n", "\n`;\n"],
    ["block comment", "/*\n", "\n*/\nexport {};\n"],
  ])("a line added deep inside an older %s", async (_shape, opening, closing) => {
    const fixture = repository();
    const filler = "synthetic filler\n".repeat(8);
    fixture.write("text.ts", `${opening}${filler}${filler}${closing}`);
    const base = fixture.commit();
    // The hunk carries no delimiter: only the whole blob says where the line is.
    fixture.write("text.ts", `${opening}${filler}  ${user}: buildPrompt(task),\n${filler}${closing}`);
    fixture.commit();
    expect(await fixture.scan("--base", base, "--added-lines")).toContain("PRIVACY GATE: FAIL\ntranscript_content: 1\n");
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
    const report = await fixture.scan("--base", base, "--added-lines");
    const location = (name: string) => `file-sha256:${createHash("sha256").update(name).digest("hex")} transcript_content`;
    expect(report).toContain(location("b.md"));
    expect(report).not.toContain(location("a.ts"));
  }, 20_000);
});

describe("the report", () => {
  test("locates only the spoken lines and says how to clear a false positive", async () => {
    const report = await scanFile("both.ts", `const request = {\n  ${prompt}: 1,\n};\n/*\n${spoken}\n*/\n`);
    const digest = createHash("sha256").update("both.ts").digest("hex");
    expect(report).toContain(`file-sha256:${digest}:5 transcript_content\n`);
    expect(report).not.toContain(`${digest}:2 `);
    expect(report.endsWith(`${transcriptGuidance}\n`)).toBe(true);
    expect(report).not.toContain("please open");
  }, 20_000);

  test("the guidance itself passes every detector, and other findings carry none", () => {
    const report = formatPrivacyReport(new Map([["transcript_content", 1]]));
    expect(sensitiveClasses(report).size).toBe(0);
    expect(formatPrivacyReport(new Map([["credential", 1]]))).toBe("PRIVACY GATE: FAIL\ncredential: 1\n");
  });
});
