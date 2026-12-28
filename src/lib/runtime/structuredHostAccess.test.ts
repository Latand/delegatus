import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "bun:test";

import {
  emptyLaunchProfile,
  launchProfileCodexSandbox,
  launchProfileEngineReadOnly,
} from "@/lib/accounts/migration/contracts";
import { procBackend } from "@/lib/proc";
import { descendantPids } from "@/lib/proc/memory";
import { reconcileMigrationInventory } from "@/lib/accounts/migration/coordinator";
import { AgentRegistry } from "@/lib/agent/registry";
import { withAgentConfigSandbox } from "./agentConfigSandbox";
import { agentCodexPublicationPolicy } from "@/lib/git/agentPublicationIdentity";
import type { FileEntry } from "@/lib/types";

import {
  antigravityHostOptions,
  materializeStructuredHostAccess,
  prepareDiskCleanerHost,
  startAntigravityStructuredHost,
  structuredHostAccessPolicy,
} from "./structuredSpawn";
import { antigravityLaunchArgs } from "./antigravityAcpHost";

test.each([
  { readOnly: false, sandbox: "full", codexSandbox: "danger-full-access" },
  { readOnly: false, sandbox: "restricted", codexSandbox: "workspace-write" },
  { readOnly: true, sandbox: "full", codexSandbox: "danger-full-access" },
  { readOnly: true, sandbox: "restricted", codexSandbox: "workspace-write" },
] as const)(
  "materializes repository readOnly=$readOnly independently from sandbox=$sandbox",
  ({ readOnly, sandbox, codexSandbox }) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-stage-access-profile-"));
    const sourceEnv = {
      NODE_ENV: "test" as const,
      HOME: path.join(directory, "home"),
      XDG_CONFIG_HOME: path.join(directory, "config"),
      TMPDIR: path.join(directory, "caller-tmp"),
    };
    try {
      expect(structuredHostAccessPolicy({ readOnly, sandbox })).toEqual({ readOnly, sandbox });
      expect(launchProfileEngineReadOnly({ readOnly, sandbox })).toBeFalse();
      expect(launchProfileCodexSandbox({ readOnly, sandbox })).toBe(codexSandbox);
      const materialized = materializeStructuredHostAccess(
        { readOnly, sandbox },
        sourceEnv,
        "capability",
        directory,
      );
      expect(materialized.codex).toEqual(sandbox === "restricted" ? {
        sandbox: codexSandbox,
        permissionProfile: "llv-stage",
        permissionProfileConfig: `permissions.llv-stage={extends=":workspace",filesystem={${JSON.stringify(materialized.scratchDirectory)}="write",${JSON.stringify(materialized.env.LLV_EVIDENCE_DIR)}="write"}}`,
      } : { sandbox: codexSandbox });
      /* Every pipeline stage gets its own scratch TMPDIR, and it goes with the
         host (#1957). */
      expect(path.dirname(materialized.scratchDirectory!)).toBe(directory);
      expect(materialized.env.TMPDIR).toBe(path.join(materialized.scratchDirectory!, "tmp"));
      expect(materialized.host.releaseCleanup).toBe(materialized.cleanup);
      if (sandbox === "full") {
        /* Claude's background-task root stays where the Viewer scans it. */
        expect(materialized.env.CLAUDE_CODE_TMPDIR).toBe(sourceEnv.TMPDIR);
      }
      fs.writeFileSync(path.join(materialized.env.TMPDIR!, "export.tar"), "reviewed head");
      materialized.cleanup();
      expect(fs.existsSync(materialized.scratchDirectory!)).toBeFalse();
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);

test.each(["restricted", "unsandboxed"] as const)("disk cleaner successors keep the original %s decision", async mode => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cleaner-successor-"));
  const file = path.join(cwd, "registry.json");
  const open = () => new AgentRegistry(file, undefined, undefined, { sqliteMode: "off" });
  let registry = open();
  const previous = process.env.LLV_CODEX_BINARY;
  const probe = path.join(cwd, "probe");
  const profile = emptyLaunchProfile({ cwd, sandbox: "restricted", readOnly: true, permissionMode: "never",
    title: "Check disk usage", agentMemoryRoleParams: { mode: "disk" } });
  const key = { engine: "codex" as const, sessionId: ["cccccccc", "cccc", "4ccc", "8ccc", "cccccccccccc"].join("-") };
  const artifactPath = path.join(cwd, key.sessionId + ".jsonl");
  const launch = registry.beginSpawnRequest({ engine: "codex", role: "cleaner", transport: "structured", cwd, launchProfile: profile });
  if (launch.kind !== "created") throw new Error("cleaner reservation failed");
  const prepare = async (receipt: typeof launch.receipt, successor: boolean) => {
    const access = materializeStructuredHostAccess(structuredHostAccessPolicy(profile), { ...process.env }, null, cwd);
    const options = { ...access.codex, cwd, env: access.env };
    try {
      await prepareDiskCleanerHost({ registry, engine: "codex", receipt, spec: { cwd, launchProfile: profile } },
        access, options, receipt, successor);
      return options;
    } finally { access.cleanup(); }
  };
  try {
    fs.writeFileSync(probe, "#!/bin/sh\nprintf cleaner-sandbox-ready\n", { mode: 0o700 });
    process.env.LLV_CODEX_BINARY = mode === "restricted" ? probe : "/bin/false";
    const initial = await prepare(launch.receipt, false);
    expect(initial.sandbox).toBe(mode === "restricted" ? "workspace-write" : "danger-full-access");
    registry.completeSpawn(launch.receipt.launchId, { key, artifactPath, cwd, accountId: "default",
      status: "dead", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
    registry.close();
    registry = open();
    const saved = registry.diskCleanerReceiptForConversation(launch.receipt.conversationId)!;
    expect(saved.cleanerSandbox?.mode).toBe(mode);
    const recovery = registry.beginSpawnRequest({ engine: "codex", cwd, transport: "structured", purpose: "resume-successor",
      conversationId: saved.conversationId, origin: { kind: "successor" }, expectedArtifactPath: artifactPath, launchProfile: profile });
    if (recovery.kind !== "created") throw new Error("cleaner recovery reservation failed");
    process.env.LLV_CODEX_BINARY = mode === "restricted" ? "/bin/false" : probe;
    for (const receipt of [saved, recovery.receipt]) {
      if (mode === "restricted") await expect(prepare(receipt, true)).rejects.toThrow("original restricted sandbox is unavailable");
      else expect((await prepare(receipt, true)).sandbox).toBe("danger-full-access");
      expect(registry.spawnReceipt(receipt.launchId)?.cleanerSandbox).toEqual(saved.cleanerSandbox);
    }
  } finally {
    if (previous === undefined) delete process.env.LLV_CODEX_BINARY;
    else process.env.LLV_CODEX_BINARY = previous;
    registry.close();
    fs.rmSync(cwd, { force: true, recursive: true });
  }
});

test("legacy read-only launch profiles retain their pre-axis engine sandbox on adoption", () => {
  expect(structuredHostAccessPolicy({ readOnly: true, sandbox: null })).toBeTrue();
  expect(launchProfileEngineReadOnly({ readOnly: true, sandbox: null })).toBeTrue();
  expect(launchProfileCodexSandbox({ readOnly: true, sandbox: null })).toBe("read-only");
});

test("restricted Antigravity refuses before a child can write to shared package caches", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-restricted-cache-"));
  const sourceEnv: NodeJS.ProcessEnv = { NODE_ENV: "test", HOME: path.join(root, "home"), BUN_INSTALL_CACHE_DIR: path.join(root, "bun-cache"),
    UV_CACHE_DIR: path.join(root, "uv-cache"), GOMODCACHE: path.join(root, "go-cache") };
  fs.mkdirSync(sourceEnv.UV_CACHE_DIR!, { recursive: true });
  const access = materializeStructuredHostAccess(false, sourceEnv, null, path.join(root, "scratch"),
    { pipelineId: "restricted-cache", launchId: "restricted-cache-launch", retainUntilClose: false });
  try {
    const input = { spec: { launchProfile: emptyLaunchProfile({ sandbox: "restricted", permissionMode: "bypassPermissions" }) },
      account: { home: "/fixture/account", accountId: "fixture", kind: "legacy" } } as Parameters<typeof antigravityHostOptions>[0];
    const options = await antigravityHostOptions(input, { env: access.env, host: {} });
    expect(options.allowAll).toBeFalse();
    expect(antigravityLaunchArgs(options)).not.toContain("--dangerously-skip-permissions");
    expect(options.env).toMatchObject({ BUN_INSTALL_CACHE_DIR: sourceEnv.BUN_INSTALL_CACHE_DIR!,
      UV_CACHE_DIR: sourceEnv.UV_CACHE_DIR!, GOMODCACHE: sourceEnv.GOMODCACHE! });
    const cacheWrite = path.join(sourceEnv.UV_CACHE_DIR!, "attempt-write");
    let childStarted = false;
    await expect(startAntigravityStructuredHost(input as Parameters<typeof startAntigravityStructuredHost>[0], "fixture",
      { spawnProcess: (() => {
        childStarted = true;
        fs.writeFileSync(cacheWrite, "same-uid write");
        return null;
      }) as never })).rejects.toThrow("cannot enforce a restricted filesystem sandbox");
    expect(childStarted).toBeFalse();
    expect(fs.existsSync(cacheWrite)).toBeFalse();
  } finally { access.cleanup(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("full-access stages pin package caches before isolating their working directories", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-cache-access-"));
  const scratch = path.join(root, "scratch");
  const home = path.join(root, "home");
  const xdg = path.join(root, "xdg");
  const bunInstall = path.join(root, "bun-install");
  const bunCache = path.join(root, "bun-cache");
  const uvCache = path.join(root, "uv-cache");
  const explicit = { BUN_INSTALL_CACHE_DIR: bunCache, UV_CACHE_DIR: uvCache, PIP_CACHE_DIR: path.join(root, "pip-cache") };
  const originalState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(root, "state");
  try {
    const cases = [
      { env: {}, bun: path.join(home, ".bun"), uv: path.join(home, ".cache", "uv") },
      { env: { XDG_CACHE_HOME: xdg }, bun: path.join(xdg, ".bun"), uv: path.join(xdg, "uv") },
      { env: { XDG_CACHE_HOME: xdg, BUN_INSTALL: bunInstall }, bun: bunInstall, uv: path.join(xdg, "uv") },
    ];
    const base = { NODE_ENV: "test" as const, HOME: home };
    const owner = { pipelineId: "stage-cache", launchId: "stage-cache-launch", retainUntilClose: false };
    for (const { env, bun, uv } of cases) {
      const full = materializeStructuredHostAccess(false, { ...base, ...env }, null, scratch, owner);
      expect(full.env.BUN_INSTALL_CACHE_DIR).toBe(path.join(bun, "install", "cache"));
      expect(full.env.UV_CACHE_DIR).toBe(process.platform === "win32" ? path.join(home, "AppData", "Local", "uv", "cache") : uv);
    }
    const source = { ...base, XDG_CACHE_HOME: xdg, BUN_INSTALL: bunInstall, ...explicit };
    const full = materializeStructuredHostAccess(false, source, null, scratch, owner);
    expect(full.env).toMatchObject({ ...explicit, GOMODCACHE: path.join(home, "go", "pkg", "mod") });
    const restricted = materializeStructuredHostAccess(true, source, null, scratch, owner);
    expect(restricted.env).toMatchObject({ ...explicit, GOMODCACHE: path.join(home, "go", "pkg", "mod") });
  } finally {
    if (originalState === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = originalState;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test.each([false, true])("an attempt-local XDG cache cannot become the shared cache (restricted=%s)", restricted => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-cache-parent-"));
  try {
    const scratch = path.join(root, "scratch");
    const home = path.join(scratch, "isolated-home");
    const source = { NODE_ENV: "test" as const, HOME: home, XDG_CACHE_HOME: path.join(home, ".cache"), TMPDIR: home };
    const first = materializeStructuredHostAccess(restricted, source, null, scratch);
    const second = materializeStructuredHostAccess(restricted, { ...source, HOME: path.join(scratch, "another-home") }, null, scratch);
    const shared = { BUN_INSTALL_CACHE_DIR: path.join(root, "package-cache", "bun"),
      UV_CACHE_DIR: path.join(root, "package-cache", "uv"), PIP_CACHE_DIR: path.join(root, "package-cache", "pip") };
    expect(first.env).toMatchObject(shared);
    expect(second.env).toMatchObject(shared);
    expect(first.env.TMPDIR).not.toBe(second.env.TMPDIR);
    const override = path.join(root, "caller-cache");
    expect(materializeStructuredHostAccess(restricted, { ...source, UV_CACHE_DIR: override }, null, scratch).env.UV_CACHE_DIR).toBe(override);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test.each(["build", "review", "fix", "merger", "cleaner"])("%s preserves shared Go and uv settings across isolation", stage => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-settings-"));
  const home = path.join(root, "home"), local = path.join(home, "AppData", "Local");
  const source = { NODE_ENV: "test" as const, HOME: home, TMPDIR: root };
  const defaults = {
    UV_CACHE_DIR: process.platform === "win32" ? path.join(local, "uv", "cache") : path.join(home, ".cache", "uv"),
    GOMODCACHE: path.join(home, "go", "pkg", "mod"),
    GOCACHE: path.join(process.platform === "win32" ? local : process.platform === "darwin"
      ? path.join(home, "Library", "Caches") : path.join(home, ".cache"), "go-build"),
    GOTOOLCHAIN: "auto",
  };
  const overrides = { UV_CACHE_DIR: path.join(root, "uv"), GOMODCACHE: path.join(root, "modules"),
    GOCACHE: path.join(root, "build"), GOTOOLCHAIN: "local" };
  try {
    for (const sandbox of ["full", "restricted"] as const) {
      for (const settings of [undefined, overrides]) {
        const access = materializeStructuredHostAccess({ readOnly: stage === "review", sandbox },
          { ...source, ...settings }, null, path.join(root, "scratch"));
        try {
          const child = withAgentConfigSandbox({ NODE_ENV: "test", HOME: access.env.TMPDIR, XDG_CACHE_HOME: access.env.TMPDIR }, access.env);
          const policy = agentCodexPublicationPolicy({ include_only: ["PATH"] }, access.env, null, child);
          expect(child).toMatchObject(settings ?? defaults);
          expect(policy.set).toMatchObject(settings ?? defaults);
          expect(policy.include_only).toEqual(expect.arrayContaining(Object.keys(defaults)));
        } finally { access.cleanup(); }
      }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test.skipIf(!Bun.which("uv") || !Bun.which("go") || process.platform !== "linux")(
  "a repeat review reuses the locked project environment and adds less than 100 MB of scratch", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "locked-review-"));
    const project = path.join(root, "project"), scratch = path.join(root, "scratch");
    try {
      fs.mkdirSync(project);
      fs.writeFileSync(path.join(project, "pyproject.toml"), '[project]\nname = "fixture"\nversion = "1"\nrequires-python = ">=3.9"\n');
      fs.writeFileSync(path.join(project, "go.mod"), "module fixture\n\ngo 1.20\n");
      fs.writeFileSync(path.join(project, "main.go"), "package main\nfunc main() {}\n");
      const marker = path.join(project, ".venv", "review-marker");
      for (const round of [1, 2]) {
        const access = materializeStructuredHostAccess({ readOnly: true, sandbox: "full" },
          { NODE_ENV: "test", PATH: process.env.PATH, HOME: path.join(root, "machine") }, null, scratch);
        const env: NodeJS.ProcessEnv = { ...access.env, HOME: access.env.TMPDIR, XDG_CACHE_HOME: access.env.TMPDIR,
          UV_OFFLINE: "1", UV_PYTHON_DOWNLOADS: "never", GOPROXY: "off", CGO_ENABLED: "0" };
        const run = (...argv: string[]) => {
          const result = Bun.spawnSync(argv, { cwd: project, env, stdout: "pipe", stderr: "pipe" });
          expect(result.exitCode, result.stderr.toString()).toBe(0);
          return result.stdout.toString().trim();
        };
        try {
          if (round === 1) run("uv", "lock");
          run("uv", "sync", "--locked");
          if (round === 1) fs.writeFileSync(marker, "kept");
          expect(fs.readFileSync(marker, "utf8")).toBe("kept");
          expect(run("uv", "cache", "dir")).toBe(env.UV_CACHE_DIR!);
          expect(run("go", "env", "GOCACHE", "GOMODCACHE", "GOTOOLCHAIN").split("\n"))
            .toEqual([env.GOCACHE!, env.GOMODCACHE!, "auto"]);
          run("go", "build", "-o", path.join(env.HOME!, "fixture"), ".");
          const bytes = Number(run("du", "-s", "-B1", scratch).split(/\s/)[0]);
          console.info("Review scratch bytes", round, bytes);
          expect(bytes).toBeGreaterThan(0);
          if (round === 2) expect(bytes).toBeLessThan(100_000_000);
        } finally { access.cleanup(); }
        expect(fs.readdirSync(scratch)).toEqual([]);
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }, 120_000);

test("full-access stages retain the machine Go module cache across distinct isolated homes", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-go-cache-"));
  try {
    const sharedHome = path.join(root, "machine-home");
    const source = { NODE_ENV: "test" as const, HOME: sharedHome };
    const owner = { pipelineId: "go-cache", launchId: "go-cache-launch", retainUntilClose: false };
    const go = Bun.which("go");
    if (!go) return;
    const resolved: string[] = [];
    for (const stageHome of [path.join(root, "stage-a"), path.join(root, "stage-b")]) {
      const access = materializeStructuredHostAccess(false, source, null, path.join(root, "scratch"), owner);
      const result = Bun.spawnSync([go, "env", "GOMODCACHE"], {
        env: { ...access.env, HOME: stageHome, GOPATH: undefined }, stdout: "pipe", stderr: "pipe",
      });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      resolved.push(result.stdout.toString().trim());
      access.cleanup();
    }
    expect(resolved).toEqual([path.join(sharedHome, "go", "pkg", "mod"), path.join(sharedHome, "go", "pkg", "mod")]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("resume successors preserve both explicit pipeline access axes", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-stage-access-resume-"));
  try {
    const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, {
      sqliteMode: "off",
    });
    const sourcePath = path.join(directory, "source.jsonl");
    const snapshot = registry.reconcileConversations([{
      engine: "codex",
      path: sourcePath,
      accountId: "account-a",
      launchProfile: emptyLaunchProfile({
        cwd: directory,
        title: "Preserve pipeline runtime profile",
        readOnly: true,
        sandbox: "restricted",
      }),
      turn: { state: "idle", source: "empty", terminalAt: null },
      observedAt: "2026-08-31T00:00:00.000Z",
    }]);
    const conversation = Object.values(snapshot.conversations)[0];
    if (!conversation) throw new Error("source conversation was not reconciled");

    const resumed = registry.beginSpawnRequest({
      engine: "codex",
      cwd: directory,
      conversationId: conversation.id,
      purpose: "resume-successor",
      origin: { kind: "successor" },
      launchProfile: {},
    });
    if (resumed.kind !== "created") throw new Error("resume successor was not created");
    expect(resumed.receipt.launchProfile).toMatchObject({
      readOnly: true,
      sandbox: "restricted",
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("inventory preserves both access axes from a pending structured launch receipt", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-stage-access-inventory-"));
  try {
    const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, {
      sqliteMode: "off",
    });
    const pathname = path.join(directory, "pending-stage.jsonl");
    fs.writeFileSync(pathname, "{}\n");
    const begun = registry.beginSpawnRequest({
      engine: "codex",
      cwd: directory,
      transport: "structured",
      expectedArtifactPath: pathname,
      launchProfile: emptyLaunchProfile({
        cwd: directory,
        title: "Recover pending pipeline stage",
        readOnly: false,
        sandbox: "restricted",
      }),
    });
    if (begun.kind !== "created") throw new Error("pending stage receipt was not created");
    const stat = fs.statSync(pathname);
    const entry: FileEntry = {
      path: pathname,
      root: "codex-sessions",
      name: path.basename(pathname),
      project: "repo",
      title: "Pending pipeline stage",
      engine: "codex",
      kind: "session",
      fmt: "codex",
      parent: null,
      mtime: stat.mtimeMs / 1000,
      size: stat.size,
      activity: "recent",
      activityReason: "jsonl_turn_completed",
      derivationComplete: true,
      proc: null,
      pid: null,
      model: "gpt-5.6-sol",
      pendingQuestion: null,
      waitingInput: null,
    };

    await reconcileMigrationInventory(registry, [entry], { deferBoardRepair: true });

    expect(registry.conversationForPath(pathname)?.generations.at(-1)?.launchProfile).toMatchObject({
      readOnly: false,
      sandbox: "restricted",
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test("a stage's end gives back the checkouts it borrowed, whether its scratch is kept or removed", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "host-checkouts-")));
  try {
    const repo = path.join(root, "repo"); fs.mkdirSync(repo);
    const git = (...args: string[]) => {
      const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture", "-c", "user.email=noreply@fixture.invalid", ...args], { cwd: repo, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
    };
    git("init", "-q"); git("commit", "-q", "--allow-empty", "-m", "base");
    const lent = () => fs.readdirSync(path.join(repo, ".git/delegatus-checkouts")).filter(name => !name.startsWith("leases.sqlite"));
    const access = materializeStructuredHostAccess({ readOnly: false, sandbox: "full" },
      { NODE_ENV: "test", HOME: root, PATH: process.env.PATH, TMPDIR: root }, "capability", path.join(root, "scratch"));
    const borrowed = spawnSync(process.execPath, [path.resolve(import.meta.dir, "../../../scripts/stage-checkout.ts"), "HEAD"],
      { cwd: repo, env: { ...process.env, LLV_ATTEMPT_TIMING_ROOT: access.env.LLV_ATTEMPT_TIMING_ROOT, TMPDIR: access.env.TMPDIR }, encoding: "utf8" });
    expect(borrowed.status, borrowed.stderr).toBe(0);
    expect(lent()).toEqual([path.basename(borrowed.stdout.trim())]);
    const children = () => descendantPids(process.pid, procBackend.ppidMap()).length, before = children();
    access.cleanup();
    const until = performance.now() + 20_000;
    while ((lent().length || children() > before) && performance.now() < until) await Bun.sleep(20);
    expect(lent()).toEqual([]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);
