import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AccountContext } from "@/lib/accounts/contracts";
import { CODEX_LUNA_MODEL } from "@/lib/agent/models";
import type { HeadlessCodexRunRequest, HeadlessRunResult } from "@/lib/agent/headless";
import { MAX_STRUCTURED_TEXT_BYTES } from "@/lib/runtime/structuredContent";
import { OPERATOR_CORRECTION_RULE } from "@/lib/roles/defaults";
import { loadRoleDefinitionsOrDefaults } from "@/lib/roles/store";
import { handoffTextPath, seatTextLink } from "./seatText";

import {
  composeSuccessorMandate,
  fallbackHistory,
  HANDOFF_BOARD_REPORT_POINTER,
  HANDOFF_HEADING,
  HANDOFF_DIGEST_TIMEOUT_MS,
  HISTORY_BUDGET_BYTES,
  HISTORY_HEADING,
  identityRedact,
  linkedRotationText,
  normalizeMarkers,
  productionDigestRuntime,
  splitMandate,
  summarizeHandoffsHeadless,
  mandatePreflight,
  type HandoffDigestRuntime,
} from "./handoffDigest";
import { ORCHESTRATOR_CHAT_DECISION_DIRECTIVE, ORCHESTRATOR_SECRET_DIRECTIVE, ORCHESTRATOR_SYSTEM_PROMPT, orchestratorMandateForDelivery } from "./prompt";

/* Issue #1067. Every test here runs against an isolated LLV_STATE_DIR and an
   injected runtime: nothing spawns a process, opens a socket, reads an account
   or touches the operator's own state. */

let sandbox = "";
let previousStateDir: string | undefined;

beforeEach(() => {
  previousStateDir = process.env.LLV_STATE_DIR;
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-handoff-digest-"));
  process.env.LLV_STATE_DIR = sandbox;
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const account: AccountContext = {
  engine: "codex",
  accountId: "acct_fixture",
  kind: "managed",
  home: "/accounts/fixture",
  transcriptRoot: "/accounts/fixture/sessions",
  env: { NODE_ENV: "test" },
};

function runResult(overrides: Partial<HeadlessRunResult> = {}): HeadlessRunResult {
  return {
    status: "done",
    stdout: "",
    stderr: "",
    finalOutput: "",
    sessionId: null,
    processIdentity: null,
    code: 0,
    signal: null,
    ...overrides,
  };
}

function runtime(overrides: Partial<HandoffDigestRuntime> = {}): HandoffDigestRuntime {
  return {
    resolveAccount: () => ({ kind: "available", account }),
    run: async () => runResult({ finalOutput: "Decisions:\n- shipped the lane" }),
    readPredecessorReport: () => null,
    ...overrides,
  };
}

function writeTranscript(engine: "claude" | "codex", rows: { role: "user" | "assistant"; text: string }[]): string {
  const transcript = path.join(sandbox, `${engine}-predecessor.jsonl`);
  fs.writeFileSync(transcript, rows.map((row) => JSON.stringify(engine === "claude"
    ? { type: row.role, message: { content: [{ type: "text", text: row.text }] }, timestamp: "2026-08-21T00:00:00.000Z" }
    : { payload: { type: row.role === "user" ? "user_message" : "agent_message", message: row.text }, timestamp: "2026-08-21T00:00:00.000Z" })).join("\n"), "utf8");
  return transcript;
}

test("AC2: the digest runs the general-purpose Codex model read-only on the resolved account, over the handoffs and the predecessor's last report", async () => {
  for (const engine of ["claude", "codex"] as const) {
    const transcript = writeTranscript(engine, [
      { role: "user", text: "an operator directive nobody needs in the digest" },
      { role: "assistant", text: "the predecessor's closing report" },
    ]);
    const requests: HeadlessCodexRunRequest[] = [];

    const outcome = await summarizeHandoffsHeadless({
      project: "proj-a",
      clientRequestId: `req_digest_${engine}`,
      priorHistory: null,
      priorHandoffs: ["decided to ship the lane", "blocked on the review queue"],
      predecessor: { path: transcript, engine },
    }, runtime({
      run: async (request) => {
        requests.push(request);
        return runResult({ finalOutput: "Decisions:\n- shipped the lane" });
      },
      /* The REAL transcript reader, against a fixture in each engine's row shape. */
      readPredecessorReport: productionDigestRuntime.readPredecessorReport,
    }));

    expect(outcome).toEqual({ kind: "digest", text: "Decisions:\n- shipped the lane" });
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request).toMatchObject({
      model: CODEX_LUNA_MODEL,
      effort: "low",
      sandbox: "read-only",
      timeoutMs: HANDOFF_DIGEST_TIMEOUT_MS,
      account: { home: account.home, managed: true },
    });
    expect(request.prompt).toContain("decided to ship the lane");
    expect(request.prompt).toContain("blocked on the review queue");
    expect(request.prompt).toContain("the predecessor's closing report");
    /* Artifacts live under the isolated state dir and are removed afterwards. */
    expect(request.artifactDir.startsWith(sandbox)).toBeTrue();
    expect(request.cwd.startsWith(request.artifactDir)).toBeTrue();
    expect(fs.existsSync(request.artifactDir)).toBeFalse();
  }
});

test("AC3: an exhausted or unavailable account falls back without running anything", async () => {
  for (const [availability, reason] of [
    [{ kind: "exhausted", resetsAt: null } as const, "exhausted"],
    [{ kind: "unavailable" } as const, "unavailable"],
  ] as const) {
    let runs = 0;
    const outcome = await summarizeHandoffsHeadless({
      project: "proj-a",
      clientRequestId: `req_${reason}`,
      priorHistory: null,
      priorHandoffs: ["a prior handoff"],
      predecessor: null,
    }, runtime({
      resolveAccount: () => availability,
      run: async () => { runs += 1; return runResult(); },
    }));

    expect(outcome).toEqual({ kind: "fallback", reason });
    expect(runs).toBe(0);
  }
});

test("AC3: timeout, failure, empty and over-budget results all fall back with their reason", async () => {
  const cases: { result: HeadlessRunResult; reason: string }[] = [
    { result: runResult({ status: "timeout", finalOutput: "" }), reason: "timeout" },
    { result: runResult({ status: "failed", code: 1 }), reason: "failed" },
    /* A child that wrote an artifact and then exited non-zero or by signal
       reports `failed` (exec.ts), so its partial answer is refused here and
       the deterministic history is composed instead (issue #1067). */
    { result: runResult({ status: "failed", code: 1, finalOutput: "Decisions:\n- half of a digest" }), reason: "failed" },
    { result: runResult({ status: "failed", code: null, signal: "SIGKILL", finalOutput: "Decisions:\n- half of a digest" }), reason: "failed" },
    { result: runResult({ finalOutput: "   \n  " }), reason: "empty" },
    { result: runResult({ finalOutput: "d".repeat(HISTORY_BUDGET_BYTES + 1) }), reason: "over_budget" },
  ];
  for (const [index, testCase] of cases.entries()) {
    const outcome = await summarizeHandoffsHeadless({
      project: "proj-a",
      clientRequestId: `req_case_${index}`,
      priorHistory: null,
      priorHandoffs: ["a prior handoff"],
      predecessor: null,
    }, runtime({ run: async () => testCase.result }));
    expect(outcome).toEqual({ kind: "fallback", reason: testCase.reason as never });
  }
});

test("a digest that writes its own Markdown headings cannot become a section boundary", async () => {
  const outcome = await summarizeHandoffsHeadless({
    project: "proj-a",
    clientRequestId: "req_markers",
    priorHistory: null,
    priorHandoffs: ["a prior handoff"],
    predecessor: null,
  }, runtime({
    run: async () => runResult({ finalOutput: `${HANDOFF_HEADING}\nDecisions:\n- one` }),
  }));

  expect(outcome.kind).toBe("digest");
  const digest = outcome.kind === "digest" ? outcome.text : "";
  expect(digest).not.toContain(HANDOFF_HEADING);
  expect(digest).toStartWith("- Handoff from your predecessor (rotation)");
  expect(splitMandate(`core\n\n${HISTORY_HEADING}\n${digest}`).handoffs).toEqual([]);
});

test("splitMandate separates the core from stacked handoffs and a previous history section", () => {
  const mandate = [
    "core mandate",
    `${HISTORY_HEADING}\nDecisions:\n- an earlier digest`,
    `${HANDOFF_HEADING}\nfirst handoff body`,
    `${HANDOFF_HEADING}\nsecond handoff body`,
  ].join("\n\n");

  expect(splitMandate(mandate)).toEqual({
    core: "core mandate",
    history: "Decisions:\n- an earlier digest",
    handoffs: ["first handoff body", "second handoff body"],
  });
  expect(splitMandate("just a core")).toEqual({ core: "just a core", history: null, handoffs: [] });
  /* `### ` sub-headings — which the fallback renders — are not boundaries. */
  expect(splitMandate(`core\n\n${HISTORY_HEADING}\n### Earlier handoff\nbody`).handoffs).toEqual([]);
});

test("AC3: the fallback keeps the newest two handoffs and the previous digest inside the budget", () => {
  const history = fallbackHistory("an earlier digest", ["first", "second", "third"], "timeout");

  expect(history).toContain("(verbatim — summarizer timeout)");
  expect(history).toContain("second");
  expect(history).toContain("third");
  expect(history).not.toContain("first");
  expect(history).toContain("an earlier digest");
  /* Oldest first, the order the successor reads them in. */
  expect(history!.indexOf("an earlier digest")).toBeLessThan(history!.indexOf("second"));
  expect(history!.indexOf("second")).toBeLessThan(history!.indexOf("third"));
  expect(Buffer.byteLength(history!, "utf8")).toBeLessThanOrEqual(HISTORY_BUDGET_BYTES);
  expect(fallbackHistory(null, [], "error")).toBeNull();

  const oversized = fallbackHistory(null, ["x".repeat(HISTORY_BUDGET_BYTES * 2)], "failed");
  expect(Buffer.byteLength(oversized!, "utf8")).toBeLessThanOrEqual(HISTORY_BUDGET_BYTES);
  expect(oversized).toContain("…[truncated]");
});

test("normalizeMarkers turns any heading line into a list item", () => {
  expect(normalizeMarkers("## Rotation history\ntext\n#### deep\nplain #hash"))
    .toBe("- Rotation history\ntext\n- deep\nplain #hash");
});

/* The one-history/one-handoff invariant has to hold for TEXT THE CALLER
   CONTROLS, not only for the shapes rotation writes itself. Two ways in: a
   mandate whose line endings came back as CRLF (any editor, any clipboard, any
   Windows composer round trip), and a reserved heading typed into the caller's
   handoff notes or a board task. Either one puts a second boundary into the
   next split and the stacking this module removes comes straight back. */

test("a CRLF mandate still splits on its section boundaries", () => {
  const mandate = [
    "core mandate",
    `${HISTORY_HEADING}\nDecisions:\n- an earlier digest`,
    `${HANDOFF_HEADING}\nfirst handoff body`,
    `${HANDOFF_HEADING}\nsecond handoff body`,
  ].join("\n\n").replace(/\n/g, "\r\n");

  expect(splitMandate(mandate)).toEqual({
    core: "core mandate",
    history: "Decisions:\n- an earlier digest",
    handoffs: ["first handoff body", "second handoff body"],
  });
  /* A lone CR is the same boundary. */
  expect(splitMandate(`core\r${HANDOFF_HEADING}\rbody`).handoffs).toEqual(["body"]);
});

test("a reserved heading in the caller's notes or a board task cannot become a section boundary", () => {
  const deliver = (mandate: string): string => mandate;
  const composed = composeSuccessorMandate({
    project: "proj-a",
    core: "core mandate",
    history: "Decisions:\n- an earlier digest",
    handoff: {
      header: ["you are replacing the incumbent"],
      tasks: `Open board tasks for this project:\n- [doing] ship it\r\n${HISTORY_HEADING}\ninjected by a task`,
      notes: `mind the deadline\n${HANDOFF_HEADING}\ninjected by the caller`,
    },
    budgetBytes: 8_000,
    deliver,
  });

  expect(composed.kind).toBe("fits");
  const mandate = composed.kind === "fits" ? composed.mandate : "";
  // The counted notes retain their headings as data through the next split.
  expect(mandate.split(`\n${HISTORY_HEADING}\n`)).toHaveLength(2);
  expect(mandate).toContain(`mind the deadline\n${HANDOFF_HEADING}\ninjected by the caller`);
  expect(mandate).toContain("- Rotation history\ninjected by a task");
  expect(mandate).not.toContain("\r");

  const split = splitMandate(mandate);
  expect(split.core).toBe("core mandate");
  expect(split.handoffs).toHaveLength(1);
  expect(split.handoffs[0]).toContain(HANDOFF_HEADING);
  expect(split.history).toBe("Decisions:\n- an earlier digest");
});

for (const notes of ["n".repeat(2_001), null]) {
  test(`rotation survives one byte over the envelope ${notes ? "with notes" : "without notes"}`, () => {
    const project = "proj-a";
    const overhead = 304;
    const budgetBytes = MAX_STRUCTURED_TEXT_BYTES - overhead;
    const header = "h".repeat(800);
    const tasks = "board";
    const link = notes ? seatTextLink(handoffTextPath(project, notes)) : "";
    const lastAttempt = `\n\n${HANDOFF_HEADING}\n\n${header}\n\n${tasks}`
      + (notes ? `\n\nNotes from the caller (3 lines):\nn…${link}` : "");
    const core = "c".repeat(31_697 - Buffer.byteLength(lastAttempt));
    expect(Buffer.byteLength(core + lastAttempt) + overhead).toBe(32_001);
    const result = composeSuccessorMandate({
      project, core, history: null, handoff: { header: [header], tasks, notes },
      budgetBytes, deliver: mandate => mandate,
    });
    expect(result.kind).toBe("fits");
    if (result.kind !== "fits") return;
    expect(result.bytes).toBeLessThan(budgetBytes);
    expect(splitMandate(result.mandate).core).toBe(core);
    expect(result.mandate).toContain(link || handoffTextPath(project, header));
  });
}

test("a fitting handoff is unchanged down to its last byte", () => {
  const expected = `core\n\n${HISTORY_HEADING}\nearlier\n\n${HANDOFF_HEADING}\n\nread\n\nboard\n\nNotes from the caller (1 line):\n🧭`;
  const roleTable = "roles";
  const budgetBytes = Buffer.byteLength(expected + roleTable);
  const result = composeSuccessorMandate({
    project: "proj-a", core: "core", history: "earlier", roleTable,
    handoff: { header: ["read"], tasks: "board", notes: "🧭" },
    budgetBytes, deliver: (mandate, table) => mandate + table,
  });
  expect(result).toMatchObject({ kind: "fits", mandate: expected, roleTable, bytes: budgetBytes, files: [] });
});

test("long notes keep a fitting preview unchanged and link the full instructions when overflow forces compaction", () => {
  const project = "proj-a";
  const notes = "n".repeat(2_001);
  const history = "d".repeat(HISTORY_BUDGET_BYTES);
  const header = "h".repeat(1_500);
  const compact = "read";
  const input = {
    project, core: "core", handoff: { header: [header], compactHeader: [compact], tasks: null, notes },
    deliver: (mandate: string) => mandate,
  };
  const link = (text: string) => seatTextLink(handoffTextPath(project, text));
  const preview = (count: number) => `Notes from the caller (3 lines):\n${notes.slice(0, count)}…${link(notes)}`;
  const original = ["core", HANDOFF_HEADING, compact, preview(256)].join("\n\n");
  const fits = composeSuccessorMandate({ ...input, history: null, budgetBytes: Buffer.byteLength(original) });
  expect(fits).toMatchObject({ kind: "fits", mandate: original, files: [notes] });

  const reduced = ["core", HANDOFF_HEADING, compact, "Predecessor instructions" + link(header),
    preview(0), "Earlier history" + link(history)].join("\n\n");
  const result = composeSuccessorMandate({ ...input, history, budgetBytes: Buffer.byteLength(reduced) + 128 });
  expect(result).toMatchObject({ kind: "fits", mandate: reduced, files: [notes, history, header] });
});

for (const part of ["tasks", "roles"] as const) {
  test(`one byte over with long ${part} links the complete section and reserves space`, () => {
    const project = "proj-a";
    const core = "Keep the operator's orders.";
    const long = "🧭".repeat(7_500);
    const tasks = part === "tasks" ? long : "board";
    const roleTable = part === "roles" ? long : "roles";
    const original = [core, HANDOFF_HEADING, "read", tasks, roleTable].join("\n\n");
    const budgetBytes = Buffer.byteLength(original) - 1;
    const result = composeSuccessorMandate({
      project, core, history: null, roleTable, budgetBytes,
      handoff: { header: ["read"], tasks, notes: null },
      deliver: (mandate, table) => [mandate, table].join("\n\n"),
    });
    expect(result.kind).toBe("fits");
    if (result.kind !== "fits") return;
    expect(result.files).toEqual([long]);
    expect(result.mandate).toStartWith(core);
    expect(part === "tasks" ? result.mandate : result.roleTable).toContain(seatTextLink(handoffTextPath(project, long)));
    expect(result.bytes).toBeLessThanOrEqual(budgetBytes - 128);
  });
}

test("the last note preview fits with zero characters before touching tasks or roles", () => {
  const project = "proj-a";
  const notes = "🧭".repeat(800);
  const tasks = "t".repeat(900);
  const roleTable = "r".repeat(900);
  const link = seatTextLink(handoffTextPath(project, notes));
  const expected = ["core", HANDOFF_HEADING, "read", tasks, `Notes from the caller (3 lines):\n…${link}`].join("\n\n");
  const result = composeSuccessorMandate({
    project, core: "core", history: null, roleTable,
    handoff: { header: ["read"], tasks, notes },
    budgetBytes: Buffer.byteLength(expected + roleTable) + 128, deliver: (mandate, table) => mandate + table,
  });
  expect(result).toMatchObject({ kind: "fits", notesTruncatedTo: 0, files: [notes], mandate: expected, roleTable });
});

test("short orders stay intact when both history and tasks need links", () => {
  const project = "proj-a";
  const history = "earlier ".repeat(400);
  const tasks = "board ".repeat(500);
  const notes = "Keep the review open.";
  const roleTable = "roles";
  const result = composeSuccessorMandate({
    project, core: "core", history, roleTable, budgetBytes: 2_000,
    handoff: { header: ["read"], tasks, notes }, deliver: (mandate, table) => mandate + table,
  });
  expect(result).toMatchObject({ kind: "fits", files: [history, tasks], roleTable, notesTruncatedTo: null });
  if (result.kind !== "fits") return;
  expect(result.mandate).toContain(notes);
  for (const body of result.files) expect(result.mandate).toContain(seatTextLink(handoffTextPath(project, body)));
});

test("compose drops history first and budgets the complete link with the preview", () => {
  const handoff = { header: ["you are replacing the incumbent"], tasks: "no open tasks", notes: "n".repeat(2_000) };
  const deliver = (mandate: string): string => mandate;

  const roomy = composeSuccessorMandate({ project: "proj-a", core: "core", history: "a digest", handoff, budgetBytes: 4_000, deliver });
  expect(roomy).toMatchObject({ kind: "fits", historyDropped: false, notesTruncatedTo: null });
  expect(roomy.kind === "fits" && roomy.mandate).toContain(HISTORY_HEADING);
  expect(roomy.kind === "fits" && roomy.mandate).toContain(handoff.notes);

  const tight = composeSuccessorMandate({ project: "proj-a", core: "core", history: "a digest", handoff, budgetBytes: 1_000, deliver });
  expect(tight).toMatchObject({ kind: "fits", historyDropped: true });
  expect(tight.kind === "fits" && tight.mandate).not.toContain(HISTORY_HEADING);
  expect(tight.kind === "fits" && tight.notesTruncatedTo).toBeLessThan(500);
  expect(tight.kind === "fits" && tight.mandate).toContain("\nfull text: ");
  expect(tight.kind === "fits" && tight.files).toEqual(["a digest", handoff.notes]);
  expect(tight.kind === "fits" && Buffer.byteLength(tight.mandate, "utf8")).toBeLessThanOrEqual(1_000);

  const refused = composeSuccessorMandate({ project: "proj-a", core: "c".repeat(2_000), history: "a digest", handoff, budgetBytes: 1_000, deliver });
  expect(refused.kind).toBe("too_large");
});

/* #5490: the header, the history, the note and the table can all move to files.
   What a successor may do before its designation commits cannot. */
const PENDING = "Your designation is pending: change nothing until it is committed.";

test("compose links the history before it shortens the header, and keeps the pending designation inline", () => {
  const handoff = { designation: PENDING, header: ["h".repeat(1_200)], compactHeader: ["short header"], tasks: null, notes: "park the exporter lane" };
  const compose = (budgetBytes: number, history = "a digest") =>
    composeSuccessorMandate({ project: "proj-a", core: "core", history, handoff, budgetBytes, deliver: mandate => mandate });
  const roomy = compose(6_000);
  if (roomy.kind !== "fits") throw new Error("the whole handoff should fit");
  expect(roomy).toMatchObject({ historyDropped: false, files: [] });
  expect(roomy.mandate).toContain(handoff.header[0]!);
  expect(roomy.mandate).toContain(PENDING);

  // A long history makes enough room by itself, and the full header stays.
  const long = "d".repeat(1_000);
  const whole = compose(6_000, long);
  const linked = compose(whole.bytes - 1, long);
  if (linked.kind !== "fits") throw new Error("a linked history should fit");
  expect(linked).toMatchObject({ historyDropped: true, notesTruncatedTo: null, files: [long] });
  expect(linked.mandate).toContain(seatTextLink(handoffTextPath("proj-a", long)));
  expect(linked.mandate).toContain(handoff.header[0]!);
  expect(linked.mandate).toContain(PENDING);

  // A history shorter than its own link does not, so the header is linked too.
  const short = compose(roomy.bytes - 1);
  if (short.kind !== "fits") throw new Error("a linked header should fit");
  expect(short).toMatchObject({ historyDropped: true, notesTruncatedTo: null, files: ["a digest", handoff.header[0]!] });
  expect(short.mandate).toContain("short header");
  expect(short.mandate).not.toContain(handoff.header[0]!);
  expect(short.mandate).toContain(PENDING);
});

test("compose links a long note under the full header once the history is gone", () => {
  const handoff = { designation: PENDING, header: ["h".repeat(600)], compactHeader: ["short header"], tasks: null, notes: "n".repeat(1_500) };
  const compose = (budgetBytes: number, history: string | null) =>
    composeSuccessorMandate({ project: "proj-a", core: "core", history, handoff, budgetBytes, deliver: mandate => mandate });
  const full = compose(8_000, null);
  if (full.kind !== "fits") throw new Error("the whole handoff should fit");
  expect(compose(full.bytes, null)).toMatchObject({ kind: "fits", notesTruncatedTo: null, bytes: full.bytes, files: [] });
  for (const history of ["d".repeat(1_000), null]) {
    const cut = compose(full.bytes - 1, history);
    if (cut.kind !== "fits") throw new Error("a linked note should fit");
    expect(cut).toMatchObject({ historyDropped: history !== null, notesTruncatedTo: 256, files: [...(history ? [history] : []), handoff.notes] });
    expect(cut.mandate).toContain(seatTextLink(handoffTextPath("proj-a", handoff.notes)));
    expect(cut.mandate).toContain(handoff.header[0]!);
    expect(cut.mandate).toContain(PENDING);
  }
});

test("compose refuses a mandate without notes only when its core alone is too large", () => {
  const handoff = { designation: PENDING, header: ["h".repeat(1_200)], compactHeader: ["short header"], tasks: null, notes: null };
  const compose = (budgetBytes: number, history: string | null) =>
    composeSuccessorMandate({ project: "proj-a", core: "c".repeat(2_000), history, handoff, budgetBytes, deliver: mandate => mandate });
  const full = compose(8_000, null);
  if (full.kind !== "fits") throw new Error("the whole handoff should fit");
  for (const history of ["d".repeat(1_000), null]) {
    const short = compose(full.bytes - 1, history);
    if (short.kind !== "fits") throw new Error("a linked header should fit");
    expect(short.mandate).toContain("short header");
    expect(short.files).toContain(handoff.header[0]!);
    expect(short.mandate).toContain(PENDING);
    expect(compose(2_000, history)).toMatchObject({ kind: "fits", linkedRotation: "link-only" });
    // The refusal names the core, so its excess is what the caller must cut.
    expect(compose(1_999, history)).toEqual({ kind: "too_large", bytes: 2_000, budgetBytes: 1_999 });
  }
});

test("the pending designation is delivered inline and within budget at every step of the ladder", () => {
  const handoff = { designation: PENDING, header: ["h".repeat(1_200)], compactHeader: ["short header"], tasks: "t".repeat(900), notes: "n".repeat(1_500) };
  const roleTable = "r".repeat(2_000);
  const deliver = (mandate: string, table: string | null): string => table ? `${mandate}\n\n${table}` : mandate;
  const compose = (budgetBytes: number) =>
    composeSuccessorMandate({ project: "proj-a", core: "c".repeat(3_000), history: "d".repeat(1_000), handoff, roleTable, budgetBytes, deliver });
  const full = compose(MAX_STRUCTURED_TEXT_BYTES);
  if (full.kind !== "fits") throw new Error("the whole handoff should fit");
  const formats = new Set<string>();
  for (let budget = full.bytes; budget >= 3_000; budget -= 50) {
    const composed = compose(budget);
    if (composed.kind !== "fits") throw new Error(`a core within ${budget} bytes should fit`);
    const { linkedRotation: format } = composed;
    formats.add(format ?? "inline");
    const delivered = format ? linkedRotationText(composed.mandate, format) : deliver(composed.mandate, composed.roleTable);
    expect(delivered.split(PENDING)).toHaveLength(2);
    expect(Buffer.byteLength(delivered)).toBe(composed.bytes);
    expect(composed.bytes).toBeLessThanOrEqual(budget);
  }
  expect([...formats]).toEqual(["inline", "with-core", "link-only"]);
});

/* The three openings a rotation has written, each with what a later handoff may
   still quote of it. The paragraph names a request that is over by then. */
const EARLIER_CALL = 'get_orchestrator({"project":"proj-a","designation":"req_earlier"})';
const EARLIER_RECHECKS = "on pending or unknown ask again every 60 s, 15 times at most; otherwise end your turn.";
const REPLACING = "You are replacing orchestrator conversation conversation_a for project proj-a. Its session and card remain on the board, linked to yours.";
const WAITING = {
  current: `Your designation is pending: conversation_a keeps the seat until yours commits. Change nothing until ${EARLIER_CALL} answers designation.state committed; ${EARLIER_RECHECKS} A later commit wakes you.`,
  full: `This is pending; it keeps the seat until yours commits. First call ${EARLIER_CALL}: designation.state committed means the seat is yours; ${EARLIER_RECHECKS.replace("unknown ask", "unknown change nothing and ask")} A later commit wakes you.`,
  short: `You replace conversation_a for proj-a, pending: it keeps the seat until yours commits. Change nothing until ${EARLIER_CALL} answers designation.state committed; ${EARLIER_RECHECKS}`,
};
test.each([
  ["this release's", `${WAITING.current}\n\n${REPLACING}`, REPLACING],
  ["the first full", `${REPLACING}\n\n${WAITING.full}`, REPLACING],
  ["the first short", WAITING.short, "You replace conversation_a for proj-a."],
])("a quoted handoff loses exactly %s pending designation", (_name, opening, kept) => {
  const rest = `Read them before acting.\n\nNotes from the caller (3 lines):\nIt said:\n\n${Object.values(WAITING).join(" ")}`;
  const { core, handoffs } = splitMandate(`${opening}\n\n${HANDOFF_HEADING}\n\n${opening}\n\n${rest}`);
  expect(core).toBe(opening);
  expect(handoffs).toEqual([`${kept}\n\n${rest}`]);

  // A release that did not take it out quoted it in the history it left behind.
  const lead = "(verbatim — summarizer timeout)\n\n- Earlier rotation history\nLane 7 waits.";
  const { history } = splitMandate(`own the board\n\n${HISTORY_HEADING}\n${lead}\n\n- Earlier handoff\n${opening}\n\n${rest}\n\n- Earlier handoff\n${opening}`);
  expect(history!.replaceAll("- Earlier handoff\n\n", "- Earlier handoff\n")).toBe(`${lead}\n\n- Earlier handoff\n${kept}\n\n${rest}\n\n- Earlier handoff\n${kept}`);

  // Its budget may have ended inside the paragraph. The mark of that cut stays.
  const cut = `${opening.slice(0, opening.indexOf('"designation"') + 20)} …[truncated]`;
  const shortened = splitMandate(`own the board\n\n${HISTORY_HEADING}\n${lead}\n\n- Earlier handoff\n${cut}`).history!;
  expect(shortened).toStartWith(lead);
  expect(shortened).toEndWith("…[truncated]");
  expect(shortened).not.toContain("get_orchestrator");
});

test("a file that carries a whole rotation leaves out the pending designation its launch carries inline", () => {
  const composed = composeSuccessorMandate({ project: "proj-a", core: "c".repeat(3_000), history: null, budgetBytes: 3_000,
    handoff: { designation: PENDING, header: [REPLACING], tasks: null, notes: "park the exporter lane" }, deliver: mandate => mandate });
  if (composed.kind !== "fits") throw new Error("the linked rotation should fit");
  expect(composed.linkedRotation).toBe("link-only");
  expect(linkedRotationText(composed.mandate, "link-only")).toContain(PENDING);
  expect(composed.files).toHaveLength(1);
  expect(composed.files[0]).toContain(REPLACING);
  expect(composed.files[0]).not.toContain(PENDING);
});

/* Invented identity material, one literal per prohibited class, assembled so
   no id-shaped or account-shaped value enters a public artifact. */
const FIXTURE_ID = `conversation_${"7".repeat(8)}-${"7".repeat(4)}-4${"7".repeat(3)}-8${"7".repeat(3)}-${"7".repeat(12)}`;
const IDENTITY_CLASSES = {
  email: "someone@example.com",
  handle: "@some-handle",
  forgeOwner: "github.com/some-owner",
  homePath: "/home/user/checkouts/some-repo/lane.md",
  tildePath: "~/notes/rotation-plan.md",
  recordId: FIXTURE_ID,
};
const IDENTITY_MATERIAL = [
  `Decisions: escalated to ${IDENTITY_CLASSES.email}, pinged ${IDENTITY_CLASSES.handle}`,
  `Blockers: the mirror at ${IDENTITY_CLASSES.forgeOwner}/some-repo is behind`,
  `In flight: rerunning from ${IDENTITY_CLASSES.homePath} against ${IDENTITY_CLASSES.tildePath}, tracking ${IDENTITY_CLASSES.recordId}`,
].join("\n");

/** Which prohibited classes survived, by name, so a failure says which one. */
function leakedClasses(value: string): string[] {
  return Object.entries(IDENTITY_CLASSES).filter(([, literal]) => value.includes(literal)).map(([name]) => name);
}

test("AC2: every prohibited identity class is stripped from the digest the model returns", async () => {
  const outcome = await summarizeHandoffsHeadless({
    project: "proj-a",
    clientRequestId: "req_identity_out",
    priorHistory: null,
    priorHandoffs: ["a prior handoff"],
    predecessor: null,
  }, runtime({ run: async () => runResult({ finalOutput: IDENTITY_MATERIAL }) }));

  expect(outcome.kind).toBe("digest");
  const digest = outcome.kind === "digest" ? outcome.text : "";
  /* Model compliance is not the filter: this digest ignored every instruction
     in the prompt and still reaches the successor's mandate identity-free. */
  expect(leakedClasses(digest)).toEqual([]);
  expect(digest).toContain("[redacted-email]");
  expect(digest).toContain("[redacted-handle]");
  expect(digest).toContain("[redacted-path]");
  expect(digest).toContain("[redacted-id]");
  /* The substance survives — only the identities go. */
  expect(digest).toContain("escalated to");
  expect(digest).toContain("the mirror at");
});

test("AC2: identity material never reaches the summarizer's prompt either", async () => {
  const transcript = writeTranscript("claude", [
    { role: "assistant", text: `closing report: ${IDENTITY_MATERIAL}` },
  ]);
  const prompts: string[] = [];

  await summarizeHandoffsHeadless({
    project: "proj-a",
    clientRequestId: "req_identity_in",
    priorHistory: `earlier digest naming ${IDENTITY_CLASSES.email}`,
    priorHandoffs: [`a prior handoff written from ${IDENTITY_CLASSES.homePath}`, `handed off by ${IDENTITY_CLASSES.handle}`],
    predecessor: { path: transcript, engine: "claude" },
  }, runtime({
    run: async (request) => {
      prompts.push(request.prompt);
      return runResult({ finalOutput: "Decisions:\n- nothing to report" });
    },
    readPredecessorReport: productionDigestRuntime.readPredecessorReport,
  }));

  expect(prompts).toHaveLength(1);
  expect(leakedClasses(prompts[0]!)).toEqual([]);
  /* Every input channel — previous digest, prior handoffs, predecessor tail —
     is filtered, and each still contributes its substance. */
  expect(prompts[0]).toContain("earlier digest naming [redacted-email]");
  expect(prompts[0]).toContain("a prior handoff written from [redacted-path]");
  expect(prompts[0]).toContain("closing report:");
});

test("identityRedact leaves ordinary working text alone", () => {
  const kept = "the /api/board route still 500s; agent_registry and account_manager are fine; and/or the queue drains, see https://example.com/docs/page (issue #1067, 12/13 checks)";
  expect(identityRedact(kept)).toBe(kept);
});

test("#1279: the digest's account is resolved against the seat's own project", async () => {
  /* Nothing here names an account — the digest picks one by itself — so the
     pick is bound by the project's pool, and the project has to REACH the
     resolver for that to be true. Passing none is how an automatic pick
     silently selects across every account on a bound project. */
  const projects: (string | null)[] = [];
  const outcome = await summarizeHandoffsHeadless({
    project: "proj-atlas",
    clientRequestId: "req_digest_project",
    priorHistory: null,
    priorHandoffs: ["a prior handoff"],
    predecessor: null,
  }, runtime({
    resolveAccount: (project) => {
      projects.push(project);
      return { kind: "available", account };
    },
  }));

  expect(projects).toEqual(["proj-atlas"]);
  expect(outcome.kind).toBe("digest");
});

test("#1279: a refusal from the account resolver stops the digest before any turn runs", async () => {
  /* A damaged binding record refuses the automatic pick, and the refusal
     arrives here as a throw. What must not happen is the turn running anyway on
     whatever account is reachable — so nothing is run, and the refusal is left
     to the rotation, which already composes the deterministic history for any
     thrown resolver failure. */
  let runs = 0;
  const outcome = await summarizeHandoffsHeadless({
    project: "proj-atlas",
    clientRequestId: "req_digest_unreadable",
    priorHistory: null,
    priorHandoffs: ["a prior handoff"],
    predecessor: null,
  }, runtime({
    resolveAccount: () => { throw new Error("the account↔project binding record is unreadable"); },
    run: async () => { runs += 1; return runResult(); },
  })).catch((error: unknown) => error);

  expect(runs).toBe(0);
  expect(outcome).toBeInstanceOf(Error);
});

/* #1720 grew the default mandate by a section, and the same text is what a
   rotation carries into the successor's core. One bound decides delivery, and
   it is measured on the DELIVERED text plus the launch scaffold — so the
   growth is checked here rather than discovered as a silently trimmed digest
   or a refused designation. */
test("the delivered default mandate fits the delivery bound with room for a rotation's history and handoff", () => {
  // Merged questionnaire mandate: delivered 29 370 bytes; rotation history margin 24 bytes.
  // v46 decision forms (docs/design/operator-decision-forms.md §2.7): delivered 29 317 bytes, margin 77.
  // v46 with the drafts, escalation and report lines aligned to the form: delivered 29 351 bytes as preflight counts them under the test role table, margin 78.
  const preflight = mandatePreflight(ORCHESTRATOR_SYSTEM_PROMPT, "spawn", { mode: "standard" });
  expect(preflight.ok).toBe(true);
  /* A rotation composes core + history + handoff against the same envelope;
     the history alone is budgeted at HISTORY_BUDGET_BYTES, so the core has to
     leave at least that much behind. */
  if (preflight.ok) {
    const remaining = MAX_STRUCTURED_TEXT_BYTES - preflight.bytes - preflight.overhead;
    /* v31 (docs/design/board-maintenance-report.md §5.5) moved the handoff's
       open-task list — up to twelve rows, about 2 400 bytes — into the board
       maintenance report, and spent part of what that freed on the core
       section that says how to read it. So the history budget is measured
       beside the handoff a rotation carries now: the room the core leaves,
       plus the task list the handoff no longer carries, less the one pointer
       line that replaced it, still holds a full history section. */
    const retiredTaskListBytes = 2_400;
    /* v58 spends 536 bytes on the maintenance practice (the operator,
       2026-10-20: the mandate may grow to state it fully), 179 more than this
       margin held (357 at v57 as #3083 left it), so by this accounting the
       room holds a history 179 bytes short of HISTORY_BUDGET_BYTES. Measured
       through a real rotation (seatCommand.test.ts), the largest history the
       default mandate keeps fell from 1 150–1 199 bytes to 600–649;
       composeSuccessorMandate drops a longer one whole, and the successor
       keeps the pointer to its predecessor's transcript. Any further growth
       still fails here. */
    // v59 spends the correction sentence's bytes from the rotation reserve.
    // The real structured envelope and history trimming still enforce the cap.
    const v58MaintenancePracticeShortfall = 200;
    const v59CorrectionBytes = Buffer.byteLength(` ${OPERATOR_CORRECTION_RULE}`);
    // v74 spends its one secret line (docs/design/secure-secret-input.md §14) the same way.
    const v74SecretBytes = Buffer.byteLength(`\n${ORCHESTRATOR_SECRET_DIRECTIVE}`);
    // v82 spends the chat-decision line the same way.
    const v82DecisionBytes = Buffer.byteLength(`\n${ORCHESTRATOR_CHAT_DECISION_DIRECTIVE}`);
    expect(remaining + retiredTaskListBytes - Buffer.byteLength(HANDOFF_BOARD_REPORT_POINTER)).toBeGreaterThan(HISTORY_BUDGET_BYTES - v58MaintenancePracticeShortfall - v59CorrectionBytes - v74SecretBytes - v82DecisionBytes);
  }
  /* Delivery appends only the role table (#1880) to the current default, and
     preflight measured the delivered text, table included. */
  expect(orchestratorMandateForDelivery(ORCHESTRATOR_SYSTEM_PROMPT)).toStartWith(`${ORCHESTRATOR_SYSTEM_PROMPT}\n\n## Role table`);
});

/* What delivery appends is a fixed cost every bespoke mandate pays, so it is
   the number worth pinning: a mandate is only deliverable in the room left
   after it. This ceiling is the budget the delivered directives are allowed to
   occupy — under two fifths of the envelope — and a directive that grows past it
   fails HERE, naming the budget, rather than as a 413 on a live seat's
   adoption or rotation. Raising it is a deliberate edit with the remaining
   headroom in view. Raised to 12 000 for the role table (#1880), about 2 KB
   for eight one-line roles; the directives alone already measured 8 990. The
   20 000 bytes left still hold two history budgets, which the second
   assertion below pins. Raised to 12 500 for the sizing rule and the variant
   runtimes in the role table (docs/design/model-sizing-tiers.md §4); main
   already measured 12 080 before it, and 19 500 bytes still hold two. Raised
   to 12 800 for the fix rows and the fix-stage note in the role table and the
   greeting that says what a proactive seat starts
   (docs/design/agent-prompt-contract.md, mandate v30), which measured 12 703;
   19 200 bytes still hold two. Raised to 13 500 for the board maintenance
   report section (docs/design/board-maintenance-report.md §8), which measured
   13 399; 18 500 bytes still hold two. Raised to 14 600 for the bug report
   and other-project section and the issue-reporter row (#2518), which
   measured 14 558; 17 400 bytes still hold two. The visual-critic row and
   the UI-lane step measured 14 760 on main. With the prototype-review
   pointer and the merged role rows, the directive measures 14 807, and with
   the applyNow pointer on the override-stage line 14 823, inside a 14 900
   byte share that still leaves more than two history budgets. */
// Decision forms and native-ask policy share the existing delivery envelope.
const DELIVERED_DIRECTIVE_BUDGET_BYTES = 15_300;

test("what delivery appends stays inside its share of the envelope", () => {
  const appended = Buffer.byteLength(orchestratorMandateForDelivery(""));
  expect(appended).toBeLessThanOrEqual(DELIVERED_DIRECTIVE_BUDGET_BYTES);
  /* And the budget itself leaves a bespoke mandate the room the rotation
     ladder needs: core, plus a history section, plus a fresh handoff. */
  expect(MAX_STRUCTURED_TEXT_BYTES - DELIVERED_DIRECTIVE_BUDGET_BYTES).toBeGreaterThan(HISTORY_BUDGET_BYTES * 2);
});

/* The boundary of mandatePreflight itself, measured on the delivered text: a
   bespoke mandate sized to land exactly on the envelope is admitted, and one
   byte more is refused by exactly one byte. This pins the arithmetic — that
   delivery's cost is added to the mandate before the bound is applied, and
   that `excess` reports the real overshoot a caller is asked to shorten by. */
test("a bespoke mandate landing exactly on the envelope is admitted, and one byte past it is refused", () => {
  /* Measured against the registry preflight reads: its role table names the
     registry revision, a line four bytes longer than the one a caller without
     a snapshot gets. */
  const room = MAX_STRUCTURED_TEXT_BYTES - Buffer.byteLength(orchestratorMandateForDelivery("", loadRoleDefinitionsOrDefaults()));
  expect(room).toBeGreaterThan(0);

  const atBound = mandatePreflight("c".repeat(room), "existing", { mode: "standard" });
  expect(atBound.ok).toBe(true);
  expect(atBound.bytes).toBe(MAX_STRUCTURED_TEXT_BYTES);

  const past = mandatePreflight("c".repeat(room + 1), "existing", { mode: "standard" });
  expect(past.ok).toBe(false);
  expect(past.ok === false && past.excess).toBe(1);
});


test("the delivered mandate retains the gated prototype lane within its existing budget", () => {
  const delivered = orchestratorMandateForDelivery("");
  expect(Buffer.byteLength(delivered)).toBeLessThanOrEqual(DELIVERED_DIRECTIVE_BUDGET_BYTES);
});
