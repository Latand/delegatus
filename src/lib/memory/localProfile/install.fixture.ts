import { roleMemoryCollection } from "../roleStore";
import type { RoleMemoryRule } from "../roleTypes";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** A private HOME also keeps the fixture's deliberately unrelated git config
    away from every other checkout. All stateful imports use the test runner's
    isolated environment before this narrower per-case root is installed. */
export async function inProfileInstall<T>(run: (root: string) => Promise<T>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "profile-fixture-"));
  const variables: Record<string, string> = {
    HOME: path.join(root, "home"), XDG_CONFIG_HOME: path.join(root, "config"), XDG_CACHE_HOME: path.join(root, "cache"),
    TMPDIR: path.join(root, "tmp"), LLV_STATE_DIR: path.join(root, "state"),
  };
  const gitConfig = process.env.GIT_CONFIG_GLOBAL;
  const before = Object.fromEntries(Object.keys(variables).map(key => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(variables)) {
      fs.mkdirSync(value, { recursive: true });
      process.env[key] = value;
    }
    process.env.GIT_CONFIG_GLOBAL = path.join(variables.HOME, ".gitconfig");
    return await run(root);
  } finally {
    if (gitConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = gitConfig;
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const idFor = (i: number) => "r_" + i.toString(16).padStart(16, "0");
export const now = "2026-01-01T12:00:00.000Z";
export function example(i: number, scope: string): RoleMemoryRule {
  return { kind: "rule", id: idFor(i), scope, rule: `Put the violet sample tile in tray ${i}.`, why: `Tray ${i} has a matching circle.`,
    state: "active", hints: [], source: { project: "tiles", pipelineId: "tile-run", stageId: "arrange", attempt: 1, roleId: "builder", fixRound: false, conversationId: "tile-lesson" },
    createdAt: now, changedAt: now };
}
export function seed(rules: RoleMemoryRule[], versions = 0) {
  const store = roleMemoryCollection(true)!;
  const scopes = new Map<string, string[]>();
  store.boundedPatch(rules.length * 2, tx => {
    for (const rule of rules) {
      tx.put(rule);
      const ids = scopes.get(rule.scope) ?? [];
      ids.push(rule.id);
      scopes.set(rule.scope, ids);
    }
    for (const [scope, active] of scopes) tx.put({ kind: "scope", scope, revision: 1, active, history: [] });
  });
  if (versions) store.boundedPatch(versions + 320, tx => {
    // The source retains empty scope rows as well as historical versions.
    for (let i = scopes.size; i < 320; i++) tx.put({
      kind: "scope", scope: "project:repo-" + (1000 + i).toString(16).padStart(32, "0"), revision: 2, active: [], history: [],
    });
    for (let i = 0; i < versions; i++) tx.put({ ...rules[i % rules.length], id: idFor(10_000 + i), state: "archived", versionOf: rules[i % rules.length].id });
  });
}
