import { parseCodexFeatures, setCodexFeatureReaderForTest } from "@/lib/agent/codexSpawnPolicy";
import { beforeEach, afterEach, afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { PersistentModeUnavailableError } from "@/lib/accounts/codexPersistent";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import type { FileEntry } from "@/lib/types";
import type { ResumeSpec } from "./cli";
import { resumeSpecForSession } from "./cli";
import { attachCommandFromSpec, attachTargetPath, resolveAttachCommand, resolveLaunchAttachCommand, type AttachResolverDeps, type LaunchAttachDeps } from "./attachCommand";
import { launchedWorker } from "./launchedWorker";
import { identityMaterializationFence } from "./identityMaterialization";

/* The codex resume command now enumerates MCP servers via `codex mcp list --json`
   (PR #610). Stub that binary so the pure P1#6 launch-attach composition below
   stays hermetic and does not depend on a real codex install being present. */
// Command/control tests use a fake interpreter and its explicit inventory.
let restoreFeatureReader: () => void;
beforeEach(() => {
  restoreFeatureReader = setCodexFeatureReaderForTest(() => parseCodexFeatures(
    "multi_agent stable true\nmulti_agent_v2 stable true\nfuture_worker experimental true",
  ));
});
afterEach(() => restoreFeatureReader());

const MCP_STUB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "llv-attach-mcp-"));
const MCP_STUB = path.join(MCP_STUB_DIR, "codex-mcp-stub");
fs.writeFileSync(MCP_STUB, `#!/bin/sh\nprintf '[{"name":"viewer"}]'\n`);
fs.chmodSync(MCP_STUB, 0o755);
/* spawnSync chdir's into the launch cwd to enumerate MCP servers, so it must be a
   real directory. */
const WORKTREE = path.join(MCP_STUB_DIR, "worktree");
const ACCOUNT_HOME = path.join(MCP_STUB_DIR, "codex-home");
fs.mkdirSync(WORKTREE, { recursive: true });
const OLD_CODEX_BINARY = process.env.LLV_CODEX_BINARY;
process.env.LLV_CODEX_BINARY = MCP_STUB;

afterAll(() => {
  if (OLD_CODEX_BINARY === undefined) delete process.env.LLV_CODEX_BINARY;
  else process.env.LLV_CODEX_BINARY = OLD_CODEX_BINARY;
  fs.rmSync(MCP_STUB_DIR, { recursive: true, force: true });
});

/**
 * Pure attach-command composition (design §6). No spawning, no waiting — every
 * datum is already in the registry, so the command is composed synchronously.
 */

function spec(overrides: Partial<ResumeSpec> = {}): ResumeSpec {
  return { command: "claude --resume 22222222", cwd: "/home/user/Projects/atlas", windowName: "atlas", engine: "claude", ...overrides };
}

function file(overrides: Partial<FileEntry> = {}): FileEntry {
  return {
    path: "/root.jsonl", root: "claude-projects", name: "root.jsonl", project: "viewer", title: "root",
    engine: "claude", kind: "session", fmt: "claude", parent: null, mtime: 1, size: 1,
    activity: "idle", proc: null, pid: null, model: "sonnet", effort: "high", fast: false,
    pendingQuestion: null, waitingInput: null,
    ...overrides,
  } as FileEntry;
}

function deps(files: FileEntry[], over: Partial<AttachResolverDeps> = {}): AttachResolverDeps {
  return {
    files,
    resumeSpecFor: (_root, path) => (path === "/missing.jsonl" ? null : spec({ cwd: `/cwd${path}` })),
    accountIdForPath: () => "d",
    accountLabelFor: (engine, id) => `${id} · ${engine}-max`,
    ...over,
  };
}

test("attachCommandFromSpec composes the one-line full command with a shell-quoted cwd", () => {
  const cmd = attachCommandFromSpec(spec({ cwd: "/home/o'brien/atlas" }), { accountId: "d", accountLabel: "D · claude-max" });
  expect(cmd.command).toBe("claude --resume 22222222");
  // the apostrophe in the path is shell-escaped for the `cd '<cwd>' && …` one-liner
  expect(cmd.fullCommand).toBe("cd '/home/o'\\''brien/atlas' && claude --resume 22222222");
  // the standalone "Copy working directory" row shares the same quoting (finding 5)
  expect(cmd.cdCommand).toBe("cd '/home/o'\\''brien/atlas'");
  expect(cmd.accountLabel).toBe("D · claude-max");
  expect(cmd.note).toBeUndefined();
});

test("cdCommand shell-quotes ordinary and space-bearing paths so both paste correctly", () => {
  expect(attachCommandFromSpec(spec({ cwd: "/plain/path" }), { accountId: "d", accountLabel: "l" }).cdCommand)
    .toBe("cd '/plain/path'");
  expect(attachCommandFromSpec(spec({ cwd: "/has a space/atlas" }), { accountId: "d", accountLabel: "l" }).cdCommand)
    .toBe("cd '/has a space/atlas'");
});

test("resolveAttachCommand resolves a live/finished conversation to its own resume command", () => {
  const f = file({ path: "/root.jsonl", engine: "codex", root: "codex-sessions" });
  const res = resolveAttachCommand("/root.jsonl", deps([f]));
  expect(res.ok).toBe(true);
  if (res.ok) {
    expect(res.value.accountId).toBe("d");
    expect(res.value.cwd).toBe("/cwd/root.jsonl");
    expect(res.value.note).toBeUndefined();
  }
});

test("issue 561: the command uses the conversation's recorded cwd, not the spec's sniffed fallback", () => {
  /* The resume spec re-derives cwd by sniffing the transcript head and falls
     back to $HOME when that read is empty — the wrong-path symptom #561 filed.
     When the conversation's own cwd is known it must win. */
  const meta = { accountId: "d", accountLabel: "l", cwd: "/real/project/dir" };
  const cmd = attachCommandFromSpec(spec({ cwd: "/home/user" /* sniffed fallback */ }), meta);
  expect(cmd.cwd).toBe("/real/project/dir");
  expect(cmd.cdCommand).toBe("cd '/real/project/dir'");
  expect(cmd.fullCommand).toBe("cd '/real/project/dir' && claude --resume 22222222");
});

test("issue 561: resolveAttachCommand carries the entry's recorded cwd into the command", () => {
  const f = file({ path: "/root.jsonl", engine: "codex", root: "codex-sessions", cwd: "/home/user/atlas" });
  const res = resolveAttachCommand("/root.jsonl", deps([f]));
  expect(res.ok).toBe(true);
  if (res.ok) {
    /* The recorded cwd overrides the resolver's `/cwd/root.jsonl` spec fallback. */
    expect(res.value.cwd).toBe("/home/user/atlas");
    expect(res.value.fullCommand.startsWith("cd '/home/user/atlas' && ")).toBe(true);
  }
});

test("a Claude subagent resolves through its root session with a subagent-root note", () => {
  const root = file({ path: "/root.jsonl", kind: "session" });
  const sub = file({ path: "/sub.jsonl", kind: "subagent", parent: "/root.jsonl" });
  const res = resolveAttachCommand("/sub.jsonl", deps([root, sub]));
  expect(res.ok).toBe(true);
  if (res.ok) expect(res.value.note).toBe("subagent-root");
});

test("an unknown path is rejected 404, a shell task 409", () => {
  const missing = resolveAttachCommand("/nope.jsonl", deps([]));
  expect(missing).toEqual({ ok: false, error: expect.any(String), status: 404 });
  const shell = resolveAttachCommand("/task.sh", deps([file({ path: "/task.sh", engine: "shell" as FileEntry["engine"] })]));
  expect(shell.ok).toBe(false);
  if (!shell.ok) expect(shell.status).toBe(409);
});

test("a non-resumable subagent with no resumable ancestor is 409, not a crash", () => {
  const orphan = file({ path: "/orphan.jsonl", kind: "subagent", parent: "/gone.jsonl" });
  const res = resolveAttachCommand("/orphan.jsonl", deps([orphan]));
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.status).toBe(409);
});

test("a cyclic parent chain terminates instead of looping forever", () => {
  const a = file({ path: "/a.jsonl", kind: "subagent", parent: "/b.jsonl" });
  const b = file({ path: "/b.jsonl", kind: "subagent", parent: "/a.jsonl" });
  const res = resolveAttachCommand("/a.jsonl", deps([a, b]));
  expect(res.ok).toBe(false);
});

test("attachTargetPath resolves the path the composed command actually resumes (subagent → root)", () => {
  const root = file({ path: "/root.jsonl", kind: "session" });
  const sub = file({ path: "/sub.jsonl", kind: "subagent", parent: "/root.jsonl" });
  // a resumable conversation is its own target; a subagent's target is its root
  expect(attachTargetPath("/root.jsonl", [root, sub])).toBe("/root.jsonl");
  expect(attachTargetPath("/sub.jsonl", [root, sub])).toBe("/root.jsonl");
  // unknown paths and orphaned subagents resolve to nothing
  expect(attachTargetPath("/nope.jsonl", [root, sub])).toBeNull();
  expect(attachTargetPath("/orphan.jsonl", [file({ path: "/orphan.jsonl", kind: "subagent", parent: "/gone.jsonl" })])).toBeNull();
});

/* P1#6: `spawn:<launchId>` resolves through finalized durable receipt data. */
const SESSION_ID = "00000000-0000-0000-0000-000000000001";

function launchDeps(over: Partial<LaunchAttachDeps> = {}): LaunchAttachDeps {
  return {
    receipt: {
      engine: "codex",
      cwd: WORKTREE,
      accountId: "work",
      key: { engine: "codex", sessionId: SESSION_ID },
      launchProfile: { model: "gpt-5.4", effort: "high", fast: null },
      transport: "structured",
      state: "completed",
      purpose: "launch",
      resumeSourcePath: null,
      artifactPath: "/repo/rollout.jsonl",
    },
    materializationFence: identityMaterializationFence(),
    materializedPath: null,
    resolveByPath: () => ({ ok: false, error: "not scanned yet", status: 404 }),
    resumeSpecForSession,
    homeForAccount: () => ACCOUNT_HOME,
    accountLabelFor: (_engine, accountId) => `${accountId} · codex`,
    ...over,
  };
}

test("a queued launch with no transcript withholds its provisional resume identity (#1329)", () => {
  const receipt = launchDeps().receipt!;
  const res = resolveLaunchAttachCommand(launchDeps({ receipt: { ...receipt, state: "path-pending" } }));
  expect(res.ok).toBe(false);
  if (!res.ok) {
    expect(res.status).toBe(409);
    expect(res.error).toContain("not available");
  }
});

test("a queued tmux launch composes from its durable receipt during scan lag", () => {
  const receipt = launchDeps().receipt!;
  const res = resolveLaunchAttachCommand(launchDeps({
    receipt: { ...receipt, transport: "tmux", state: "path-pending" },
  }));
  expect(res.ok).toBeTrue();
  if (res.ok) expect(res.value.command).toContain(`resume ${SESSION_ID}`);
});

test("a finalized launch composes from its durable receipt while the scanner catches up", () => {
  const res = resolveLaunchAttachCommand(launchDeps());
  expect(res.ok).toBe(true);
  if (res.ok) {
    expect(res.value.cwd).toBe(WORKTREE);
    expect(res.value.command).toContain(`resume ${SESSION_ID}`);
    expect(res.value.command).toContain("CODEX_HOME='" + ACCOUNT_HOME + "'");
    expect(res.value.command).toContain("'mcp_servers.viewer.enabled=true'");
    expect(res.value.fullCommand.startsWith(`cd '${WORKTREE}' && `)).toBe(true);
    expect(res.value.accountLabel).toBe("work · codex");
  }
});

for (const { serviceTier, fast, expectedTier } of [
  { serviceTier: "ultrafast", fast: true, expectedTier: "ultrafast" },
  { serviceTier: undefined, fast: true, expectedTier: "priority" },
  { serviceTier: undefined, fast: null, expectedTier: null },
]) {
  test(`receipt attach preserves service tier ${serviceTier ?? `legacy fast=${fast}`}`, () => {
    const receipt = launchDeps().receipt!;
    const res = resolveLaunchAttachCommand(launchDeps({
      receipt: {
        ...receipt,
        launchProfile: { model: "gpt-6-astra", effort: "high", fast, serviceTier },
      },
    }));
    expect(res.ok).toBeTrue();
    if (res.ok) {
      if (expectedTier) {
        expect(res.value.command).toContain(`-c 'service_tier=${expectedTier}'`);
      } else {
        expect(res.value.command).not.toContain("service_tier=");
      }
      if (serviceTier === "ultrafast") expect(res.value.command).not.toContain("service_tier=priority");
    }
  });
}

test("a worker's terminal command refuses its native message tool; a person's keeps it", () => {
  const launcher = { conversationId: "conversation_launcher" };
  const home = path.join(MCP_STUB_DIR, "worker-home");
  const commands = [{ delegationDepth: 0, launcher }, { delegationDepth: 0, agentRole: "builder" }, { delegationDepth: 0, launcher, agentRole: "issue-reporter" }].flatMap((facts) => {
    const byReceipt = resolveLaunchAttachCommand(launchDeps({ receipt: { ...launchDeps().receipt!, ...facts }, homeForAccount: () => home }));
    const entry = file({ path: "/repo/rollout.jsonl", engine: "codex", root: "codex-sessions", cwd: WORKTREE });
    const byPath = resolveAttachCommand(entry.path, deps([entry], {
      launchedWorkerForPath: () => launchedWorker(facts),
      resumeSpecFor: (_root, _path, options) => resumeSpecForSession("codex", SESSION_ID, WORKTREE, home, options),
    }));
    if (!byReceipt.ok || !byPath.ok) throw new Error("the fixture launch must attach");
    return [[byReceipt.value.command, byPath.value.command]];
  });
  for (const command of commands[0]!) {
    expect(command).toContain('matcher="send_message_to_user_async"');
    expect(command).toContain("conversation_launcher");
  }
  for (const command of commands[1]!) expect(command).not.toContain("send_message_to_user_async");
  // Delegatus refuses this role send_message, so its command names the preview instead.
  for (const command of commands[2]!) {
    expect(command).toContain('matcher="send_message_to_user_async"');
    expect(command).toContain("issue_report");
    expect(command).not.toMatch(/\bsend_message\b/);
  }
});

for (const serviceTier of ["ultrafast", undefined]) {
  test(`path attach preserves service tier ${serviceTier ?? "unset"}`, () => {
    const entry = file({ path: "/repo/rollout.jsonl", engine: "codex", root: "codex-sessions", cwd: WORKTREE });
    const res = resolveAttachCommand(entry.path, deps([entry], {
      launchProfileForPath: () => ({ model: "gpt-6-astra", effort: "high", serviceTier }),
      resumeSpecFor: (_root, _path, options) => resumeSpecForSession(
        "codex", SESSION_ID, options?.cwd ?? WORKTREE, ACCOUNT_HOME, options,
      ),
    }));
    expect(res.ok).toBeTrue();
    if (res.ok) {
      if (serviceTier) {
        expect(res.value.command).toContain("-c 'service_tier=ultrafast'");
        expect(res.value.command).not.toContain("service_tier=priority");
      } else {
        expect(res.value.command).not.toContain("service_tier=");
      }
    }
  });
}

test.each(["default", "bypassPermissions", "plan"])("Claude attach preserves recorded %s permissions through path and receipt", (permissionMode) => {
  const entry = file({ path: "/root.jsonl", cwd: WORKTREE });
  const res = resolveAttachCommand(entry.path, deps([entry], {
    launchProfileForPath: () => ({ permissionMode }),
    resumeSpecFor: (_root, _path, options) => resumeSpecForSession("claude", SESSION_ID, WORKTREE, MCP_STUB_DIR, options),
  }));
  const launch = launchDeps();
  const receipt = resolveLaunchAttachCommand({ ...launch, receipt: { ...launch.receipt!, engine: "claude",
    key: { engine: "claude", sessionId: SESSION_ID }, launchProfile: { ...launch.receipt!.launchProfile, permissionMode } },
    homeForAccount: () => MCP_STUB_DIR,
  });
  for (const result of [res, receipt]) {
    expect(result.ok).toBeTrue();
    if (!result.ok) throw new Error(result.error);
    expect(result.value.command.includes("--dangerously-skip-permissions")).toBe(permissionMode === "bypassPermissions");
    if (permissionMode !== "bypassPermissions") expect(result.value.command).toContain(`'--permission-mode' '${permissionMode}'`);
  }
});

test.each([
  { name: "full", sandbox: "full" as const, permissionMode: "bypassPermissions", expectedFlag: "--dangerously-skip-permissions" },
  { name: "restricted", sandbox: "restricted" as const, permissionMode: "auto", expectedFlag: "'--permission-mode' 'auto'" },
  { name: "legacy read-only", sandbox: undefined, permissionMode: "plan", expectedFlag: "'--permission-mode' 'plan'" },
])("Claude attach preserves $name permission mode and repository policy", ({ sandbox, permissionMode, expectedFlag }) => {
  const entry = file({ path: "/root.jsonl", cwd: WORKTREE });
  const pathSpec = resolveAttachCommand(entry.path, deps([entry], {
    launchProfileForPath: () => ({ readOnly: true, sandbox, permissionMode }),
    resumeSpecFor: (_root, _path, options) => resumeSpecForSession("claude", SESSION_ID, WORKTREE, MCP_STUB_DIR, options),
  }));
  const launch = launchDeps();
  const receipt = resolveLaunchAttachCommand({ ...launch, receipt: { ...launch.receipt!, engine: "claude",
    key: { engine: "claude", sessionId: SESSION_ID },
    launchProfile: { ...launch.receipt!.launchProfile, readOnly: true, sandbox, permissionMode } },
    homeForAccount: () => MCP_STUB_DIR,
  });

  for (const result of [pathSpec, receipt]) {
    expect(result.ok).toBeTrue();
    if (!result.ok) throw new Error(result.error);
    expect(result.value.command).toContain(expectedFlag);
    expect(result.value.command.includes("--dangerously-skip-permissions")).toBe(permissionMode === "bypassPermissions");
  }
});

test("P1#6: a materialized transcript is preferred and resolved through the full path flow", () => {
  const byPath = { ok: true as const, value: { engine: "codex" as const, accountId: "work", accountLabel: "work · codex", cwd: "/repo/worktree", command: "codex resume from-path", cdCommand: "cd '/repo/worktree'", fullCommand: "cd '/repo/worktree' && codex resume from-path" } };
  const res = resolveLaunchAttachCommand(launchDeps({ materializedPath: "/repo/rollout.jsonl", resolveByPath: () => byPath }));
  expect(res).toEqual(byPath);
});

test("P1#6: a launch whose session has not bound yet is a clear 409, never a 400", () => {
  const receipt = launchDeps().receipt!;
  const res = resolveLaunchAttachCommand(launchDeps({ receipt: { ...receipt, key: null } }));
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.status).toBe(409);
});

test("P1#6: an unknown launch id is a 404", () => {
  const res = resolveLaunchAttachCommand(launchDeps({ receipt: null }));
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.status).toBe(404);
});

test("issue 663: the registry launch profile wins over the raw scan entry for cwd, model, and effort", () => {
  /* The attach route walks PRE-OVERLAY scan entries: a Claude session arrives
     with no cwd and a `model` that is transcript provenance. Composing from
     those produced `cd '$HOME'` — where `--resume <id>` finds nothing — and a
     `--model` the operator had already reconfigured away from. */
  const entry = file({ path: "/root.jsonl", cwd: undefined, model: "fable-5", effort: "high" });
  const seen: Record<string, unknown>[] = [];
  const res = resolveAttachCommand("/root.jsonl", deps([entry], {
    resumeSpecFor: (_root, path, options) => {
      seen.push({ ...options });
      return spec({ cwd: options?.cwd ?? "/home/user" });
    },
    launchProfileForPath: () => ({
      cwd: "/home/user/.agents/tools/live-log-viewer-next",
      model: "opus",
      effort: "low",
      allowSubagents: true,
      mcpServers: ["viewer"],
    }),
  }));
  expect(res.ok).toBe(true);
  expect(seen[0]).toMatchObject({
    cwd: "/home/user/.agents/tools/live-log-viewer-next",
    model: "opus",
    effort: "low",
    allowSubagents: true,
    mcpServers: ["viewer"],
  });
  if (res.ok) expect(res.value.cdCommand).toBe("cd '/home/user/.agents/tools/live-log-viewer-next'");
});

test("issue 663: a conversation with no registry profile still composes from the scan entry", () => {
  const entry = file({ path: "/root.jsonl", cwd: "/scanned/dir", model: "sonnet", effort: "high" });
  const seen: Record<string, unknown>[] = [];
  const res = resolveAttachCommand("/root.jsonl", deps([entry], {
    resumeSpecFor: (_root, path, options) => {
      seen.push({ ...options });
      return spec({ cwd: options?.cwd ?? "/home/user" });
    },
    launchProfileForPath: () => null,
  }));
  expect(res.ok).toBe(true);
  expect(seen[0]).toMatchObject({ cwd: "/scanned/dir", model: "sonnet", effort: "high" });
});

test("a terminal command cannot reopen a clean conversation with account instructions", () => {
  const startContext = { clean: true };
  const entry = file();
  const result = resolveAttachCommand(entry.path, deps([entry], { launchProfileForPath: () => ({ startContext }) }));
  expect(result).toMatchObject({ ok: false, status: 409 });
  const launch = launchDeps();
  launch.receipt!.launchProfile.startContext = startContext;
  expect(resolveLaunchAttachCommand(launch)).toMatchObject({ ok: false, status: 409 });
  expect(resolveLaunchAttachCommand({ ...launch, materializedPath: entry.path,
    resolveByPath: () => { throw Error("unsafe fallback"); } })).toMatchObject({ ok: false, status: 409 });
});

test("the command resumes in persistent mode only when the conversation is recorded in it", () => {
  const asked: (string | null | undefined)[] = [];
  const attach = (effort: string | null | undefined, recorded?: string) => resolveAttachCommand("/root.jsonl", deps([file({ root: "codex-sessions", engine: "codex", effort })], {
    resumeSpecFor: (_root, _path, options) => { asked.push(options?.effort); return spec(); },
    ...(recorded ? { launchProfileForPath: () => emptyLaunchProfile({ cwd: "/repo", effort: recorded }) } : {}) }));
  attach("persistent"); attach("persistent", "medium"); attach("high", "persistent"); attach("low");
  expect(asked).toEqual(["high", "medium", "persistent", "low"]);
});

test("both attach paths say why a terminal without persistent mode gets no command", () => {
  const refusal = "persistent mode is not available for gpt-6.3-astra: the installed Codex CLI 0.170.0 predates it; update the Codex CLI";
  const refuse = () => { throw new PersistentModeUnavailableError(refusal); };
  const entry = file({ root: "codex-sessions", engine: "codex" });
  expect(resolveAttachCommand(entry.path, deps([entry], { resumeSpecFor: refuse }))).toEqual({ ok: false, error: refusal, status: 409 });
  expect(resolveLaunchAttachCommand({ ...launchDeps(), resumeSpecForSession: refuse })).toEqual({ ok: false, error: refusal, status: 409 });
  expect(() => resolveAttachCommand(entry.path, deps([entry], { resumeSpecFor: () => { throw new Error("disk"); } }))).toThrow("disk");
});
