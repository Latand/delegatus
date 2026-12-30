import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildFeed, type Item } from "@/components/feed/parse";
import type { AccountContext } from "@/lib/accounts/contracts";
import type { FileEntry } from "@/lib/types";
import { HostedCloudError, HostedLoginChanged, HostedRateLimit, HostedReplyTooLarge, HostedSessionGone, HostedSignedOut, retryAfterMs, withoutSecrets } from "./cloudHostedErrors";
import type { CloudRuntime, CloudSignIn, CloudStageClient, CloudTranscriptEntry, CloudTranscriptInput, CloudTranscriptPage } from "./cloudStage";
import { CloudTranscriptRefusal, createCloudTranscriptReader, sealedPositions, transcriptCleaner, transcriptSteps, type AccountStanding, type TranscriptPositions } from "./cloudTranscript";
import { cloudConversationFile, createCloudTranscriptStore } from "./cloudTranscriptStore";
import type { CloudTranscriptStep } from "./cloudTranscriptContract";
import type { Pipeline } from "./types";

const AT = "2026-11-01T17:20:00.000Z";
const entry = (id: string, payload: Record<string, unknown>, at: string | null = AT): CloudTranscriptEntry => ({ id, at, payload });
const page = (entries: CloudTranscriptEntry[], secrets: string[] = []): CloudTranscriptPage => ({ entries: [...entries].reverse(), before: null, scrub: value => withoutSecrets(value, secrets) });
const drawn = (runtime: CloudRuntime, steps: CloudTranscriptStep[]): Item[] => {
  const engine = runtime === "claude-cloud" ? "claude" : "codex";
  return buildFeed({ engine, fmt: engine, path: "cloud:fixture", activity: "idle" } as FileEntry, steps.flatMap(step => step.lines), false, "").items;
};
const convert = (runtime: CloudRuntime, entries: CloudTranscriptEntry[], secrets?: string[]) => transcriptSteps(runtime, page(entries, secrets));
/* Built from pieces: a whole credential shape in a committed file is what the privacy gate refuses. */
const planted = {
  provider: ["sk", "ant", "plantedplantedplanted"].join("-"),
  forge: ["ghp", "plantedPLANTEDplantedPLANTED0000"].join("_"),
  basic: ["cGxhbnRlZDpw", "bGFudGVk"].join(""),
  word: ["planted", "pass", "phrase"].join("-"),
};
const loginSecrets = ["login-value-fixture", "organization-fixture", "sender-account-fixture"];

/* ── Conversion ── */

test("Claude events draw as the feed draws a local conversation: input, prose, a command with its result", async () => {
  const steps = await convert("claude-cloud", [
    entry("1", { type: "env_manager_log" }),
    entry("2", { type: "user", uuid: "u1", message: { role: "user", content: "Input part 1/1\n\nBuild it" } }),
    entry("3", { type: "system", subtype: "init", model: "claude-opus-5-5" }),
    entry("4", { type: "assistant", message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "thinking", thinking: "" }, { type: "text", text: "Reading the brief." }] } }),
    entry("5", { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "Bash", input: { command: "git status" } }] } }),
    entry("6", { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "clean tree", is_error: false }] }, tool_use_result: { stdout: "clean tree", stderr: "", interrupted: false } }),
    entry("7", { type: "result", subtype: "success", is_error: false, result: "" }),
  ]);
  expect(steps.map(step => [step.id, step.kind, step.lines.length])).toEqual([["1", "step", 0], ["2", "input", 1], ["3", "step", 0], ["4", "step", 1], ["5", "step", 1], ["6", "step", 1], ["7", "step", 0]]);
  const items = drawn("claude-cloud", steps);
  expect(items.map(item => item.kind)).toEqual(["sysmsg", "prose", "tool"]);
  expect(items[0]).toMatchObject({ kind: "sysmsg", text: "Input part 1/1\n\nBuild it" });
  expect(items[2]).toMatchObject({ kind: "tool", command: "git status", status: "ok" });
  expect(JSON.stringify(items[2])).toContain("clean tree");
});

test("a Claude failure keeps its words, whichever field carries them", async () => {
  const items = drawn("claude-cloud", await convert("claude-cloud", [
    entry("1", { type: "assistant", message: { content: [{ type: "tool_use", id: "call_1", name: "Bash", input: { command: "false" } }] } }),
    entry("2", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call_1", content: [], is_error: true }] }, tool_use_result: "Error: Exit code 7\nno such target" }),
    entry("3", { type: "result", subtype: "error_during_execution", is_error: true, result: "The session ran out of turns" }),
  ]));
  expect(items[0]).toMatchObject({ kind: "tool", status: "err" });
  expect(JSON.stringify(items[0])).toContain("no such target");
  expect(items[1]).toMatchObject({ kind: "sysmsg", text: "error_during_execution: The session ran out of turns" });
});

test("steps of a Claude subagent are left out, its call stays", async () => {
  const steps = await convert("claude-cloud", [
    entry("1", { type: "assistant", message: { content: [{ type: "tool_use", id: "agent_1", name: "Agent", input: { description: "Look", prompt: "Look around" } }] } }),
    entry("2", { type: "assistant", parent_tool_use_id: "agent_1", message: { content: [{ type: "text", text: "I am the subagent" }] } }),
    entry("3", { type: "user", parent_tool_use_id: "agent_1", message: { content: "subagent prompt" } }),
    entry("4", { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "Back in the stage" }] } }),
  ]);
  expect(steps.map(step => step.lines.length)).toEqual([1, 0, 0, 1]);
  expect(drawn("claude-cloud", steps).map(item => item.kind)).toEqual(["tool", "prose"]);
});

test("Codex items draw with their own times, and a command updates its row when it ends", async () => {
  const running = { type: "commandExecution", id: "item_2", command: "bun test", cwd: "/workspace/project", status: "inProgress", commandActions: [] };
  const entries = [
    entry("item_0", { type: "userMessage", id: "item_0", content: [{ type: "text", text: "Review the lane", text_elements: [] }] }),
    entry("item_1", { type: "agentMessage", id: "item_1", text: "Running the tests." }),
    entry("item_2", running),
  ];
  const steps = await convert("codex-cloud", entries);
  expect(steps.map(step => step.kind)).toEqual(["input", "step", "step"]);
  expect(steps.map(step => step.open)).toEqual([undefined, undefined, true]);
  const items = drawn("codex-cloud", steps);
  expect(items.map(item => item.kind)).toEqual(["sysmsg", "prose", "tool"]);
  expect(items[0]).toMatchObject({ text: "Review the lane" });
  expect(items[2]).toMatchObject({ command: "bun test", status: "run", ts: AT });
  const finished = await convert("codex-cloud", [{ ...entry("item_2", { ...running, status: "failed", exitCode: 1, aggregatedOutput: "1 fail" }), endedAt: "2026-11-01T17:20:09.000Z" }]);
  const ended = drawn("codex-cloud", [...steps.slice(0, 2), ...finished]);
  expect(ended[2]).toMatchObject({ status: "err", exitCode: 1, durationMs: 9_000 });
  expect(JSON.stringify(ended[2])).toContain("1 fail");
});

test("Codex file changes, tool calls and reasoning reach their own rows", async () => {
  const items = drawn("codex-cloud", await convert("codex-cloud", [
    entry("r", { type: "reasoning", id: "r", summary: ["Compare the two readers"], content: [] }),
    entry("f", { type: "fileChange", id: "f", status: "completed", changes: [{ path: "src/a.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-old line\n+new line" }] }),
    entry("m", { type: "agentMessage", id: "m", text: "Changed one file." }),
    entry("t", { type: "mcpToolCall", id: "t", server: "docs", tool: "find", arguments: { query: "tail" }, status: "completed", result: { content: [{ type: "text", text: "two hits" }] } }),
  ]));
  expect(items.map(item => item.kind)).toEqual(["think", "tool", "prose", "tool"]);
  expect(JSON.stringify(items[1])).toContain("new line");
  expect(JSON.stringify(items[3])).toContain("two hits");
});

test("neither provider's stage input is ever the operator's message, whatever it claims about itself", async () => {
  const claude = drawn("claude-cloud", await convert("claude-cloud", [
    entry("1", { type: "user", promptSource: "typed", origin: { kind: "human" }, message: { content: "claims to be typed" } }),
    entry("2", { type: "user", message: { content: [{ type: "text", text: "as a block" }] } }),
  ]));
  const codex = drawn("codex-cloud", await convert("codex-cloud", [entry("1", { type: "userMessage", id: "1", content: [{ type: "text", text: "plain words" }] })]));
  for (const item of [...claude, ...codex]) expect(item.kind).toBe("sysmsg");
  expect([claude.length, codex.length]).toEqual([2, 1]);
});

test("a picture becomes a word, so no row asks this machine or the provider for one", async () => {
  const claude = await convert("claude-cloud", [
    entry("1", { type: "assistant", message: { content: [{ type: "tool_use", id: "call_1", name: "Read", input: { file_path: "/root/shot.png" } }] } }),
    entry("2", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call_1", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } }] }] } }),
  ]);
  const codex = await convert("codex-cloud", [
    entry("v", { type: "imageView", id: "v", path: "/workspace/project/shot.png" }),
    entry("g", { type: "imageGeneration", id: "g", status: "completed", revisedPrompt: "A lighthouse", result: "QUJD", savedPath: "/workspace/project/made.png" }),
    entry("d", { type: "dynamicToolCall", id: "d", tool: "capture", arguments: {}, status: "completed", contentItems: [{ type: "inputImage", imageUrl: "data:image/png;base64,QUJD" }] }),
  ]);
  for (const [runtime, steps] of [["claude-cloud", claude], ["codex-cloud", codex]] as const) {
    const items = JSON.stringify(drawn(runtime, steps));
    expect(items).toContain("[image]");
    expect(items).not.toContain('"type":"image"');
    expect(JSON.stringify(steps)).not.toContain("QUJD");
  }
  expect(JSON.stringify(codex)).not.toContain("made.png");
});

/* ── Redaction ── */

test("planted secrets in messages, commands, output and arguments never reach a line", async () => {
  const { provider, forge, basic, word } = planted, [login, organization, sender] = loginSecrets;
  const everywhere = `${provider} ${forge} ${login} ${organization} ${sender}`;
  const assigned = (name: string, value: string) => [name, value].join("=");
  const command = `curl -H "Authorization: Basic ${basic}" https://${["user", word].join(":")}@host.invalid/x --password ${word}; export ${assigned("API_KEY", `'${word} two'`)}`;
  const steps = [
    ...await convert("claude-cloud", [
      entry("1", { type: "user", message: { content: `input ${everywhere}` } }),
      entry("2", { type: "assistant", message: { content: [{ type: "text", text: `says ${everywhere}` }, { type: "thinking", thinking: everywhere }, { type: "tool_use", id: "c", name: "Bash", input: { command, env: { api_key: word, [forge]: "x" } } }] } }),
      entry("3", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c", content: [{ type: "text", text: `out ${everywhere} ${assigned("password", word)}` }] }] }, tool_use_result: { stdout: everywhere } }),
      entry("4", { type: "result", subtype: "error_during_execution", is_error: true, result: everywhere }),
    ], loginSecrets),
    ...await convert("codex-cloud", [
      entry("1", { type: "userMessage", id: "1", content: [{ type: "text", text: everywhere }] }),
      entry("2", { type: "agentMessage", id: "2", text: everywhere }),
      entry("3", { type: "commandExecution", id: "3", command: ["curl", "--password", word, "-H", `Authorization: Basic ${basic}`], cwd: "/workspace", status: "completed", aggregatedOutput: everywhere }),
      entry("4", { type: "fileChange", id: "4", status: "completed", changes: [{ path: ".env", kind: { type: "add" }, diff: `+${assigned("SERVICE_TOKEN", word)}\n+${forge}` }] }),
      entry("5", { type: "mcpToolCall", id: "5", server: "s", tool: "t", arguments: { password: word, nested: [{ note: provider }] }, status: "completed", result: { content: [{ type: "text", text: forge }] } }),
      entry("6", { type: "somethingNew", id: "6", note: everywhere }),
    ], loginSecrets),
  ];
  const reply = JSON.stringify(steps);
  for (const secret of [...Object.values(planted), ...loginSecrets]) expect(reply).not.toContain(secret);
  // The words around them stay readable.
  expect(reply).toContain("says ");
  expect(reply).toContain("host.invalid");
});

test("a private key cut off before its end is removed, and encoded data is counted instead of sent", async () => {
  const clean = transcriptCleaner(value => value);
  const begin = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
  expect(clean(`before\n${begin}\nQUJDQUJD\nQUJD`)).toBe("before\n[redacted]");
  expect(clean(`BLOCK 1 ${"QUJD".repeat(500)} end`)).toBe("BLOCK 1 [2000 encoded characters] end");
  const long = clean("word ".repeat(60_000));
  expect(long.length).toBeLessThan(200_010);
  expect(long).toEndWith("[…]");
});

const FIELD = { password: ["pass", "word"].join(""), secret: ["sec", "ret"].join("") };
const nested = {
  [FIELD.password]: 73519846, credentials: [{ user: "planted-user", pin: 60417 }], [FIELD.secret]: { value: "planted-structured", versions: [1, 2] },
  env: [{ name: "SERVICE_API_KEY", value: "planted-pair" }, { name: "MODE", value: "kept-mode" }],
  args: ["run", "--password", "planted-argument", "--verbose"],
  account_id: "acct-unrelated-0001", organizationId: { uuid: "org-unrelated-0002" }, accounts: [{ id: "acct-unrelated-0003", plan: "kept-plan" }], "x-organization-uuid": 9182736455,
  attempts: 3, dry_run: true, note: "kept-note",
};
const NESTED_PLANTS = ["73519846", "60417", "planted-user", "planted-structured", "planted-pair", "planted-argument", "acct-unrelated", "org-unrelated", "9182736455"];
const NESTED_KEPT = ["kept-mode", "kept-plan", "kept-note", "--verbose", "attempts"];

test("nested sensitive tool values never enter the reply, as values or as the JSON a tool printed", async () => {
  const printed = JSON.stringify(nested, null, 2);
  const steps = {
    claude: await convert("claude-cloud", [
      entry("1", { type: "assistant", message: { content: [{ type: "tool_use", id: "c", name: "mcp__store__put", input: nested }] } }),
      entry("2", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c", content: [{ type: "text", text: printed }] }] } }),
    ]),
    codex: await convert("codex-cloud", [
      entry("1", { type: "mcpToolCall", id: "1", server: "store", tool: "put", status: "completed", arguments: nested, result: { content: [{ type: "text", text: JSON.stringify(nested) }], structuredContent: nested } }),
      entry("2", { type: "commandExecution", id: "2", command: "show", status: "completed", aggregatedOutput: printed }),
    ]),
  };
  for (const [name, own] of Object.entries(steps)) for (const step of own) {
    const reply = JSON.stringify(step);
    for (const plant of NESTED_PLANTS) expect(`${name} ${step.id}: ${reply}`).not.toContain(plant);
    for (const kept of NESTED_KEPT) expect(reply).toContain(kept);
  }
});

/** How a tool's output carries JSON when it is not the output's only word. */
const LAYOUTS: [string, string, (one: string, pretty: string) => string][] = [
  ["a diagnostic, then JSON", "warning: 2 entries skipped", (_one, pretty) => `warning: 2 entries skipped\n${pretty}\ndone in 3s`],
  ["two JSON records", "kept-note", one => `${one}\n${one}`],
  ["a named value in a log line", "from the store", one => `12:00:01 loaded ${one} from the store`],
  ["JSON written inside a string", "request body=", one => `request body="${JSON.stringify(one).slice(1, -1)}" sent`],
];
test.each(LAYOUTS)("Claude and Codex mixed diagnostic and JSON output hides nested credentials: %s", async (_name, own, layout) => {
  const output = layout(JSON.stringify(nested), JSON.stringify(nested, null, 2));
  const replies = [
    await convert("claude-cloud", [entry("1", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c", content: output }] } })]),
    await convert("claude-cloud", [entry("1", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c", content: [{ type: "text", text: output }, { type: "text", text: "exit 0" }] }] } })]),
    await convert("codex-cloud", [entry("1", { type: "commandExecution", id: "1", command: "show", status: "completed", aggregatedOutput: output })]),
    await convert("codex-cloud", [entry("1", { type: "mcpToolCall", id: "1", server: "s", tool: "t", arguments: {}, status: "completed", result: { content: [{ type: "text", text: output }] } })]),
  ].map(steps => JSON.stringify(steps));
  for (const reply of replies) {
    for (const plant of NESTED_PLANTS) expect(reply).not.toContain(plant);
    for (const kept of [...NESTED_KEPT, own]) expect(reply).toContain(kept);
  }
});

test("Claude and Codex mixed diagnostic and JSON output hides nested credentials: JSON on stdout beside words on stderr", async () => {
  // The first stream is also cut off inside a field, as the provider cuts long output: it may not swallow the second one.
  for (const stdout of [JSON.stringify(nested), JSON.stringify({ kept: "kept-note", credentials: [{ user: "planted-user", pin: 60417 }] }).slice(0, -3)]) {
    const reply = JSON.stringify(await convert("claude-cloud", [entry("1", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c", content: [] }] }, tool_use_result: { stdout, stderr: "warning: read-only store" } })]));
    for (const plant of NESTED_PLANTS) expect(reply).not.toContain(plant);
    expect(reply).toContain("kept-note");
    expect(reply).toContain("warning: read-only store");
  }
});

test.each([
  ["cut off inside the field", '{"kept":1,"credentials":{"user":"planted-user","pin":60417,"next":"plan'],
  ["cut off inside the field's name", '{"kept":1,"credentials":{"pin":60417},"passw'],
  ["with lines left out in the middle", '{"credentials":{"pin":60417,\n... 12 lines omitted ...\n"user":"planted-user"},"secret":{"value":"planted-structured"},"kept":1}'],
  ["with its beginning gone", '"credentials": {"pin": 60417}, "passphrase": "planted-user two", "kept": 1}'],
  ["with a word of its own among the fields", '{"kept":1, oops, "credentials":{"pin":60417}, "account_id":"acct-unrelated-0001"}'],
  ["with a field written twice", '{"credentials":{"pin":60417},"credentials":null,"kept":1}'],
  ["with a field named like an object's own machinery", '{"__proto__":{"credentials":{"pin":60417}},"kept":1}'],
  ["in another language's notation", "credentials: {\n  holder: 'planted-user',\n  pin: 60417\n}\nkept"],
  ["in single quotes", "{'credentials': {'user': 'planted-user', 'pin': 60417}, 'done': True, 'kept': None}"],
])("a structure that is not whole JSON still hides its fields: %s", (_name, printed) => {
  const reply = transcriptCleaner(value => value)(printed);
  for (const plant of NESTED_PLANTS) expect(reply).not.toContain(plant);
  expect(reply).toContain("kept");
});

test("a search that prints one line of a structure loses that line's value and keeps the lines after it", () => {
  const clean = transcriptCleaner(value => value);
  expect(clean("src/a.ts:12:  credentials: {\nsrc/b.ts:7: listLanes()\nsrc/c.ts:9: ok")).toBe("src/a.ts:12:  credentials: [redacted]\nsrc/b.ts:7: listLanes()\nsrc/c.ts:9: ok");
  const code = "const rows = [1, 2];\nexport function pick(row: { id: number }) { return rows[row.id]; }\n- [ ] see [the report](docs/a.md)";
  expect(clean(code)).toBe(code);
});

test("Codex multiword credential argument is fully removed", async () => {
  const words = ["planted alpha", "beta 'gamma'", "delta\nepsilon"].join(" "), plants = ["alpha", "beta", "gamma", "delta", "epsilon"];
  const flag = `--${FIELD.password}`;
  for (const [command, kept] of [
    [["deploy", flag, words, "--verbose", "src"], ["deploy", "--verbose src"]],
    [["deploy", `${flag}=${words}`, "--verbose"], ["deploy", "--verbose"]],
    [["env", `SERVICE_API_KEY=${words}`, "deploy", "--verbose"], ["env", "deploy --verbose"]],
    [["curl", "-u", `me:${words}`, "--verbose"], ["curl", "--verbose"]],
    [["deploy", `--db-${FIELD.password}`, words, "--verbose"], ["deploy", "--verbose"]],
    [["bash", "-lc", `deploy ${flag} "planted alpha beta" --verbose; deploy ${flag}=gamma\\ delta'epsilon' --quiet`], ["deploy", "--verbose", "--quiet"]],
  ] as [string[], string[]][]) {
    const steps = await convert("codex-cloud", [entry("1", { type: "commandExecution", id: "1", command, cwd: "/workspace", status: "completed", commandActions: [] })]);
    const reply = JSON.stringify(steps);
    for (const plant of plants) expect(reply).not.toContain(plant);
    for (const word of kept) expect(reply).toContain(word);
    expect(drawn("codex-cloud", steps)[0]).toMatchObject({ kind: "tool" });
  }
  // The same list as a tool's argument.
  const reply = JSON.stringify(await convert("claude-cloud", [entry("1", { type: "assistant", message: { content: [{ type: "tool_use", id: "c", name: "mcp__run", input: { args: [`${flag}=${words}`, "--verbose"] } }] } })]));
  for (const plant of plants) expect(reply).not.toContain(plant);
  expect(reply).toContain("--verbose");
});

test("an identity written into plain text goes by its field, and code that only names the field stays", () => {
  const clean = transcriptCleaner(value => value), organization = ["fedcba98", "1111", "4222", "8333", "444455556666"].join("-");
  expect(clean('GET /usage account_id=acct-unrelated-0001 {"organization_id": "' + organization + '"} orgId: 48213377')).not.toMatch(/acct-|fedcba98|48213377/);
  const code = "function charge(accountId: string) { return ledger.find(row => row.accountId === accountId); }";
  expect(clean(code)).toBe(code);
});

test("JSON a tool printed without anything to hide stays as it was printed", () => {
  const clean = transcriptCleaner(value => value), printed = '{ "count": 12345678901234567890,\n   "rows": [1,2] }';
  expect(clean(printed)).toBe(printed);
});

test("a provider's time field carries a time and nothing else", async () => {
  const says = { type: "assistant", message: { content: [{ type: "text", text: "x" }] } };
  const times = ["2026-11-01T17:20:00Z", "2026-11-01T17:20:00.123456+02:00", loginSecrets[0]!, `2026-11-01T17:20:00Z ${loginSecrets[1]}`, "2026-99-99T17:20:00Z"];
  const steps = await convert("claude-cloud", times.map((at, index) => entry(String(index), says, at)));
  expect(steps.map(step => (JSON.parse(step.lines[0]!) as { timestamp?: string }).timestamp)).toEqual(["2026-11-01T17:20:00.000Z", "2026-11-01T15:20:00.123Z", undefined, undefined, undefined]);
});

/* Whether hostile text is cleaned at all is asked in a process of its own: a
 * pattern that never returns blocks its event loop, so only a deadline kept
 * outside it can say so. Work is not timed; the deadline is far past any load. */
const WATCHDOG_MS = 45_000;
function underWatchdog(script: string, deadlineMs: number) {
  const run = spawnSync(process.execPath, ["-e", script], { cwd: path.resolve(import.meta.dir, "../../.."), encoding: "utf8", timeout: deadlineMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 });
  return { returned: run.signal === null && (run.error as NodeJS.ErrnoException | undefined)?.code !== "ETIMEDOUT", status: run.status, out: run.stdout, err: run.stderr };
}
test("hostile page redaction terminates under an independent watchdog", () => {
  const run = underWatchdog(String.raw`
    const { transcriptCleaner } = await import("./src/lib/pipelines/cloudTranscript.ts");
    const clean = transcriptCleaner(value => value), plant = ["password", "planted"].join("=");
    const hostile = ["a".repeat(90).concat(".").repeat(600), "a".repeat(290).concat(" ").repeat(200), "token".repeat(12000), "account".repeat(9000), "{".repeat(60000) + "}".repeat(60000),
      "[".repeat(5000) + "]".repeat(5000), "}" + " ".repeat(60000) + "x", '{"a":'.repeat(3000) + "1" + "}".repeat(3000),
      "credentials={".repeat(9000), 'credentials: {"'.repeat(8000), '{\\"'.repeat(30000), "{'a{\"b".repeat(20000), "--password \"".repeat(9000), "{" + " ".repeat(60000)];
    console.log(JSON.stringify(hostile.map(value => clean(value + " " + plant).includes("planted"))));
    process.exit(0);`, WATCHDOG_MS);
  expect({ returned: run.returned, status: run.status, err: run.status ? run.err : "" }).toEqual({ returned: true, status: 0, err: "" });
  expect(JSON.parse(run.out.trim().split("\n").at(-1)!)).toEqual(Array(14).fill(false));
}, WATCHDOG_MS + 15_000);

test("watchdog exercises valid nested JSON redaction", () => {
  // Nothing follows the value, so the whole of it is JSON and only its fields' names say what to hide.
  const run = underWatchdog(`
    const { transcriptCleaner } = await import("./src/lib/pipelines/cloudTranscript.ts");
    const clean = transcriptCleaner(value => value);
    const deep = "[".repeat(5000) + "1" + "]".repeat(5000), fields = '{"a":'.repeat(3000) + "1" + "}".repeat(3000);
    const held = extra => '{"kept":"safe sibling","credentials":{"holder":"planted-holder","pin":60417,"deep":' + extra + '},"rows":' + extra + '}';
    const values = [held("[]"), held(deep), held(fields), "note\\n" + held(deep), JSON.stringify(Array.from({ length: 4000 }, () => ({ credentials: { pin: 60417 }, kept: "safe sibling" })))];
    for (const value of [held("[]"), held(deep), held(fields)]) JSON.parse(value);
    console.log(JSON.stringify(values.map(value => { const said = clean(value); return [/planted|60417/.test(said), said.includes("safe sibling"), said.includes("credentials")]; })));
    process.exit(0);`, WATCHDOG_MS);
  expect({ returned: run.returned, status: run.status, err: run.status ? run.err : "" }).toEqual({ returned: true, status: 0, err: "" });
  expect(JSON.parse(run.out.trim().split("\n").at(-1)!)).toEqual(Array(5).fill([false, true, true]));
}, WATCHDOG_MS + 15_000);

test("the watchdog itself catches a redaction that never returns", () => {
  expect(underWatchdog("for (;;) {}", 1_500).returned).toBe(false);
}, 30_000);

/* ── The read ── */

const HEAD = "a".repeat(40);
const account = (accountId = "account-a", home = "home-a"): AccountContext => ({ engine: "claude", accountId, kind: "managed", home, transcriptRoot: home, env: { NODE_ENV: "test" } });
function lane(runtime: CloudRuntime = "claude-cloud", cloud: Record<string, unknown> = {}, attempt: Record<string, unknown> = {}): Pipeline {
  return { id: "lane-1", project: "repo-fixture", stages: [{ id: "build", kind: "run", runtime, effectiveRole: { model: "m" } }], closedAt: null,
    runs: [{ stageId: "build", attempts: [{ n: 1, state: "running", startedAt: AT, completedAt: null, effectiveRole: { model: "m" }, definition: { runtime }, ...attempt,
      cloud: { phase: "polling", environmentId: "environment", branch: "pipeline/x", headSha: HEAD, taskId: "cse_fixture0001", taskUrl: "https://example.com/t", thread: { threadId: "cse_fixture0001", turnId: "turn" },
        accountId: "account-a", environmentPrincipal: "f".repeat(64), polls: 0, failures: 1, model: null, ...cloud } }] }] } as unknown as Pipeline;
}
function reader(read: (input: CloudTranscriptInput) => Promise<CloudTranscriptPage>, options: { pipeline?: Pipeline | null; account?: () => AccountContext | null; positions?: TranscriptPositions } = {}) {
  let clock = 1_000_000;
  const calls: CloudTranscriptInput[] = [];
  const pipeline = options.pipeline === undefined ? lane() : options.pipeline;
  const call = createCloudTranscriptReader({
    pipeline: () => pipeline, account: options.account ?? (() => account()), now: () => clock,
    // The cases below name positions by the provider's own words; sealing has cases of its own.
    positions: options.positions ?? { seal: value => (JSON.parse(value) as string[])[1]!, open: value => JSON.stringify([null, value]) },
    client: () => ({ readTranscript: (input: CloudTranscriptInput) => { calls.push(input); return read(input); } }) as unknown as CloudStageClient,
  });
  return { calls, pipeline, advance: (ms: number) => { clock += ms; },
    read: (overrides: Partial<Parameters<typeof call>[0]> = {}) => call({ pipelineId: "lane-1", stageId: "build", attempt: 1, before: null, limit: 20, signal: new AbortController().signal, ...overrides }) };
}
const refusal = (promise: Promise<unknown>) => promise.then(() => { throw new Error("expected a refusal"); }, (error: CloudTranscriptRefusal) => { expect(error).toBeInstanceOf(CloudTranscriptRefusal); return error; });
const said = (id: string, words: string) => entry(id, { type: "assistant", message: { content: [{ type: "text", text: words }] } });

test("a page is answered oldest first, with the submitting login's identity handed to the transport", async () => {
  const f = reader(async () => ({ entries: [said("2", "second"), said("1", "first")], before: "older", scrub: value => value }));
  const reply = await f.read();
  expect(reply.steps.map(step => step.id)).toEqual(["1", "2"]);
  expect({ before: reply.before, live: reply.live }).toEqual({ before: "older", live: true });
  expect(f.calls[0]).toMatchObject({ taskId: "cse_fixture0001", environmentPrincipal: "f".repeat(64), before: null, limit: 20 });
});

test.each([
  ["completed stage", lane("claude-cloud", { phase: "completed" }, { state: "passed", completedAt: AT }), false],
  ["failed stage", lane("codex-cloud", { phase: "failed", error: "x" }, { state: "failed", completedAt: AT }), false],
  ["finished turn whose diff is still being saved", lane("codex-cloud", { save: { failures: 0, nextAt: AT, completed: true } }), false],
  ["Codex turn seen completed", lane("codex-cloud", { observed: { state: "completed", at: AT } }), false],
  ["Codex turn seen running", lane("codex-cloud", { observed: { state: "pending", at: AT } }), true],
] as const)("a %s says whether more steps may come", async (_name, pipeline, live) => {
  expect((await reader(async () => page([]), { pipeline }).read()).live).toBe(live);
});

test("a 429 rests the whole account for its Retry-After, or a minute, without another request", async () => {
  let wait: number | null = 7_000;
  const pipeline = lane(), before = structuredClone(pipeline);
  const f = reader(async () => { if (wait !== undefined) throw new HostedRateLimit("Claude Cloud read answered 429", "unavailable", wait); return page([]); }, { pipeline });
  expect(await refusal(f.read())).toMatchObject({ code: "rate_limited", retryAfterMs: 7_000 });
  f.advance(3_000);
  expect(await refusal(f.read({ before: "older" }))).toMatchObject({ code: "rate_limited", retryAfterMs: 4_000 });
  expect(f.calls).toHaveLength(1);
  f.advance(4_000);
  wait = null;
  expect(await refusal(f.read())).toMatchObject({ code: "rate_limited", retryAfterMs: 60_000 });
  expect(f.calls).toHaveLength(2);
  // Watching never touches the stage's own record, its failure count included.
  expect(pipeline).toEqual(before);
});

/** Waits for what a read does after its own file access, however long that takes on a busy machine. */
const until = async (met: () => boolean) => { for (const end = Date.now() + 4_000; !met() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 1)); };

test("overlapping 429s cannot shorten the account wait, and a wait of hours is kept whole", async () => {
  const refuse: ((wait: number) => void)[] = [];
  const f = reader(() => new Promise((_resolve, reject) => refuse.push(wait => reject(new HostedRateLimit("Claude Cloud read answered 429", "unavailable", wait)))));
  const both = [refusal(f.read()), refusal(f.read({ before: "older" }))];
  await until(() => refuse.length === 2);
  refuse[0]!(7_200_000); expect(await both[0]!).toMatchObject({ code: "rate_limited", retryAfterMs: 7_200_000 });
  refuse[1]!(10_000); expect(await both[1]!).toMatchObject({ code: "rate_limited", retryAfterMs: 7_200_000 });
  f.advance(3_600_000);
  expect(await refusal(f.read())).toMatchObject({ code: "rate_limited", retryAfterMs: 3_600_000 });
  expect(f.calls).toHaveLength(2);
  f.advance(3_600_000);
  void f.read().catch(() => undefined);
  await until(() => f.calls.length === 3);
  expect(f.calls).toHaveLength(3);
});

test("a Retry-After is never shortened, and one no timer could hold is cut to the longest it can", () => {
  expect([retryAfterMs("7200", 0), retryAfterMs(new Date(10_800_000).toUTCString(), 0), retryAfterMs("0", 0), retryAfterMs("99999999999", 0), retryAfterMs("soon", 0)]).toEqual([7_200_000, 10_800_000, 1_000, 2 ** 31 - 1, null]);
});

test("a terminal opener cannot join a pending live snapshot", async () => {
  const gates: ((page: CloudTranscriptPage) => void)[] = [];
  const pipeline = lane(), f = reader(() => new Promise(resolve => gates.push(resolve)), { pipeline });
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const early = f.read({ limit: 100 }); await settle();
  Object.assign(pipeline.runs[0]!.attempts[0]!, { state: "passed", completedAt: AT });
  const late = f.read({ limit: 100 }); await settle();
  expect(gates).toHaveLength(2);
  gates[0]!(page([said("1", "midway")])); gates[1]!(page([said("1", "midway"), said("2", "the final step")]));
  expect(await early).toMatchObject({ live: true, steps: [{ id: "1" }] });
  expect(await late).toMatchObject({ live: false, steps: [{ id: "1" }, { id: "2" }] });
});

/* ── Continuations ── */

test("a provider's continuation leaves sealed, comes back whole, and serves its own task and installation only", async () => {
  const provider = JSON.stringify({ account: loginSecrets[1], token: loginSecrets[0], after: 7 });
  const asked = (over: Record<string, unknown> = {}, positions = sealedPositions()) => reader(async input => ({ entries: [said("1", "x")], before: input.before === null ? provider : input.before, scrub: value => value }), { pipeline: lane("claude-cloud", over), positions });
  const f = asked(), first = await f.read();
  expect(first.before).toMatch(/^[A-Za-z0-9_-]+$/);
  for (const secret of loginSecrets) for (const form of [secret, Buffer.from(secret).toString("base64").slice(0, -4)]) expect(JSON.stringify(first)).not.toContain(form);
  // The provider reads its own words again; one that repeats itself ends the way back.
  expect((await f.read({ before: first.before })).before).toBeNull();
  expect(f.calls.map(call => call.before)).toEqual([null, provider]);
  const positions = sealedPositions(), here = asked({}, positions), elsewhere = asked({ taskId: "cse_fixture0002" }, positions);
  const sealed = (await here.read()).before!;
  for (const [other, before] of [[elsewhere, sealed], [asked(), sealed], [here, `${sealed[0] === "A" ? "B" : "A"}${sealed.slice(1)}`], [here, "older"]] as const) {
    const calls = other.calls.length;
    expect((await refusal(other.read({ before }))).code).toBe("position_lost");
    expect(other.calls).toHaveLength(calls);
  }
});

test("a changed login is refused, and so is an account the project may no longer use", async () => {
  expect((await refusal(reader(async () => { throw new HostedLoginChanged("Claude Cloud"); }).read())).code).toBe("login_changed");
  const f = reader(async () => page([]), { account: () => null });
  expect((await refusal(f.read())).code).toBe("account_unavailable");
  expect(f.calls).toHaveLength(0);
});

test("the account is judged again before each remote read, so one swapped meanwhile stops it", async () => {
  let current = account();
  const f = reader(async input => { current = account("account-a", "home-b"); input.assertCurrent(); return page([]); }, { account: () => current });
  expect((await refusal(f.read())).code).toBe("account_unavailable");
});

test.each([
  ["an unknown lane", null, {}],
  ["another stage", undefined, { stageId: "other" }],
  ["another attempt", undefined, { attempt: 2 }],
  ["a stage that moved to this machine", lane("claude-cloud", { fallback: { at: AT, reason: "x" } }), {}],
  ["a task without a session", lane("claude-cloud", { thread: undefined }), {}],
] as const)("%s has no cloud session to read", async (_name, pipeline, overrides) => {
  const f = reader(async () => page([]), { pipeline });
  expect((await refusal(f.read(overrides))).code).toBe("not_found");
  expect(f.calls).toHaveLength(0);
});

test("provider failures carry no provider text", async () => {
  const error = await refusal(reader(async () => { throw new HostedCloudError("private provider words", "invalid"); }).read());
  expect({ code: error.code, message: error.message }).toEqual({ code: "unavailable", message: "The provider did not answer the read" });
});

test("a page over the byte limit is asked for again with fewer steps", async () => {
  const f = reader(async input => { if (input.limit > 6) throw new HostedReplyTooLarge("Claude Cloud"); return page([said("1", "fits")]); });
  expect((await f.read({ limit: 100 })).steps).toHaveLength(1);
  expect(f.calls.map(call => call.limit)).toEqual([100, 25, 6]);
  expect((await refusal(reader(async () => { throw new HostedReplyTooLarge("Claude Cloud"); }).read({ limit: 1 }))).code).toBe("unavailable");
});

test("identical reads share one request, two run at once, and the rest wait their turn", async () => {
  const gates: (() => void)[] = [];
  const f = reader(input => new Promise(resolve => gates.push(() => resolve(page([said(input.before ?? "new", "x")])))));
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const reads = [f.read(), f.read(), f.read({ before: "a" }), f.read({ before: "b" })];
  await settle();
  expect(f.calls.map(call => call.before)).toEqual([null, "a"]);
  gates[0]!(); await settle();
  expect(f.calls.map(call => call.before)).toEqual([null, "a", "b"]);
  gates[1]!(); gates[2]!();
  expect((await Promise.all(reads)).map(reply => reply.steps[0]!.id)).toEqual(["new", "new", "a", "b"]);
  // Nothing is kept: the same question later is a new request.
  const again = f.read(); await settle(); gates[3]!(); await again;
  expect(f.calls).toHaveLength(4);
});

test("a read stops at the provider once every window that asked is gone, and frees its slot", async () => {
  const f = reader(input => new Promise((_resolve, reject) => input.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true })));
  const first = new AbortController(), second = new AbortController(), queued = new AbortController();
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const reads = [f.read({ signal: first.signal }), f.read({ signal: second.signal }), f.read({ before: "a", signal: second.signal }), f.read({ before: "b", signal: queued.signal })].map(refusal);
  await until(() => f.calls.length === 2);
  first.abort(); await settle();
  expect(f.calls[0]!.signal.aborted).toBe(false);
  queued.abort(); second.abort();
  await Promise.all(reads);
  expect(f.calls.map(call => call.signal.aborted)).toEqual([true, true]);
  void f.read().catch(() => undefined); void f.read({ before: "c" }).catch(() => undefined);
  await until(() => f.calls.length === 4);
  expect(f.calls).toHaveLength(4);
});

/* ── What this machine keeps ── */

const WHO = "a".repeat(64), SOMEBODY_ELSE = "b".repeat(64);
/** A session of numbered steps, a folder that outlives its readers, and everything a case may take away. */
function kept(runtime: CloudRuntime = "claude-cloud") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-kept-")), folder = path.join(root, "cloud-conversations");
  const f = { last: 0, silent: false, down: null as Error | null, expired: null as { positions: string; error: Error } | null, newest: null as Error | null, who: WHO as string | undefined, present: { state: "somebody", who: WHO } as CloudSignIn, standing: { kind: "present", account: account() } as AccountStanding, usable: true,
    pipeline: lane(runtime, { claudeSubmission: { nonce: "n" } }), calls: [] as CloudTranscriptInput[], open: null as string | null, clock: 1_000_000 };
  const row = (n: number) => runtime === "claude-cloud" ? said(String(n), `step ${n}`) : entry(String(n), { type: "commandExecution", id: String(n), command: `step ${n}`, status: f.open === String(n) ? "inProgress" : "completed" });
  const viewer = (over: { signedIn?: null } = {}) => {
    const call = createCloudTranscriptReader({ pipeline: () => f.pipeline, account: () => f.usable ? account() : null, standing: () => f.standing, now: () => f.clock, positions: sealedPositions(Buffer.alloc(32, 7)), store: createCloudTranscriptStore({ directory: () => folder, owns: () => true, now: () => f.clock }),
      client: () => ({ ...(over.signedIn === null ? {} : { signedIn: async () => f.present }), readTranscript: async (input: CloudTranscriptInput) => {
        f.calls.push(input);
        if (f.silent) await new Promise((_resolve, reject) => { input.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true }); });
        if (f.down) throw f.down;
        if (input.before !== null && input.before === f.expired?.positions) throw f.expired.error;
        if (input.before === null && f.newest) throw f.newest;
        const end = input.before === null ? f.last : Number(input.before.slice(1)), begin = Math.max(1, end - input.limit + 1);
        return { entries: Array.from({ length: end - begin + 1 }, (_, index) => row(end - index)), before: begin > 1 ? `c${begin - 1}` : null, scrub: (value: string) => value, ...(f.who ? { who: f.who } : {}) };
      } }) as unknown as CloudStageClient });
    return (over: Partial<Parameters<typeof call>[0]> = {}) => call({ pipelineId: "lane-1", stageId: "build", attempt: 1, before: null, limit: 20, signal: new AbortController().signal, ...over });
  };
  return Object.assign(f, { viewer, folder, close: () => fs.rmSync(root, { recursive: true, force: true }) });
}
const ids = (reply: { steps: CloudTranscriptStep[] }) => reply.steps.map(step => Number(step.id));
const span = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

test("an opened conversation is answered from this machine at once, and further back without the provider while nothing is missing", async () => {
  const f = kept(); f.last = 50;
  try {
    const first = f.viewer();
    expect((await first({ first: true })).stored).toBeUndefined();
    await first({ before: (await first({ first: true })).before });
    const asked = f.calls.length, next = f.viewer(), opened = await next({ first: true });
    expect({ ids: ids(opened), live: opened.live, stored: opened.stored }).toEqual({ ids: span(31, 50), live: true, stored: { at: 1_000_000 } });
    expect(ids(await next({ before: opened.before }))).toEqual(span(11, 30));
    expect(f.calls).toHaveLength(asked);
    // The refresh of a running stage always asks.
    expect((await next()).stored).toBeUndefined();
    expect(f.calls).toHaveLength(asked + 1);
  } finally { f.close(); }
});

test("a gap is read when the provider answers, and stepped over with a word when it does not", async () => {
  const f = kept(); f.last = 10;
  try {
    const read = f.viewer();
    await read(); f.last = 100; await read();
    const opened = await f.viewer()({ first: true });
    expect(ids(opened)).toEqual(span(81, 100));
    for (const down of [new HostedCloudError("x", "unavailable"), new HostedSignedOut("Claude Cloud"), new HostedRateLimit("x", "unavailable", 1)]) {
      f.down = down; f.clock += 60_000;
      const over = await f.viewer()({ before: opened.before });
      expect({ ids: ids(over), gap: over.gap, before: over.before }).toEqual({ ids: span(1, 10), gap: true, before: null });
    }
    f.down = null; f.clock += 60_000;
    const healed = await f.viewer()({ before: opened.before });
    expect({ ids: ids(healed), gap: healed.gap }).toEqual({ ids: span(61, 80), gap: undefined });
    // At the oldest step there is nothing beyond to step to, so the refusal is said.
    f.last = 200;
    const other = kept(); other.last = 90;
    try { const alone = await other.viewer()(); other.down = new HostedCloudError("x", "unavailable"); expect((await refusal(other.viewer()({ before: alone.before }))).code).toBe("unavailable"); } finally { other.close(); }
  } finally { f.close(); }
});

test("a command kept as running is asked for again on the way back, and stands as it is when nobody answers", async () => {
  const f = kept("codex-cloud"); f.last = 40; f.open = "15";
  try {
    const read = f.viewer(), opened = await read({ first: true });
    await read({ before: opened.before });
    f.open = null;
    const again = await f.viewer()({ before: opened.before });
    expect(again.steps.some(step => step.open)).toBe(false);
    f.open = "15"; f.down = new HostedCloudError("x", "unavailable");
    expect(ids(await f.viewer()({ before: opened.before }))).toEqual(span(1, 20));
  } finally { f.close(); }
});

test.each([
  ["the same person", { state: "somebody", who: WHO }, "shown"],
  ["nobody signed in", { state: "nobody" }, "shown"],
  ["somebody else", { state: "somebody", who: SOMEBODY_ELSE }, "login_changed"],
  ["a sign-in that names no user", { state: "somebody", who: null }, "login_changed"],
  ["a sign-in that cannot be read", { state: "unknown" }, "unavailable"],
] as const)("kept steps and %s", async (_name, present, outcome) => {
  const f = kept(); f.last = 50;
  try {
    const opened = await f.viewer()();
    f.present = present; f.down = new HostedCloudError("x", "unavailable");
    const asked = f.calls.length;
    for (const over of [{ first: true }, { before: opened.before }]) {
      const said = await f.viewer()(over).then(reply => reply.stored || reply.gap ? "shown" : "live", (error: CloudTranscriptRefusal) => error.code);
      // The first page is all that is kept, so further back only the provider could answer.
      expect(said).toBe("first" in over || outcome === "login_changed" ? outcome : "unavailable");
    }
    if (outcome === "login_changed") expect(f.calls).toHaveLength(asked);
  } finally { f.close(); }
});

test("kept steps of an account the project may not use are refused, and those of a removed account are shown", async () => {
  const f = kept(); f.last = 5;
  try {
    await f.viewer()();
    f.usable = false;
    f.standing = { kind: "forbidden" };
    expect((await refusal(f.viewer()({ first: true }))).code).toBe("account_unavailable");
    f.standing = { kind: "removed" };
    expect(ids(await f.viewer({ signedIn: null })({ first: true }))).toEqual(span(1, 5));
    expect((await refusal(f.viewer()())).code).toBe("account_unavailable");
    expect(f.calls).toHaveLength(1);
  } finally { f.close(); }
});

test("a session that is gone, a signed-out account and a silent provider are three different refusals", async () => {
  const ended = lane("claude-cloud", { phase: "completed", claudeSubmission: { nonce: "n" } }, { state: "passed", completedAt: AT }), code = async (error: Error, pipeline?: Pipeline) => (await refusal(reader(async () => { throw error; }, { pipeline }).read())).code;
  expect(await code(new HostedSessionGone("x", "invalid"), ended)).toBe("session_gone");
  // While the engine still watches it, one such answer proves nothing.
  expect(await code(new HostedSessionGone("x", "invalid"))).toBe("unavailable");
  expect(await code(new HostedSignedOut("Claude Cloud"))).toBe("account_unavailable");
  expect(await code(new HostedCloudError("Claude Cloud login was refused", "account-limit"))).toBe("account_unavailable");
  expect(await code(new HostedCloudError("x", "cloud-limit"))).toBe("unavailable");
});

test("once the provider names another sender, nothing kept under the first sign-in is left and it is not let in again", async () => {
  const f = kept(); f.last = 5;
  try {
    await f.viewer()();
    f.down = new HostedLoginChanged("Claude Cloud", SOMEBODY_ELSE);
    expect((await refusal(f.viewer()())).code).toBe("login_changed");
    const files = fs.readdirSync(f.folder).map(name => fs.readFileSync(path.join(f.folder, name), "utf8"));
    expect([files.length, files.join("").includes("step 1")]).toEqual([1, false]);
    f.down = null;
    await f.viewer()({ first: true }).catch(() => undefined);
    expect(f.calls.at(-1)!.provenBy).toBe(SOMEBODY_ELSE);
  } finally { f.close(); }
});

test("a finished Codex stage opens on its kept steps when the provider never answers, and somebody else is still refused", async () => {
  const f = kept("codex-cloud"); f.last = 50;
  f.pipeline = lane("codex-cloud", { phase: "completed" }, { state: "passed", completedAt: AT });
  try {
    const live = await f.viewer()(), asked = f.calls.length;
    await f.viewer()({ before: live.before });
    f.silent = true;
    const opened = await f.viewer()({ first: true });
    expect({ ids: ids(opened), stored: opened.stored, live: opened.live, asked: f.calls.length - asked, stopped: f.calls.at(-1)!.signal.aborted }).toEqual({ ids: span(31, 50), stored: { at: 1_000_000 }, live: false, asked: 2, stopped: true });
    expect(ids(await f.viewer()({ before: opened.before }))).toEqual(span(11, 30));
    f.present = { state: "somebody", who: SOMEBODY_ELSE };
    expect((await refusal(f.viewer()({ first: true }))).code).toBe("login_changed");
  } finally { f.close(); }
}, 30_000);

test("a file holds only what the window shows: no secret, no login and no continuation of the provider's", async () => {
  const f = kept(); f.last = 1;
  try {
    const secrets = [planted.provider, planted.forge, planted.basic, ...loginSecrets], cursor = JSON.stringify({ after: loginSecrets[0] });
    const read = createCloudTranscriptReader({ pipeline: () => f.pipeline, account: () => account(), now: () => 1, positions: sealedPositions(Buffer.alloc(32, 7)), store: createCloudTranscriptStore({ directory: () => f.folder, owns: () => true }),
      client: () => ({ readTranscript: async () => ({ entries: [said("1", `The value is ${[planted.provider, planted.forge, ...loginSecrets].join(" and ")}, ${[FIELD.password, planted.provider].join("=")}, Authorization: Basic ${planted.basic}`)], before: cursor, who: WHO, scrub: (value: string) => withoutSecrets(value, loginSecrets) }) }) as unknown as CloudStageClient });
    const reply = await read({ pipelineId: "lane-1", stageId: "build", attempt: 1, before: null, limit: 20, signal: new AbortController().signal });
    const name = fs.readdirSync(f.folder)[0]!, bytes = fs.readFileSync(path.join(f.folder, name), "utf8");
    expect(JSON.parse(bytes.split("\n")[1]!).step).toEqual(reply.steps[0]!);
    for (const secret of [...secrets, "lane-1", "account-a", "home-a"]) for (const form of [secret, Buffer.from(secret).toString("base64").slice(0, -4)]) expect(`${name}\n${bytes}`).not.toContain(form);
    expect(name).toBe(cloudConversationFile({ pipeline: "lane-1", stage: "build", attempt: 1, task: "cse_fixture0001", thread: "cse_fixture0001", turn: "turn" }));
  } finally { f.close(); }
});

test.each([
  ["refused", new HostedCloudError("x", "invalid"), "passed"],
  ["said to be gone", new HostedSessionGone("x", "invalid"), "passed"],
  ["refused in a running stage", new HostedCloudError("x", "invalid"), "running"],
] as const)("a kept position the provider no longer takes is walked around from the newest step: %s", async (_name, error, state) => {
  const f = kept(); f.last = 300;
  if (state === "passed") f.pipeline = lane("claude-cloud", { phase: "completed", claudeSubmission: { nonce: "n" } }, { state, completedAt: AT });
  try {
    await f.viewer()({ limit: 100 });
    f.expired = { positions: "c200", error };
    const read = f.viewer(), opened = await read({ first: true, limit: 100 }), seen = ids(opened);
    f.calls.length = 0;
    for (let before = opened.before; before !== null;) { const page = await read({ before, limit: 100 }); expect(page.gap).toBeUndefined(); seen.unshift(...ids(page)); before = page.before; }
    expect(seen).toEqual(span(1, 300));
    // The refused position once, and one page of the newest steps that reaches past it.
    expect(f.calls.map(({ before, limit }) => [before, limit])).toEqual([["c200", 100], [null, 500]]);
    // It is healed for every later opening, without the provider.
    f.down = new HostedCloudError("x", "unavailable");
    expect(ids(await f.viewer()({ before: opened.before, limit: 100 }))).toEqual(span(101, 200));
  } finally { f.close(); }
});

test("an outage is not taken for a refused position, and somebody else is not let in by the walk", async () => {
  const f = kept(); f.last = 300;
  try {
    const opened = await f.viewer()({ limit: 100 });
    f.down = new HostedCloudError("x", "unavailable"); f.calls.length = 0;
    expect((await refusal(f.viewer()({ before: opened.before, limit: 100 }))).code).toBe("unavailable");
    expect(f.calls).toHaveLength(1);
    f.down = null; f.expired = { positions: "c200", error: new HostedCloudError("x", "invalid") };
    f.newest = new HostedLoginChanged("Claude Cloud");
    expect((await refusal(f.viewer()({ before: opened.before, limit: 100 }))).code).toBe("login_changed");
  } finally { f.close(); }
});
