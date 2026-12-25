import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { afterAll, expect, test } from "bun:test";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "startup-adoption-memory-"));
const previous = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  LLV_STATE_DIR: process.env.LLV_STATE_DIR, DELEGATUS_STATE_DIR: process.env.DELEGATUS_STATE_DIR };
process.env.HOME = directory;
process.env.XDG_CONFIG_HOME = path.join(directory, "config");
process.env.LLV_STATE_DIR = path.join(directory, "state");
process.env.DELEGATUS_STATE_DIR = process.env.LLV_STATE_DIR;
/* The minified fixture below runs a nested `bun test`. Under a gate with
   several file runners the transform and the nested run together took 45 s,
   past both the old 15 s child deadline and the 30 s test timeout; a test that
   timed out left that child running past teardown. So the child's deadline
   comes from what is left of the test's own budget, the nested tests get that
   budget in place of the 5 s default, and every exit path, including a
   timed-out test, stops the child and waits for it to close. */
const MINIFIED_FIXTURE_TEST_MS = 180_000;
/** Kept back from the test budget for the kill, the close and the report. */
const MINIFIED_FIXTURE_MARGIN_MS = 20_000;
let fixtureChild: { child: ChildProcess; closed: Promise<unknown> } | null = null;
async function stopFixtureChild(): Promise<void> {
  const owned = fixtureChild;
  if (!owned) return;
  if (owned.child.exitCode === null && owned.child.signalCode === null) owned.child.kill("SIGKILL");
  await owned.closed;
  if (fixtureChild === owned) fixtureChild = null;
}

afterAll(async () => {
  await stopFixtureChild();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(directory, { recursive: true, force: true });
});

const { AgentRegistry } = await import("@/lib/agent/registry");
const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
const { structuredStartupAdoptionFilter } = await import(process.env.STARTUP_ADOPTION_MINIFIED_MODULE ?? "./startup") as typeof import("./startup");

test("completed adoption predicates release the preparation snapshot and retain pending-work decisions", async () => {
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const artifactPath = path.join(directory, "memory-session.jsonl");
  fs.writeFileSync(artifactPath, "");
  const conversation = registry.ensureConversation("codex", artifactPath, null);
  const key = { engine: "codex" as const, sessionId: conversation.generations[0]!.id };
  registry.upsert({ key, artifactPath, cwd: directory, accountId: null,
    launchProfile: emptyLaunchProfile({ cwd: directory }), status: "idle", host: null,
    structuredHost: { kind: "codex-app-server", endpoint: "fake:memory", process: null,
      eventCursor: 0, protocolVersion: "test", writerClaimEpoch: 0, activeTurnRef: null,
      pendingAttention: [], activeFlags: [] },
    claimEpoch: 0, claimOwner: null, pendingAction: null });
  const entry = registry.readOnlySnapshot().entries[`codex:${key.sessionId}`]!;
  const signals = { hostedRunningConversationIds: new Set<string>(),
    pendingOperationConversationIds: new Set([conversation.id]),
    pendingCodexContinuationConversationIds: new Set<string>(), admittedMessages: new Map() };
  const prepare = async () => {
    // A captured generation has its own lifetime, separate from the registry's
    // current cache. The returned predicates need only its selected facts.
    const snapshot = structuredClone(registry.readOnlySnapshot());
    const reference = new WeakRef(snapshot);
    const predicate = await structuredStartupAdoptionFilter(registry, signals, snapshot);
    return { reference, predicate };
  };
  try {
    const { reference, predicate } = await prepare();
    expect(predicate(entry)).toBe(true);
    expect(predicate.pendingWork(entry)).toBe(true);
    for (let i = 0; i < 8; i++) {
      await Bun.sleep(1);
      Bun.gc(true);
    }
    await Bun.sleep(1);
    expect(reference.deref() === undefined).toBe(true);
    expect(predicate(entry)).toBe(true);
    expect(predicate.pendingWork(entry)).toBe(true);
  } finally {
    registry.close();
  }
});

test.skipIf(Boolean(process.env.STARTUP_ADOPTION_MINIFIED_MODULE))(
  "production minification preserves the adoption snapshot lifetime boundary", async () => {
    const started = performance.now();
    const { loadBindings, transform, minify } = await import("next/dist/build/swc");
    await loadBindings();
    const sourceFile = path.join(import.meta.dir, "startup.ts");
    const transformed = await transform(fs.readFileSync(sourceFile, "utf8"), {
      filename: sourceFile,
      jsc: { parser: { syntax: "typescript" }, target: "es2022" },
      module: { type: "es6" },
    });
    // Keep this one transformed module separate while its imports use the real
    // source dependencies, as the ordinary lifetime fixture does.
    const code = transformed.code.replace(/(from\s*|import\s*\()(["'])((?:\.\.?\/|@\/)[^"']+)\2/g,
      (_match: string, prefix: string, _quote: string, specifier: string) =>
        `${prefix}${JSON.stringify(specifier.startsWith("@/")
          ? path.resolve(import.meta.dir, "../..", specifier.slice(2))
          : path.resolve(import.meta.dir, specifier))}`);
    const result = await minify(code, {
      compress: { inline: 2, global_defs: { "process.env.__NEXT_PRIVATE_MINIMIZE_MACRO_FALSE": false } },
      mangle: { reserved: ["AbortSignal"] },
      module: "unknown",
      output: { comments: false },
    });
    const compiled = path.join(directory, "startup.min.mjs");
    fs.writeFileSync(compiled, result.code);
    const preparedMs = Math.round(performance.now() - started);
    const childBudgetMs = MINIFIED_FIXTURE_TEST_MS - MINIFIED_FIXTURE_MARGIN_MS - preparedMs;
    if (childBudgetMs <= 0) throw new Error(`Minifying startup.ts took ${preparedMs} ms, leaving no time for the lifetime fixture`);
    const child = spawn(process.execPath, ["test", import.meta.path,
      path.join(import.meta.dir, "startup.quarantine.test.ts"), "--test-name-pattern",
      "completed adoption predicates|scheduled row retry releases", "--timeout", String(Math.min(60_000, childBudgetMs))], {
      cwd: path.resolve(import.meta.dir, "../../.."),
      env: { ...process.env, STARTUP_ADOPTION_MINIFIED_MODULE: compiled },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>(resolve => {
      child.once("error", error => resolve({ code: null, signal: null, error }));
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    fixtureChild = { child, closed };
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (part: Buffer) => {
      output = (output + part.toString()).slice(-8_000);
    });
    let expired = false;
    const deadline = setTimeout(() => { expired = true; void stopFixtureChild(); }, childBudgetMs);
    let exit: Awaited<typeof closed>;
    try {
      exit = await closed;
    } finally {
      clearTimeout(deadline);
      await stopFixtureChild();
    }
    if (exit.error) throw exit.error;
    if (exit.code !== 0) {
      const reason = expired ? `was stopped after ${childBudgetMs} ms (minification took ${preparedMs} ms)`
        : `exited ${exit.code ?? exit.signal}`;
      throw new Error(`Minified lifetime fixture ${reason}:\n${output}`);
    }
    expect(exit.code).toBe(0);
  }, MINIFIED_FIXTURE_TEST_MS,
);
