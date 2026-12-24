import { cleanupRoleMemoryDispatch, cleanups, fixture, ownedIdleChild } from "./engine.roleMemoryDispatch.fixture";
import { afterEach, expect, test } from "bun:test";
import path from "node:path";
import fs from "node:fs";
import { ROLE_MEMORY_PREPARATION_MESSAGE } from "@/lib/memory/roleStore";
import { captureProcessIdentity, processIdentityStatus, type ProcessIdentity } from "@/lib/processIdentity";
import { agentRegistry, type AgentRegistryEntry } from "@/lib/agent/registry";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { runStructuredHostRetirementSweep } from "@/lib/runtime/structuredHostRetirement";
import { terminateStructuredHostTree } from "@/lib/runtime/structuredHostControl";
import { RuntimeJournal } from "@/runtime-host/journal";
import { defaultPipelinePorts, loadPipelines, patchPipeline, savePipelines, tickPipelines } from "./engine.fixture";

afterEach(cleanupRoleMemoryDispatch);

const UNRECORDED_DELIVERY = "delivery was accepted and the delivery journal holds no record of it";

let launch = 0;

async function exitedProcess(): Promise<ProcessIdentity> {
  const child = await ownedIdleChild();
  const identity = captureProcessIdentity(child.pid);
  child.stdin.end();
  await child.exited;
  return identity;
}

/** A launch whose host started, was stopped with its whole tree confirmed gone,
 * and never wrote its staged transcript. `shape` is how its failure settled. */
async function failedLaunch( engine: "codex" | "claude", shape: "role-memory" | "unrecorded-delivery",
  change: (entry: AgentRegistryEntry) => Partial<AgentRegistryEntry> | Promise<Partial<AgentRegistryEntry>> = () => ({})) {
  const name = `transcriptless-${++launch}`;
  const f = await fixture(name, undefined, engine);
  const launchId = f.launches[0]!, conversationId = f.attempt().conversationId!;
  const staged = f.stage("live");
  const exited = await exitedProcess();
  const stopped = { ...staged, status: "dead", structuredHost: null, structuredHostOperationId: launchId,
    hostExitProcess: exited, structuredTerminationSurvivors: [],
    structuredTreeExit: { process: exited, claimEpoch: staged.claimEpoch } } as unknown as AgentRegistryEntry;
  f.registry.upsert({ ...stopped, ...await change(stopped) });
  f.registry.failSpawn(launchId, shape === "role-memory" ? ROLE_MEMORY_PREPARATION_MESSAGE : UNRECORDED_DELIVERY);
  const journal = new RuntimeJournal(path.join(process.env.LLV_STATE_DIR!, `${name}.sqlite`), { structuredHosts: true });
  cleanups.push(() => journal.close());
  let offline = true;
  const client = {
    operationStatus: async (id: string) => {
      if (offline) throw new Error("journal offline");
      return journal.operationResult(id);
    },
    // Retention already removed the events that could prove the message never ran.
    launchDispatchEvidence: async (conversation: string, launch: string, message: string) =>
      ({ ...journal.launchDispatchEvidence(conversation, launch, message), retentionFloorSeq: 1 }),
  } as RuntimeHostClient;
  const ports = defaultPipelinePorts({ spawnRecoveryClient: () => client });
  for (const port of ["failStoppedStageLaunch", "originalLaunchOperations", "conversationDeliveryOutstanding", "conversationHostProcess",
    "conversationHostExited", "conversationRegistered", "stageHostTreeStillRunning", "withRetryRegistryWriter", "firstMessageDelivery",
    "transcriptlessLaunchRefusal"] as const) Object.assign(f.h.ports, { [port]: ports[port] });
  if (shape === "unrecorded-delivery") {
    f.h.ports.firstMessageDelivery = id => id !== launchId ? null : { operationId: `spawn_message_${launchId}`, conversationId,
      state: "failed", kind: "send", evidence: "delivery-record", clientMessageId: null, reason: UNRECORDED_DELIVERY,
      acceptedAt: null, settledAt: null, duplicateRisk: true, resend: null };
    const lane = loadPipelines()[0]!;
    const attempt = lane.runs[0]!.attempts[0]!;
    delete attempt.roleMemoryDispatchWait;
    delete attempt.controllerWait;
    attempt.state = "needs_decision";
    lane.state = "needs_decision";
    lane.stateDetail = attempt.error = UNRECORDED_DELIVERY;
    savePipelines([lane]);
  } else {
    // The first pass opens the settlement wait; its deadline then passes.
    await tickPipelines([], f.h.ports);
    f.h.advanceWallClock(11 * 60_000);
    for (let i = 0; i < 5 && loadPipelines()[0]!.state !== "needs_decision"; i++) {
      await tickPipelines([], f.h.ports);
      f.h.advanceWallClock(1_000);
    }
  }
  // A journal that stays unreadable cannot settle the role-memory wait either.
  offline = shape === "role-memory";
  const lane = loadPipelines()[0]!;
  expect(lane.state, lane.stateDetail ?? "").toBe("needs_decision");
  expect(fs.existsSync(staged.artifactPath)).toBe(false);
  f.h.ports.spawnAgent = f.normalSpawn;
  return { ...f, lane, launchId, artifactPath: staged.artifactPath, retry: () => patchPipeline(lane.id, { action: "retry-stage" }, f.h.ports) };
}

type Failed = Awaited<ReturnType<typeof failedLaunch>>;

async function expectRetained(f: Failed, missing: string) {
  const refused = await f.retry();
  expect(refused.status).toBe(409);
  expect(refused.error).toContain(missing);
  for (let i = 0; i < 3; i++) { f.h.advanceWallClock(1_000); await tickPipelines([], f.h.ports); }
  expect(f.replacements).toHaveLength(0);
  const current = loadPipelines()[0]!;
  expect(current.state).toBe("needs_decision");
  expect(current.runs[0]!.attempts).toHaveLength(1);
  expect(current.runs[0]!.attempts[0]!.launchId).toBe(f.launchId);
}

for (const engine of ["codex", "claude"] as const) for (const shape of ["role-memory", "unrecorded-delivery"] as const) {
  test(`retry-stage replaces a stopped ${engine} launch that left no transcript (${shape})`, async () => {
    const f = await failedLaunch(engine, shape);
    expect((await f.retry()).error).toBeUndefined();
    for (let i = 0; i < 3; i++) { f.h.advanceWallClock(1_000); await tickPipelines([], f.h.ports); }
    const attempts = loadPipelines()[0]!.runs[0]!.attempts;
    expect(attempts.map(attempt => attempt.state)).toEqual(["failed", "running"]);
    expect(attempts[0]).toMatchObject({ launchId: f.launchId, error: expect.stringContaining(f.launchId) });
    expect(f.replacements).toHaveLength(1);
    expect(attempts[1]!.launchId).toBe(f.replacements[0]!);
    expect(f.registry.spawnReceipt(f.launchId)?.state).toBe("failed");
  });
}

for (const shape of ["role-memory", "unrecorded-delivery"] as const) {
  test.each([
    { name: "a process of its tree still runs", missing: "may still be running", delivered: "is still running",
      change: async () => ({ structuredTerminationSurvivors: [captureProcessIdentity((await ownedIdleChild()).pid)] }) },
    { name: "its process tree was never captured", missing: "whole process tree was never confirmed",
      change: () => ({ structuredTerminationSurvivors: undefined, structuredTreeExit: undefined }) },
    { name: "an older release stored only an empty survivor list", missing: "whole process tree was never confirmed",
      change: () => ({ structuredTreeExit: undefined }) },
    { name: "the confirmed tree belonged to another host process", missing: "whole process tree was never confirmed",
      change: async () => ({ structuredTreeExit: { process: await exitedProcess(), claimEpoch: 0 } }) },
    { name: "its row was claimed again after the tree was confirmed", missing: "whole process tree was never confirmed",
      change: () => ({ claimEpoch: 1 }) },
    { name: "no host exit was recorded", missing: "no exited host process is recorded", delivered: "is not proven stopped",
      change: () => ({ hostExitProcess: undefined }) },
    { name: "its host process still runs", missing: "is not proven exited", delivered: "is still running",
      change: async () => ({ hostExitProcess: captureProcessIdentity((await ownedIdleChild()).pid) }) },
    { name: "a writer still claims its session", missing: "not recorded as stopped", delivered: "unresolved registry writer custody",
      change: () => ({ claimOwner: "structured-host:fixture" }) },
    { name: "another launch owns its registry row", missing: "no longer matches the launch",
      change: () => ({ structuredHostOperationId: "launch-other" }) },
  ])(`retry-stage keeps a launch without a transcript when $name (${shape})`, async ({ change, missing, delivered }) => {
    await expectRetained(await failedLaunch("codex", shape, change), shape === "role-memory" ? missing : delivered ?? missing);
  });

  test(`retry-stage keeps a failed launch whose transcript exists (${shape})`, async () => {
    const f = await failedLaunch("codex", shape);
    fs.writeFileSync(f.artifactPath, JSON.stringify({ type: "session_meta", payload: { id: "fixture" } }) + "\n");
    await expectRetained(f, shape === "role-memory" ? "its staged transcript is not proven absent" : "transcript");
  });

  test(`a transcript that appears while the release commits keeps the original launch (${shape})`, async () => {
    const f = await failedLaunch("codex", shape);
    const fenced = f.h.ports.withRetryRegistryWriter!;
    f.h.ports.withRetryRegistryWriter = (file, validate, commit) => fenced(file, () => {
      fs.writeFileSync(f.artifactPath, JSON.stringify({ type: "session_meta", payload: { id: "fixture" } }) + "\n");
      validate();
    }, commit);
    await expectRetained(f, "changed before the retry committed");
  });

  test(`a pending delivery keeps a launch without a transcript (${shape})`, async () => {
    const f = await failedLaunch("codex", shape);
    f.h.ports.conversationDeliveryOutstanding = () => true;
    await expectRetained(f, "pending delivery");
  });
}

/** A real host process on the launch's row, with a child that left its group
 * and outlives it. */
async function hostWithDetachedChild(stopped: AgentRegistryEntry) {
  const root = Bun.spawn([process.execPath, "-e", `
    const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    child.unref();
    console.log(child.pid);
    process.stdin.resume();
    process.stdin.on("end", () => process.exit(0));
  `], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const reader = root.stdout.getReader();
  const child = captureProcessIdentity(Number(new TextDecoder().decode((await reader.read()).value).trim()));
  reader.releaseLock();
  cleanups.push(async () => {
    if (root.exitCode === null) root.kill("SIGKILL");
    await root.exited;
    if (processIdentityStatus(child) === "alive") process.kill(child.pid, "SIGKILL");
  });
  const process_ = captureProcessIdentity(root.pid);
  agentRegistry().upsert({ ...stopped, status: "live", hostExitProcess: undefined, structuredTerminationSurvivors: undefined,
    structuredTreeExit: undefined, structuredHost: { kind: "codex-app-server", endpoint: `stdio:${root.pid}`, process: process_,
      eventCursor: 0, protocolVersion: null, writerClaimEpoch: 0, activeTurnRef: null, pendingAttention: [], activeFlags: [] } });
  return { root, process: process_, child, row: () => agentRegistry().hostEntry(stopped.key)! };
}

type RealHost = Awaited<ReturnType<typeof hostWithDetachedChild>>;

async function stopWholeTree(host: RealHost) {
  const { key } = host.row();
  const registry = agentRegistry();
  const root = { pid: host.process.pid, startIdentity: host.process.startIdentity!, bootEpoch: host.process.bootEpoch! };
  expect(await terminateStructuredHostTree({ kind: "structured", ...root, engine: "codex", sessionId: key.sessionId,
    conversationId: null, seat: false, turnBusy: false, owned: false, lastActiveAt: null }, {
    terminateOwnedHost: async () => false,
    persistCapturedTree: identities => registry.recordStructuredTerminationSurvivors(key, root, identities),
  })).toMatchObject({ ok: true });
  await host.root.exited;
  expect(processIdentityStatus(host.child)).toBe("dead");
}

for (const shape of ["role-memory", "unrecorded-delivery"] as const) {
  test(`the retirement sweep of a host that exited on its own never releases its running child's launch (${shape})`, async () => {
    let host!: RealHost;
    const f = await failedLaunch("codex", shape, async stopped => {
      host = await hostWithDetachedChild(stopped);
      host.root.stdin.end();
      await host.root.exited;
      const report = await runStructuredHostRetirementSweep({ publicationState: () => "ready" });
      expect(report.gone).toHaveLength(1);
      expect(host.row()).toMatchObject({ status: "dead", structuredHost: null, structuredTerminationSurvivors: [] });
      return host.row();
    });
    expect(processIdentityStatus(host.child)).toBe("alive");
    await expectRetained(f, "whole process tree was never confirmed");
    expect(processIdentityStatus(host.child)).toBe("alive");
  });

  test(`a stop that captured the whole tree and saw it exit releases the launch (${shape})`, async () => {
    const f = await failedLaunch("codex", shape, async stopped => {
      const host = await hostWithDetachedChild(stopped);
      await stopWholeTree(host);
      return host.row();
    });
    expect((await f.retry()).error).toBeUndefined();
    for (let i = 0; i < 3; i++) { f.h.advanceWallClock(1_000); await tickPipelines([], f.h.ports); }
    expect(f.replacements).toHaveLength(1);
  });

  test(`a row claimed again after its tree was confirmed needs a new proof (${shape})`, async () => {
    const f = await failedLaunch("codex", shape, async stopped => {
      const host = await hostWithDetachedChild(stopped);
      const setupHost = { ...host.row().structuredHost!, endpoint: "stdio:pending", process: null };
      await stopWholeTree(host);
      const registry = agentRegistry();
      expect(registry.claimStructuredHost(stopped.key, captureProcessIdentity(process.pid), { allowUnhosted: true, setupHost })).not.toBeNull();
      expect(registry.terminateStructuredHost(stopped.key)).toBe(true);
      expect(host.row()).toMatchObject({ status: "dead", claimOwner: null, hostExitProcess: host.process, structuredTerminationSurvivors: [] });
      return host.row();
    });
    await expectRetained(f, "whole process tree was never confirmed");
  });
}

/** A host whose detached child is a script: `next` lets it start its second
 * step in a session of its own, and `leaves` makes the script end right after. */
async function hostWithScript(stopped: AgentRegistryEntry, rootExitMs: number, leaves = false) {
  const go = path.join(fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "late-step-")), "go");
  const script = `
    const fs = require("node:fs"), { spawn } = require("node:child_process");
    const wait = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(go)})) return;
      clearInterval(wait);
      const step = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
      step.unref();
      fs.writeFileSync(${JSON.stringify(`${go}.tmp`)}, String(step.pid));
      fs.renameSync(${JSON.stringify(`${go}.tmp`)}, ${JSON.stringify(`${go}.pid`)});
      ${leaves ? "process.exit(0);" : "setInterval(() => {}, 1000);"}
    }, 5);`;
  const root = Bun.spawn([process.execPath, "-e", `
    const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(script)}], { detached: true, stdio: "ignore" });
    child.unref();
    process.on("SIGTERM", () => setTimeout(() => process.exit(0), ${rootExitMs}));
    console.log(child.pid);
    setInterval(() => {}, 1000);
  `], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const reader = root.stdout.getReader();
  const child = captureProcessIdentity(Number(new TextDecoder().decode((await reader.read()).value).trim()));
  reader.releaseLock();
  let step: ProcessIdentity | null = null;
  cleanups.push(async () => {
    if (root.exitCode === null) root.kill("SIGKILL");
    await root.exited;
    for (const identity of [child, step]) if (identity && processIdentityStatus(identity) === "alive") process.kill(identity.pid, "SIGKILL");
    fs.rmSync(path.dirname(go), { recursive: true, force: true });
  });
  const process_ = captureProcessIdentity(root.pid);
  agentRegistry().upsert({ ...stopped, status: "live", hostExitProcess: undefined, structuredTerminationSurvivors: undefined,
    structuredTreeExit: undefined, structuredHost: { kind: "codex-app-server", endpoint: `stdio:${root.pid}`, process: process_,
      eventCursor: 0, protocolVersion: null, writerClaimEpoch: 0, activeTurnRef: null, pendingAttention: [], activeFlags: [] } });
  const row = () => agentRegistry().hostEntry(stopped.key)!;
  return { root, process: process_, child, row,
    next: async () => {
      fs.writeFileSync(go, "");
      for (let i = 0; i < 1_000 && !fs.existsSync(`${go}.pid`); i++) await Bun.sleep(5);
      return step = captureProcessIdentity(Number(fs.readFileSync(`${go}.pid`, "utf8")));
    },
    stop: (dependencies: NonNullable<Parameters<typeof terminateStructuredHostTree>[1]>) => terminateStructuredHostTree({ kind: "structured",
      pid: root.pid, startIdentity: process_.startIdentity!, bootEpoch: process_.bootEpoch!, engine: "codex", sessionId: stopped.key.sessionId,
      conversationId: null, seat: false, turnBusy: false, owned: false, lastActiveAt: null }, {
      terminateOwnedHost: async () => false,
      persistCapturedTree: identities => agentRegistry().recordStructuredTerminationSurvivors(stopped.key, process_, identities),
      ...dependencies,
    }) };
}

for (const shape of ["role-memory", "unrecorded-delivery"] as const) {
  for (const moment of ["while the captured tree is being written", "while the runtime releases the host"] as const) {
    test(`a process started ${moment} is stopped before the launch is released (${shape})`, async () => {
      let late!: ProcessIdentity;
      const f = await failedLaunch("codex", shape, async stopped => {
        const host = await hostWithScript(stopped, 300);
        let written = 0;
        expect(await host.stop(moment === "while the runtime releases the host" ? {
          terminateOwnedHost: async () => {
            process.kill(host.root.pid, "SIGTERM");
            late = await host.next();
            await host.root.exited;
            return true;
          },
        } : {
          persistCapturedTree: async identities => {
            if (written++ === 0) late = await host.next();
            return agentRegistry().recordStructuredTerminationSurvivors(stopped.key, host.process, identities);
          },
        })).toMatchObject({ ok: true });
        await host.root.exited;
        expect(processIdentityStatus(host.child)).toBe("dead");
        return host.row();
      });
      expect(processIdentityStatus(late)).toBe("dead");
      expect((await f.retry()).error).toBeUndefined();
      for (let i = 0; i < 3; i++) { f.h.advanceWallClock(1_000); await tickPipelines([], f.h.ports); }
      expect(f.replacements).toHaveLength(1);
    });
  }

  test(`a captured process that started another one after its root died never releases the launch (${shape})`, async () => {
    let late!: ProcessIdentity;
    const f = await failedLaunch("codex", shape, async stopped => {
      const host = await hostWithScript(stopped, 0, true);
      // A stop recorded the tree and the process that ran it is gone.
      expect(agentRegistry().recordStructuredTerminationSurvivors(stopped.key, host.process, [host.process, host.child])).toBe(true);
      process.kill(host.root.pid, "SIGKILL");
      await host.root.exited;
      late = await host.next();
      for (let i = 0; i < 1_000 && processIdentityStatus(host.child) !== "dead"; i++) await Bun.sleep(5);
      expect(await host.stop({ retainedSurvivors: host.row().structuredTerminationSurvivors, retainedTreeStopped: true })).toMatchObject({ ok: true });
      return host.row();
    });
    expect(processIdentityStatus(late)).toBe("alive");
    await expectRetained(f, "whole process tree was never confirmed");
  });
}
