import { awaitGuardian } from "./guardianReady";
import { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { captureProcessIdentity, processIdentityStatus, type ProcessIdentity } from "@/lib/processIdentity";
import { procBackend } from "@/lib/proc";
import { stopFixtureProcess } from "./fixtureProcess";
import { admitPortableTestRunner } from "./portableTestAdmission";

/** A zombie can retain its PID and start token until the runner reaps its
 * handle. It has exited and must not keep an owned-child teardown open. */
export function ownedTestChildIsRunning(
  identity: ProcessIdentity,
  status: typeof processIdentityStatus = processIdentityStatus,
  exited: (pid: number) => boolean = pid => procBackend.processExited(pid),
): boolean {
  return status(identity) === "alive" && !exited(identity.pid);
}

/** Drain short lived kernel-owned descendants before reporting an ownership
 * leak. Under load, process exit and cgroup membership updates can lag by a few
 * seconds; a persistent orphan still fails after the bounded drain window. */
export async function waitForOwnedScopeDrain<T>(input: {
  members: () => T[];
  wait: (milliseconds: number) => Promise<unknown>;
  now?: () => number;
  timeoutMs?: number;
}): Promise<T[]> {
  const now = input.now ?? Date.now;
  // Bun's default hook timeout is five seconds. Leave time for the cleanup
  // hook to report a persistent orphan before that outer timeout fires.
  const deadline = now() + (input.timeoutMs ?? 3_000);
  let remaining = input.members();
  while (remaining.length && now() < deadline) {
    await input.wait(20);
    remaining = input.members();
  }
  return remaining;
}

/** The preload owns real subprocess handles before spawn returns. This covers
 * imported aliases, fork/execFile and product helpers exercised by a test, too.
 * A separate guardian retains the identities if the test runner is SIGKILLed.
 * The caller awaits the returned teardown before releasing this root.
 */
export async function beginTestChildOwnership(root: string, launch?: { prefix: string[]; env: NodeJS.ProcessEnv }): Promise<() => Promise<void>> {
  if (process.platform !== "linux" || !process.env.LLV_OWNED_TEST_RUN_CGROUP) admitPortableTestRunner();
  const owner = captureProcessIdentity(process.pid);
  const supervisor = captureProcessIdentity(process.ppid);
  const cgroup = process.platform === "linux" ? process.env.LLV_OWNED_TEST_RUN_CGROUP : undefined;
  if (cgroup && (Number(process.env.LLV_OWNED_TEST_RUNNER_PID) !== process.pid
    || !fs.readFileSync("/proc/self/cgroup", "utf8").split("\n").includes(`0::${cgroup}`))) {
    throw new Error("test cleanup has no verified owning cgroup");
  }
  const scopeChildren = () => cgroup
    ? fs.readFileSync(path.join("/sys/fs/cgroup", cgroup, "cgroup.procs"), "utf8").trim().split(/\s+/).map(Number)
      .filter(pid => pid > 0 && pid !== owner.pid && !(pid === supervisor.pid && processIdentityStatus(supervisor) === "alive") && !procBackend.processExited(pid))
    : [];
  const ledger = path.join(root, "owned-test-children.jsonl");
  fs.writeFileSync(ledger, "", { mode: 0o600 });
  const rawBunSpawn = Bun.spawn;
  const rawBunSpawnSync = Bun.spawnSync;
  // An admitted cgroup owns the complete tree in the test's private service.
  // Otherwise a portable guardian retains the recorded child identities.
  const guardian = cgroup ? null : rawBunSpawn([...(launch?.prefix ?? [process.execPath]),
    path.resolve(import.meta.dir, "../../../scripts/test-child-guardian.ts"), ledger, JSON.stringify(owner)],
    { env: launch?.env ?? process.env, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  if (guardian) await awaitGuardian(guardian);
  const nodeChildren = new Map<ChildProcess, ProcessIdentity>();
  const bunChildren = new Map<ReturnType<typeof Bun.spawn>, ProcessIdentity>();
  const record = (pid: number) => {
    const identity = captureProcessIdentity(pid);
    if (identity.startIdentity && identity.bootEpoch) fs.appendFileSync(ledger, `${JSON.stringify(identity)}\n`);
    return identity;
  };
  const prototype = ChildProcess.prototype as ChildProcess & { spawn(...args: unknown[]): unknown };
  const rawNodeSpawn = prototype.spawn;
  prototype.spawn = function (...args: unknown[]) {
    const options = args[0] as { envPairs?: string[] };
    if (options.envPairs && !options.envPairs.some(pair => pair.startsWith("LLV_FIXTURE_PARENT_IDENTITY="))) {
      options.envPairs = [...options.envPairs, `LLV_FIXTURE_PARENT_IDENTITY=${JSON.stringify(owner)}`];
    }
    const result = Reflect.apply(rawNodeSpawn, this, args);
    if (this.pid !== undefined) nodeChildren.set(this, record(this.pid));
    return result;
  };
  Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => {
    const index = Array.isArray(args[0]) ? 1 : 0;
    const options = args[index] as { env?: NodeJS.ProcessEnv } | undefined;
    // Bun's default spawn environment is its startup snapshot, rather than
    // process.env as changed by the preload. Supply the binding explicitly in
    // both overloads, including calls with no options object.
    const inherited = options?.env ?? process.env;
    args[index] = { ...options, env: { ...inherited, LLV_FIXTURE_PARENT_IDENTITY: inherited.LLV_FIXTURE_PARENT_IDENTITY || JSON.stringify(owner) } } as never;
    const child = Reflect.apply(rawBunSpawn, Bun, args) as ReturnType<typeof Bun.spawn>;
    bunChildren.set(child, record(child.pid));
    return child;
  }) as typeof Bun.spawn;
  Bun.spawnSync = ((...args: Parameters<typeof Bun.spawnSync>) => {
    const index = Array.isArray(args[0]) ? 1 : 0;
    const options = args[index] as { env?: NodeJS.ProcessEnv } | undefined;
    args[index] = { ...options, env: options?.env ?? process.env } as never;
    return Reflect.apply(rawBunSpawnSync, Bun, args);
  }) as typeof Bun.spawnSync;
  // Fixtures bind to this recorded runner, including a parent that exits
  // before the fixture's first import. Explicit fixture env overrides win.
  process.env.LLV_FIXTURE_PARENT_IDENTITY = JSON.stringify(owner);
  return async () => {
    prototype.spawn = rawNodeSpawn; Bun.spawn = rawBunSpawn; Bun.spawnSync = rawBunSpawnSync;
    const survivors = [...nodeChildren].filter(([, identity]) => ownedTestChildIsRunning(identity)).map(([child]) => child);
    const bunSurvivors = [...bunChildren].filter(([, identity]) => ownedTestChildIsRunning(identity)).map(([child]) => child);
    for (const child of survivors) await stopFixtureProcess(child);
    for (const child of bunSurvivors) {
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 500);
      try { await Promise.race([child.exited, Bun.sleep(2_000).then(() => { throw new Error(`owned test child ${child.pid} survived cleanup`); })]); }
      finally { clearTimeout(force); }
    }
    fs.writeFileSync(`${ledger}.done`, "done");
    if (guardian) await Promise.race([guardian.exited, Bun.sleep(3_000).then(() => {
      guardian.kill("SIGKILL"); throw new Error("owned test child guardian did not finish");
    })]);
    const identities = fs.readFileSync(ledger, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    if (identities.some(identity => ownedTestChildIsRunning(identity))) throw new Error("owned test child survived the final identity check");
    // Native CLIs can fork their own protocol servers. Keep the test runner
    // alive while those kernel-owned children finish shutdown, then fail with
    // identities if they exceed the bound. The service reaps persistent tails.
    const remaining = await waitForOwnedScopeDrain({ members: scopeChildren, wait: milliseconds => Bun.sleep(milliseconds) });
    if (remaining.length) throw new Error(`owned test scope children survived teardown: ${remaining.map(pid => `${pid} (${procBackend.processIdentity(pid)})`).join(", ")}`);
    if (survivors.length || bunSurvivors.length || (guardian && guardian.exitCode !== 0)) {
      throw new Error(`owned test children survived teardown: ${[...survivors, ...bunSurvivors].map(child => child.pid).join(", ")}; guardian=${guardian?.exitCode ?? "kernel"}`);
    }
  };
}
