import { afterAll, afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { AgentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";

import { durableStageTurnEvidence, MAX_REPORT_EVIDENCE_BYTES } from "./durableEvidence";
import { GEMINI_QUOTA_LINE, gemini, writeGemini } from "./fixtures/antigravityTranscript";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-antigravity-evidence-"));
afterEach(() => setAgentRegistryForTests(null));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const START = Date.parse("2026-11-03T09:00:00.000Z");
const at = (seconds: number) => START + seconds * 1_000;
const VERDICT = "Checked the change.\n\n```json\n{\"status\":\"pass\",\"findings\":[],\"confidence\":0.9}\n```";
const opening = [gemini.start(at(0)), gemini.asked(at(1), "Review the change"), gemini.turnStart(at(2))];
const read = (name: string, records: Record<string, unknown>[], cutAt?: number) =>
  durableStageTurnEvidence("antigravity", writeGemini(path.join(dir, `${name}.jsonl`), records),
    undefined, new Date(START).toISOString(), undefined, cutAt);

test("a finished Gemini turn is terminal and carries its last message", async () => {
  const evidence = await read("finished", [...opening,
    gemini.message(at(3), "Reading the files."), gemini.toolStart(at(4), "call-1"), gemini.toolEnd(at(5), "call-1"),
    gemini.message(at(9), VERDICT), gemini.turnEnd(at(10))]);
  expect(evidence).toMatchObject({ turn: "terminal", message: { text: VERDICT, ts: at(9) }, terminalProviderMessage: null,
    backgroundTasks: [], turnStartedAt: at(2), lastRecordAt: at(10), promptHistoryComplete: true });
});

test("a tool call that never recorded its result does not hold a finished turn open", async () => {
  expect(await read("unanswered-tool", [...opening, gemini.toolStart(at(3), "call-1"), gemini.message(at(4), VERDICT), gemini.turnEnd(at(5))]))
    .toMatchObject({ turn: "terminal", message: { text: VERDICT } });
});

test.each([
  ["prompt only", []],
  ["a fenced verdict without the turn's end", [gemini.message(at(3), VERDICT)]],
  ["a running tool", [gemini.message(at(3), VERDICT), gemini.toolStart(at(4), "call-1")]],
  ["a finished tool", [gemini.toolStart(at(3), "call-1"), gemini.toolEnd(at(4), "call-1")]],
  ["a quota line without the turn's end", [gemini.message(at(3), GEMINI_QUOTA_LINE)]],
  ["a prompt after an earlier turn ended", [gemini.message(at(3), VERDICT), gemini.turnEnd(at(4)), gemini.asked(at(5), "Continue"), gemini.turnStart(at(6))]],
  ["a host fault inside the turn", [gemini.message(at(3), VERDICT), gemini.error(at(4), "host_fault", "Antigravity host exited")]],
  ["a shutdown inside the turn", [gemini.message(at(3), VERDICT), gemini.shutdown(at(4))]],
] as const)("an open Gemini turn is never terminal: %s", async (name, tail) => {
  const evidence = await read(`open-${name.replaceAll(/\W+/g, "-")}`, [...opening, ...tail]);
  expect(evidence?.turn).toBe("busy");
  expect(evidence?.terminalProviderMessage).toBeNull();
});

test("a shutdown after a finished turn leaves it finished", async () => {
  expect(await read("shutdown-after", [...opening, gemini.message(at(3), VERDICT), gemini.turnEnd(at(4)), gemini.shutdown(at(5))]))
    .toMatchObject({ turn: "terminal", message: { text: VERDICT }, lastAgentEventAt: at(4), terminalProviderMessage: null });
});

test.each(["host_release", "user_initiated"])("a turn aborted by %s is a cut without a verdict message", async reason => {
  expect(await read(`abort-${reason}`, [...opening, gemini.message(at(3), VERDICT), gemini.abort(at(4), reason)]))
    .toMatchObject({ turn: "terminal", message: null, cutProse: VERDICT, terminalProviderMessage: { errorClass: "turn_aborted", ts: at(4) } });
});

test("a quota notice ending a turn is a usage limit with its reset, alone or after prose", async () => {
  const limit = { errorClass: "usage_limit", ts: at(5), usageLimit: { resetsAt: at(4) / 1_000 + 2 * 3_600 + 30 * 60 } };
  const alone = await read("quota-alone", [...opening, gemini.message(at(4), GEMINI_QUOTA_LINE), gemini.turnEnd(at(5))]);
  expect(alone).toMatchObject({ turn: "terminal", message: null, terminalProviderMessage: limit });
  const glued = await read("quota-glued", [...opening, gemini.message(at(4), `Looking at the tests next.${GEMINI_QUOTA_LINE}`), gemini.turnEnd(at(5))]);
  expect(glued).toMatchObject({ turn: "terminal", message: { text: "Looking at the tests next." }, terminalProviderMessage: limit });
  expect(glued?.firstProviderCutAt).toBe(at(5));
});

test("a quota refusal the host recorded as its own event keeps the recorded reset", async () => {
  expect(await read("quota-event", [...opening, gemini.quotaExhausted(at(4), at(7_200) / 1_000)]))
    .toMatchObject({ turn: "terminal", terminalProviderMessage: { errorClass: "usage_limit", ts: at(4), usageLimit: { resetsAt: at(7_200) / 1_000 } } });
});

test("quota words that did not end the turn are the agent's own", async () => {
  const quoted = `The log says:${GEMINI_QUOTA_LINE}\nThat is the bug to fix.`;
  expect(await read("quota-quoted", [...opening, gemini.message(at(3), quoted), gemini.turnEnd(at(4))]))
    .toMatchObject({ turn: "terminal", message: { text: quoted }, terminalProviderMessage: null });
  expect(await read("quota-recovered", [...opening, gemini.message(at(3), GEMINI_QUOTA_LINE), gemini.toolStart(at(4), "call-1"),
    gemini.message(at(5), VERDICT), gemini.turnEnd(at(6))])).toMatchObject({ message: { text: VERDICT }, terminalProviderMessage: null });
  expect(await read("quota-after-verdict", [...opening, gemini.message(at(3), VERDICT + GEMINI_QUOTA_LINE), gemini.turnEnd(at(4))]))
    .toMatchObject({ message: { text: VERDICT }, terminalProviderMessage: null });
});

test("another provider error ends the turn under its own class", async () => {
  expect(await read("rpc-error", [...opening, gemini.error(at(3), "-32603", "Antigravity session/prompt failed: internal error")]))
    .toMatchObject({ turn: "terminal", terminalProviderMessage: { errorClass: "-32603", text: "Antigravity session/prompt failed: internal error" } });
});

test("a long Gemini session keeps its cut and prompt history past the tail read", async () => {
  const work = Array.from({ length: 40 }, (_, index) => gemini.toolEnd(at(10 + index), `call-${index}`, "x".repeat(16_000)));
  const cut = at(100);
  const file = writeGemini(path.join(dir, "long.jsonl"), [...opening, ...work, gemini.message(at(99), GEMINI_QUOTA_LINE), gemini.turnEnd(cut)]);
  expect(fs.statSync(file).size).toBeGreaterThan(131_072);
  expect(fs.statSync(file).size).toBeLessThan(MAX_REPORT_EVIDENCE_BYTES);
  expect(await durableStageTurnEvidence("antigravity", file, undefined, new Date(START).toISOString(), undefined, cut)).toMatchObject({
    turn: "terminal", promptCount: 1, requestedCutOpen: true, promptHistoryComplete: true, firstProviderCutAt: cut, externalPromptAfterCut: false });
});

test("a Gemini prompt is the controller's only when its delivery was admitted as an agent's", async () => {
  const file = path.join(dir, "authorship.jsonl");
  const registry = new AgentRegistry(path.join(dir, "registry", "registry.json"));
  setAgentRegistryForTests(registry);
  const begun = registry.beginSpawnRequest({ engine: "antigravity", cwd: dir, transport: "structured",
    launchProfile: emptyLaunchProfile({ cwd: dir, title: "Gemini stage" }), conversationId: "conversation_gemini", expectedArtifactPath: file });
  if (begun.kind !== "created") throw new Error("expected a fresh receipt");
  registry.completeSpawn(begun.receipt.launchId, { key: { engine: "antigravity", sessionId: "gemini-session" }, artifactPath: file, cwd: dir,
    accountId: null, launchProfile: emptyLaunchProfile({ cwd: dir, title: "Gemini stage" }), status: "live", host: null, claimEpoch: 1, claimOwner: null, pendingAction: null });
  const admit = (clientMessageId: string, kind: "agent" | "operator") => registry.holdDelivery("conversation_gemini", clientMessageId, clientMessageId,
    "text", [], null, { operationId: `operation-${clientMessageId}`, kind: "send", policy: "queue",
      origin: kind === "agent" ? { kind, role: "pipeline" } : { kind } }).command.operationId;
  const cut = at(5);
  const history = (entryId: string) => writeGemini(file, [...opening, gemini.message(at(4), GEMINI_QUOTA_LINE), gemini.turnEnd(cut),
    gemini.asked(at(6), "Continue", entryId), gemini.turnStart(at(7))]);
  const origin = async (entryId: string) => {
    const evidence = await durableStageTurnEvidence("antigravity", history(entryId), undefined, new Date(START).toISOString(), undefined, cut);
    return { origin: evidence?.prompts?.at(-1)?.origin, external: evidence?.externalPromptAfterCut };
  };
  expect(await origin(admit("stage-continuation", "agent"))).toEqual({ origin: "pipeline", external: false });
  expect(await origin(admit("operator-words", "operator"))).toEqual({ origin: "external", external: true });
  expect(await origin("operation-nobody-recorded")).toEqual({ origin: "external", external: true });
  registry.close();
});
