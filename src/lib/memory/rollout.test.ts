import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { learnedRulesForLaunchProfile } from "./roleLaunch";
import { roleMemoryCollection, deleteRule, restoreRule } from "./roleStore";
import { leaveLessonForSeat } from "./roleStage";
import { roleMemoryRollout } from "./settings";
import { ROLLOUT_FILE } from "./rollout";
import { memorySelection } from "./roleSelection";
import { SHADOW_BLOCK_MAX_BYTES } from "./roleSelect";
import type { RoleMemoryRule } from "./roleTypes";

let root: string;
const prior = process.env.LLV_STATE_DIR;
const project = "rollout-project", roleId = "builder";
const scope = "role:" + project + ":" + roleId;
const at = "2026-11-01T12:00:00.000Z";
const seat = { project, conversationId: "test-memory-seat" };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "role-memory-settings-"));
  process.env.LLV_STATE_DIR = root;
});
afterEach(() => {
  if (prior === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = prior;
  fs.rmSync(root, { recursive: true, force: true });
});

function set(value: unknown) {
  const file = path.join(root, ROLLOUT_FILE);
  fs.writeFileSync(file + ".next", typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(file + ".next", file);
}
const policy = (blockTemporary: boolean, legacySelection: boolean) => ({ version: 1, blockTemporary, legacySelection });

test("missing, damaged and unknown settings are distinct, with one log entry per change", () => {
  const logged = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(roleMemoryRollout()).toMatchObject({ source: "missing", blockTemporary: true, legacySelection: false });
    expect(logged.mock.calls).toHaveLength(0);
    for (const bad of ["{unfinished", "private-value", { ...policy(false, false), version: 2 },
      { blockTemporary: false }, { ...policy(false, false), unknown: true }, { ...policy(false, false), legacySelection: 0 }]) {
      set(bad);
      expect(roleMemoryRollout()).toMatchObject({ source: "invalid", blockTemporary: true, legacySelection: true });
    }
    for (const block of [true, false]) for (const legacy of [false, true]) {
      set(policy(block, legacy));
      expect(roleMemoryRollout()).toMatchObject({ source: "configured", blockTemporary: block, legacySelection: legacy });
      roleMemoryRollout();
    }
    fs.unlinkSync(path.join(root, ROLLOUT_FILE));
    expect(roleMemoryRollout()).toMatchObject({ source: "missing", blockTemporary: true, legacySelection: false });
    expect(logged.mock.calls.filter(args => String(args).includes("[role-memory] rollout"))).toHaveLength(6);
    expect(String(logged.mock.calls.at(-1))).toContain("missing settings");
    expect(JSON.stringify(logged.mock.calls)).not.toContain("private-value");
  } finally { logged.mockRestore(); }
});

test("holding temporary writes preserves ordinary lessons and lets existing exceptions expire normally", async () => {
  const why = "A fixture check needs a separate destination during maintenance.";
  const standing = { scope: "project", rule: "Review the fixture on the main display before approving it.", why };
  const temporary = { scope: "project", rule: "Use the second display during the scheduled inspection.", why,
    until: "2027-10-02T10:00:00Z" };
  expect(() => leaveLessonForSeat(seat, { lesson: temporary }, at)).toThrow("Temporary rules are paused");
  const id = leaveLessonForSeat(seat, { lesson: standing }, at).left[0].id;
  set(policy(false, false));
  expect(() => leaveLessonForSeat(seat, { lesson: { ...temporary, replaces: id } }, at)).toThrow("Temporary rules are paused");
  const exception = "r_0000000000000003";
  const store = roleMemoryCollection()!;
  const saved = store.get("r:" + id);
  if (saved?.kind !== "rule") throw Error("Missing standing rule");
  store.boundedPatch(4, tx => {
    tx.put({ ...saved, id: exception, rule: temporary.rule, expiresAt: temporary.until, covers: [id] });
    tx.put({ kind: "scope", scope: saved.scope, active: [id, exception], revision: 2, history: [] });
  });
  set(policy(true, true));
  const { learnedRulesSnapshot } = await import("./roleStore");
  const listed = (when: string) => learnedRulesSnapshot(project, roleId, Infinity, undefined, false, when).rules.map(r => r.id);
  expect(listed(at)).toEqual([exception]);
  expect(listed("2027-10-02T10:00:01Z")).toEqual([id]);
  expect(() => leaveLessonForSeat(seat, { replace: { id: exception, replaces: id } }, at)).toThrow("unavailable on this release");
  deleteRule(exception, at);
  expect(() => restoreRule(exception, at)).toThrow("Temporary rules are paused");
  expect(listed(at)).toEqual([id]);
});

test("a live switch only changes fresh launches and keeps clean, foreign and withdrawn rules out", async () => {
  const rows = Array.from({ length: 135 }, (_, n): RoleMemoryRule => ({
    id: "r_" + n.toString(16).padStart(16, "0"), scope, kind: "rule", state: "active",
    createdAt: at, changedAt: at, hints: [], why: "Check the isolated launch and receipt.",
    rule: "Match the saved action against the receipt before retrying an interrupted operation. ".repeat(3) + n,
    source: { origin: "seat", roleId: "orchestrator", project, conversationId: "sample", fixRound: false },
  }));
  const foreign = { ...rows[0], id: "r_fffffffffffffff0", scope: "role:other:builder", rule: "Other project fixture marker." };
  roleMemoryCollection(true)!.boundedPatch(rows.length + 4, tx => {
    for (const row of [...rows, foreign]) tx.put(row);
    tx.put({ kind: "scope", scope, revision: 1, active: rows.map(row => row.id), history: [] });
    tx.put({ kind: "scope", scope: foreign.scope, revision: 1, active: [foreign.id], history: [] });
  });
  const attempt = (n: number) => ({ pipelineId: "test", stageId: "build", attempt: n });
  const launch = (n: number, engine: "claude" | "codex", cleanMemory = false) => learnedRulesForLaunchProfile(
    { learnedRules: { project, roleId }, cleanMemory },
    { conversationId: "sample-" + n, engine, cwd: root, home: root, nativeMemoryEnabled: false, ...(n ? { attempt: attempt(n) } : {}) });
  const full = (await launch(1, "codex"))!;
  expect(Buffer.byteLength(full)).toBeGreaterThan(SHADOW_BLOCK_MAX_BYTES);
  expect(full).not.toContain(foreign.rule);
  set(policy(true, true));
  expect(await launch(1, "claude")).toBe(full);
  const reduced = (await launch(2, "claude"))!;
  expect(Buffer.byteLength(reduced)).toBeLessThanOrEqual(SHADOW_BLOCK_MAX_BYTES);
  expect(reduced).not.toContain(foreign.rule);
  expect(reduced).toContain(rows[0].rule.slice(0, 32));
  expect(memorySelection(attempt(2))!.reason).not.toBe("all-active");
  set("{broken");
  expect(Buffer.byteLength((await launch(0, "codex"))!)).toBeLessThanOrEqual(SHADOW_BLOCK_MAX_BYTES);
  expect(await launch(3, "codex", true)).toBeUndefined();
  set(policy(true, false));
  expect(await launch(2, "codex")).toBe(reduced);
  expect(await launch(4, "claude")).toBe(full);
  deleteRule(rows[0].id);
  expect(await launch(1, "codex")).not.toContain(rows[0].id);
});
