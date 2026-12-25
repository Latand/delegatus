import { expect, test } from "bun:test";

import { mobileRowState } from "@/components/mobile/mobileBoardModel";
import { chatStateBits } from "@/components/mobile/mobileChatState";
import { switchList } from "@/components/mobile/MobileSwitchSheet";
import { translate, type Locale } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";

import { cloudConversationFiles } from "./cloudConversation";

/*
 * How a cloud attempt's conversation reads when its stage did not pass. The
 * stage's state says nothing of the remote turn: the word comes from what the
 * record knows of how that turn ended.
 */

const NOW_MS = 1_800_000_000_000;
const AT = new Date(NOW_MS - 300_000).toISOString();
const tIn = (lang: Locale) => ((key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) => translate(lang, key, params)) as never;

function conversation(runtime: "claude-cloud" | "codex-cloud", attempt: Record<string, unknown>, cloud: Record<string, unknown>) {
  const pipeline = { id: "lane-1", project: "p", state: "needs_decision", task: "Ship the export", taskIds: [], cursor: { stageId: "build", state: "needs_decision", input: null, activatedBy: null },
    stages: [{ id: "build", kind: "run", runtime, prompt: "", next: null, effectiveRole: { engine: "claude", roleId: "builder", model: "m", access: "read-write" }, role: { roleId: "builder" } }],
    runs: [{ stageId: "build", attempts: [{ n: 1, state: "failed", startedAt: AT, completedAt: AT, conversationId: null, agentPath: null, definition: { runtime }, effectiveRole: { engine: "claude", roleId: "builder", model: "m" }, ...attempt,
      cloud: { phase: "failed", taskId: "cse_1", taskUrl: "https://claude.ai/code/session_1", thread: { threadId: "cse_1", turnId: "t" }, model: null, ...cloud } }] }] } as unknown as Pipeline;
  return cloudConversationFiles(tIn("en"), [pipeline])[0]!;
}
const state = (file: ReturnType<typeof conversation>) => mobileRowState(file, NOW_MS / 1000);

test("a turn the provider reports failed reads as stopped", () => {
  expect(state(conversation("claude-cloud", {}, { failureConfirmed: true })).key).toBe("killed");
  expect(state(conversation("codex-cloud", {}, { observed: { state: "failed", at: AT } })).key).toBe("killed");
});

test.each([
  ["a moved head after the turn completed", "claude-cloud" as const, { observed: { state: "completed", at: AT } }],
  ["a refused diff whose patch was saved", "codex-cloud" as const, { patch: { digest: "d", tree: "t" } }],
  ["a rejected final message", "claude-cloud" as const, { result: { failureReason: "no verdict", output: "" } }],
])("a completed turn whose stage failed reads done, as a local one does: %s", (_name, runtime, cloud) => {
  const file = conversation(runtime, {}, cloud);
  expect(state(file).key).toBe("done");
  expect(file.cloudAttempt?.unresolved).toBeUndefined();
});

/* The engine gave up watching: the record's last word is «pending» and the task may still run. */
test.each([
  ["the Codex observation limit", "codex-cloud" as const, { observed: { state: "pending", at: AT }, fallbackEligible: false }],
  ["a Claude stage timeout", "claude-cloud" as const, {}],
])("a turn whose end is unknown is not said to have stopped or finished: %s", (_name, runtime, cloud) => {
  const file = conversation(runtime, {}, cloud);
  const row = state(file);
  expect([row.key, row.dot, row.badge, row.section]).toEqual(["waiting", "neutral", null, "recent"]);
  expect(chatStateBits(tIn("en"), file, { nowMs: NOW_MS }).tone).toBe("neutral");
  expect(chatStateBits(tIn("en"), file, { nowMs: NOW_MS }).phrase).toStartWith("waiting · ");
  /* The switcher keeps it out of «Needs you»: nothing is asked in this conversation. */
  expect(switchList([{ key: file.path, file }], { nowMs: NOW_MS })[0]!.section).toBe("recent");
});

/* A turn that ended while its stage is still saving has no age until a step is
   read, and for good when reads are refused. */
test.each(["en", "uk"] as const)("a state with no age ends at its word, with no separator, in %s", (lang) => {
  const done = conversation("codex-cloud", { state: "committing", completedAt: null }, { phase: "polling", save: { completed: true, failures: 0, nextAt: AT } });
  expect(done.mtime).toBe(0);
  expect(chatStateBits(tIn(lang), done, { nowMs: NOW_MS }).phrase).toBe(translate(lang, "mobile2.chat.stateDone", { age: "" }).replace(/\s*·\s*$/, ""));
  expect(chatStateBits(tIn(lang), done, { nowMs: NOW_MS }).phrase).not.toContain("·");
  const stopped = conversation("claude-cloud", { completedAt: null }, { failureConfirmed: true });
  expect(chatStateBits(tIn(lang), stopped, { nowMs: NOW_MS }).phrase).not.toContain("·");
  /* With an age the phrase carries it as before. */
  expect(chatStateBits(tIn(lang), { ...done, mtime: NOW_MS / 1000 - 300 }, { nowMs: NOW_MS }).phrase).toContain("·");
});
