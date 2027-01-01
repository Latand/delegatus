import { Database } from "bun:sqlite";
import { loopProgressProbe } from "@/lib/agent/registryLockHolderFixture";
import { afterAll, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  dropRun,
  changeRun,
  changeRunAsync,
  custodyForConversation,
  externalRelayFile,
  writeRelayFile,
  mergeRelayTargets,
  newTargetSettings,
  publicRelay,
  reserveRun,
  reserveRunAsync,
  claimRelayRequestAsync,
  settleRelayRequestClaimAsync,
  withFileLock,
  withFileLockAsync,
  readRunLedger,
  readRelayStore,
  readRelayStoreAsync,
  updateRelayStore,
} from "./store";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-store-test-"));
process.env.LLV_STATE_DIR = root;
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
test("retained completed and confirmed stop rows do not consume admission capacity", async () => {
  const row = { requestId: "capacity-completed", leaseId: "fixture", relayId: "capacity-fixture", targetId: "fixture",
    childPid: null, childIdentity: null, ownerPid: process.pid, ownerIdentity: null, runDir: "", startedAt: "2026-01-01T00:00:00.000Z" };
  try {
    expect(reserveRun({ ...row, capacityReleased: true })).toBe("added");
    expect(reserveRun({ ...row, requestId: "capacity-stopped", ownerTurn: { clientAttemptId: "fixture", cancel: "interrupt", confirmed: true } })).toBe("added");
    expect(reserveRun({ ...row, requestId: "capacity-next" }, 1)).toBe("added");
    dropRun("capacity-next");
    expect(await reserveRunAsync({ ...row, requestId: "capacity-next" }, 1, Date.now() + 5000)).toBe("added");
    expect(await reserveRunAsync({ ...row, requestId: "capacity-overflow" }, 1, Date.now() + 5000)).toBe("full");
    dropRun("capacity-next");
    const child = Bun.spawn([process.execPath, "-e", `
      import { reserveRunAsync } from "./src/lib/externalRelay/store";
      console.log(await reserveRunAsync(${JSON.stringify({ ...row, requestId: "capacity-next" })}, 1, Date.now() + 5000));
    `], { cwd: process.cwd(), env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ output: output.trim(), error, code }).toEqual({ output: "added", error: "", code: 0 });
  } finally { for (const id of ["capacity-completed", "capacity-stopped", "capacity-next", "capacity-overflow"]) dropRun(id); }
});
test("ledger records a request once and removes it", () => {
  const row = {
    requestId: "r1",
    leaseId: "lease1",
    relayId: "relay1",
    targetId: "target1",
    childPid: null,
    childIdentity: null,
    ownerPid: process.pid,
    ownerIdentity: "identity",
    runDir: root,
    startedAt: new Date().toISOString(),
  };
  expect(reserveRun(row)).toBe("added");
  expect(reserveRun(row)).toBe("duplicate");
  expect(readRunLedger().runs).toHaveLength(1);
  dropRun(row.requestId);
  expect(readRunLedger().runs).toHaveLength(0);
  expect(
    fs.statSync(path.join(root, "external-relay", "runs.json")).mode & 0o777,
  ).toBe(0o600);
});
test("status-only writes keep the existing custody index and touch no projected row", async () => {
  const file = externalRelayFile("runs");
  const row = { leaseId: "fixture", relayId: "fixture", targetId: "fixture", ownerPid: process.pid, ownerIdentity: null,
    childPid: null, childIdentity: null, runDir: root, startedAt: "2026-09-20T00:00:00.000Z" };
  const history = Array.from({ length: 2048 }, (_, index) => ({ ...row, requestId: "request-" + index,
    conversationId: "conversation_relay_" + index, ownerTurn: { clientAttemptId: "attempt-" + index } }));
  writeRelayFile(file, { v: 1, runs: history });
  const indexFile = file + ".custody.sqlite";
  const inode = fs.statSync(indexFile, { bigint: true }).ino;
  try {
    using index = new Database(indexFile);
    index.exec(`CREATE TABLE writes(request TEXT); CREATE TRIGGER record_custody_update AFTER UPDATE ON custody
      BEGIN INSERT INTO writes VALUES(NEW.request); END`);
    changeRun("request-1000", run => ({ ...run, completionAccepted: true }));
    await changeRunAsync("request-1001", run => ({ ...run, completionAccepted: true }), Date.now() + 5000);
    expect(fs.statSync(indexFile, { bigint: true }).ino).toBe(inode);
    expect(index.query("SELECT request FROM writes").all()).toEqual([]);
    expect(custodyForConversation("conversation_relay_0")).toHaveLength(1);
    expect(readRunLedger().runs[1001]?.completionAccepted).toBe(true);
    await changeRunAsync("request-1001", run => ({ ...run, conversationId: "conversation_relay_moved" }), Date.now() + 5000);
    expect(index.query("SELECT request FROM writes").all()).toEqual([{ request: "request-1001" }]);
    expect(custodyForConversation("conversation_relay_1001")).toEqual([]);
    expect(custodyForConversation("conversation_relay_moved")).toHaveLength(1);
  } finally { writeRelayFile(file, { v: 1, runs: [] }); }
});

test("store mints one install ID and writes a private file", () => {
  const first = readRelayStore();
  updateRelayStore((store) => store);
  expect(readRelayStore().installId).toBe(first.installId);
  expect(fs.statSync(path.join(root, "external-relay")).mode & 0o777).toBe(
    0o700,
  );
});
test("the async authority snapshot reads relay settings without rewriting them", async () => {
  const file = path.join(root, "external-relay", "relays.json");
  const before = fs.readFileSync(file, "utf8");
  expect(await readRelayStoreAsync()).toEqual(JSON.parse(before));
  expect(fs.readFileSync(file, "utf8")).toBe(before);
});
test("two Viewer processes cannot reserve the same target slot", async () => {
  const childFile = path.join(root, "reserve-child.ts");
  const modulePath = path.join(process.cwd(), "src/lib/externalRelay/store.ts");
  fs.writeFileSync(
    childFile,
    `import { reserveRun } from ${JSON.stringify(modulePath)};\nconst id = process.env.RELAY_TEST_ID!;\nconsole.log(reserveRun({ requestId: id, leaseId: id, relayId: "shared", targetId: "target", childPid: null, childIdentity: null, ownerPid: process.pid, ownerIdentity: "child", runDir: "", startedAt: new Date().toISOString() }, 1));\n`,
  );
  const children = ["first", "second"].map((id) =>
    Bun.spawn([process.execPath, childFile], {
      env: { ...process.env, LLV_STATE_DIR: root, RELAY_TEST_ID: id },
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  const outputs = await Promise.all(
    children.map(async (child) => ({
      code: await child.exited,
      text: await new Response(child.stdout).text(),
      error: await new Response(child.stderr).text(),
    })),
  );
  expect(outputs.map((item) => item.code)).toEqual([0, 0]);
  expect(outputs.map((item) => item.text.trim()).sort()).toEqual([
    "added",
    "full",
  ]);
  expect(
    readRunLedger().runs.filter((run) => run.relayId === "shared"),
  ).toHaveLength(1);
  for (const run of readRunLedger().runs.filter(
    (item) => item.relayId === "shared",
  ))
    dropRun(run.requestId);
});

test("separate processes share a request claim that survives execution-row cleanup", async () => {
  const childFile = path.join(root, "claim-child.ts");
  const modulePath = path.join(process.cwd(), "src/lib/externalRelay/store.ts");
  const procPath = path.join(process.cwd(), "src/lib/proc/index.ts");
  fs.writeFileSync(childFile, `import { claimRelayRequestAsync } from ${JSON.stringify(modulePath)};
import { procBackend } from ${JSON.stringify(procPath)};
const result = await claimRelayRequestAsync("cross-process-request", process.env.RELAY_LEASE!, Date.now() + 5000);
console.log(JSON.stringify({ result, pid: process.pid, identity: procBackend.processIdentity(process.pid) }));
await Bun.sleep(1000);
`);
  const launch = (lease: string) => Bun.spawn([process.execPath, childFile], {
    env: { ...process.env, LLV_STATE_DIR: root, RELAY_LEASE: lease }, stdout: "pipe", stderr: "pipe",
  });
  const first = launch("same-lease"), second = launch("same-lease");
  const read = async (child: ReturnType<typeof launch>) => {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, stderr).toBe(0);
    return JSON.parse(stdout.trim()) as { result: { kind: string; completion?: unknown }; pid: number; identity: string };
  };
  const initial = await Promise.all([read(first), read(second)]);
  expect(initial.map(item => item.result.kind).sort()).toEqual(["claimed", "duplicate"]);
  const owner = initial.find(item => item.result.kind === "claimed")!;
  const completion = { lease_id: "same-lease", outcome: "declined" as const, reason: "busy", detail: null, retry_after_s: null };
  await settleRelayRequestClaimAsync("cross-process-request", "same-lease", owner.pid, owner.identity, "terminal", completion, Date.now() + 5000);
  const requestRow = { requestId: "cross-process-request", leaseId: "same-lease", relayId: "shared", targetId: "target",
    childPid: null, childIdentity: null, ownerPid: process.pid, ownerIdentity: "test", runDir: root, startedAt: new Date().toISOString() };
  expect(reserveRun(requestRow)).toBe("added");
  dropRun(requestRow.requestId);
  const retry = await read(launch("same-lease"));
  expect(retry.result).toEqual({ kind: "terminal", completion });
});
test("concurrent relay settings updates retain both changes", async () => {
  const childFile = path.join(root, "update-child.ts");
  const modulePath = path.join(process.cwd(), "src/lib/externalRelay/store.ts");
  fs.writeFileSync(childFile, `import { updateRelayStore } from ${JSON.stringify(modulePath)};
updateRelayStore((store) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  return { ...store, pending: [...store.pending, {
    id: process.env.RELAY_TEST_ID!, origin: "https://example.test",
    api_base: "https://example.test/v1", name: "Test", description: "",
    limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 },
    pairing_id: "pair", poll_secret: "x".repeat(43), code: "1234-5678",
    verify_url: null, expires_at: new Date(Date.now() + 600_000).toISOString(), poll_interval_s: 2,
  }] };
});
`);
  const children = ["update_a", "update_b"].map((id) =>
    Bun.spawn([process.execPath, childFile], {
      env: { ...process.env, LLV_STATE_DIR: root, RELAY_TEST_ID: id },
      stdout: "pipe", stderr: "pipe",
    }),
  );
  const outputs = await Promise.all(children.map(async (child) => ({
    code: await child.exited,
    error: await new Response(child.stderr).text(),
  })));
  expect(outputs.map((item) => item.code)).toEqual([0, 0]);
  expect(readRelayStore().pending.map((item) => item.id).sort()).toEqual([
    "update_a", "update_b",
  ]);
});
test("a pending pairing past its expiry leaves relays.json with its poll secret on the next read", () => {
  const file = path.join(root, "external-relay", "relays.json");
  const entry = (id: string, expiresAt: number) => ({
    id, origin: `https://${id}.example`, api_base: `https://${id}.example/v1`,
    name: "Test", description: "",
    limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 },
    pairing_id: id, poll_secret: `${id}-poll`, code: "1234-5678",
    verify_url: null, expires_at: new Date(expiresAt).toISOString(), poll_interval_s: 2,
  });
  // Written straight to the file, as a pairing left behind by an earlier
  // process would be; no check ever reaches the service for it.
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...stored, pending: [
    entry("lapsed", Date.now() - 1_000), entry("live", Date.now() + 600_000),
  ] }));
  expect(readRelayStore().pending.map((item) => item.id)).toEqual(["live"]);
  const text = fs.readFileSync(file, "utf8");
  expect(text).not.toContain("lapsed-poll");
  expect(text).toContain("live-poll");
});
test("a target refresh keeps settings of listed targets, adds new ones unconfigured and drops the rest", () => {
  const stored = [
    {
      id: "kept", name: "Old name", answered_by: "install" as const,
      fallback: "service" as const, enabled: false, engine: "codex" as const,
      model: "gpt-6-sol", effort: "low", project: "repo-x", concurrency: 3,
      hardCapMinutes: 12,
    },
    {
      id: "gone", name: "Gone", answered_by: "install" as const,
      fallback: "service" as const, enabled: true, engine: "claude" as const,
      model: "claude-sonnet-5", effort: null, project: null, concurrency: 1,
      hardCapMinutes: 30,
    },
  ];
  const merged = mergeRelayTargets(stored, [
    { target_id: "added", name: "Added", answered_by: "install", fallback: "none" },
    { target_id: "kept", name: "New name", answered_by: "service", fallback: "none" },
  ]);
  expect(merged).toEqual([
    {
      id: "added", name: "Added", answered_by: "install", fallback: "none",
      enabled: true, engine: "codex-cloud", model: "gpt-6.1-sol", effort: null, project: null,
      concurrency: 1, hardCapMinutes: 30,
    },
    {
      ...stored[0]!, name: "New name", answered_by: "service", fallback: "none",
    },
  ]);
  expect(mergeRelayTargets(stored, [])).toEqual([]);
});

test("store contention yields to short timers while waiting for the same live lock", async () => {
  const lock = path.join(root, "external-relay/runs.json.lock");
  const ready = path.join(root, "contention-ready");
  const go = path.join(root, "contention-go");
  const childFile = path.join(root, "contention-child.ts");
  fs.writeFileSync(childFile, `import fs from "node:fs";
import { procBackend } from ${JSON.stringify(path.join(process.cwd(), "src/lib/proc/index.ts"))};
fs.mkdirSync(${JSON.stringify(path.dirname(lock))}, { recursive: true });
fs.writeFileSync(${JSON.stringify(lock)}, JSON.stringify({ pid: process.pid, identity: procBackend.processIdentity(process.pid) }), { flag: "wx" });
fs.writeFileSync(${JSON.stringify(ready)}, "ready");
while (!fs.existsSync(${JSON.stringify(go)})) await Bun.sleep(1);
fs.rmSync(${JSON.stringify(lock)});
`);
  const child = Bun.spawn([process.execPath, childFile], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const probe = loopProgressProbe();
  try {
    for (let i = 0; i < 200 && !fs.existsSync(ready); i++) await Bun.sleep(5);
    expect(fs.existsSync(ready)).toBe(true);
    const row = { requestId: "contended", leaseId: "lease", relayId: "contention", targetId: "target", childPid: null,
      childIdentity: null, ownerPid: process.pid, ownerIdentity: "fixture", runDir: root, startedAt: new Date().toISOString() };
    probe.arm(() => { fs.writeFileSync(go, "release"); });
    expect(await probe.run(() => reserveRunAsync(row, 1, Date.now() + 5000))).toBe("added");
    expect(await child.exited).toBe(0);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; dropRun("contended"); }
}, 10000);

test("a contended store lock that frees at the cutoff cannot commit expired waiting work", async () => {
  let now = 1000, writes = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const file = path.join(root, "deadline-lock.json");
  let pending!: Promise<string>;
  try {
    withFileLock(file, () => {
      pending = withFileLockAsync(file, () => { writes++; return "committed"; }, 1010);
      now = 1010;
    });
    await expect(pending).rejects.toThrow("relay store is busy");
    expect(writes).toBe(0);
  } finally { await pending.catch(() => {}); clock.mockRestore(); }
});

test("an asynchronous file-lock action retains ownership until its work finishes", async () => {
  const file = path.join(root, "async-action-lock.json");
  let entered!: () => void, release!: () => void;
  const inside = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const pending = withFileLockAsync(file, async () => { entered(); await held; return "committed"; }, Date.now() + 5000);
  try {
    await inside;
    expect(fs.existsSync(`${file}.lock`)).toBe(true);
    release();
    await expect(pending).resolves.toBe("committed");
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
  } finally { release(); await pending.catch(() => {}); }
});

test("an old claim whose owner process is gone leaves the ledger with the next claim", async () => {
  const file = path.join(root, "external-relay/requests.json");
  const prior = fs.existsSync(file) ? fs.readFileSync(file) : null;
  const dead = { leaseId: "lease", ownerPid: 999999999, ownerIdentity: "dead" };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ v: 1, claims: [
      { ...dead, requestId: "abandoned-old", claimedAt: Date.now() - 3 * 24 * 60 * 60_000 },
      { ...dead, requestId: "abandoned-recent", claimedAt: Date.now() - 60_000 },
    ] }));
    expect(await claimRelayRequestAsync("claim-after-abandoned", "lease", Date.now() + 5000)).toEqual({ kind: "claimed" });
    const kept = (JSON.parse(fs.readFileSync(file, "utf8")) as { claims: { requestId: string }[] }).claims.map(claim => claim.requestId);
    expect(kept.sort()).toEqual(["abandoned-recent", "claim-after-abandoned"]);
  } finally { if (prior) fs.writeFileSync(file, prior); else fs.rmSync(file, { force: true }); }
});

test("pairing and refresh retain ownership through the persisted and public store, clearing stale elsewhere flags", () => {
  const remote = { target_id: "elsewhere", name: "Elsewhere clone", answered_by: "service" as const, fallback: "service" as const, answered_elsewhere: true };
  const settings = newTargetSettings(remote);
  expect(settings.answered_elsewhere).toBe(true);
  updateRelayStore(store => ({ ...store, relays: [{ id: "ownership", origin: "https://relay.example", api_base: "https://relay.example/v1", name: "Relay", description: "",
    credential: "fixture", owner: { namespace: "test", id: "owner", display_name: "Owner", handle: null },
    pairedAt: "2026-11-17T12:00:00Z", paused: true, limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 }, targets: [settings] }] }));
  const stored = readRelayStore().relays[0]!;
  expect(publicRelay(stored).targets[0]!.answered_elsewhere).toBe(true);
  const merged = mergeRelayTargets(stored.targets, [{ ...remote, target_id: "added" }, remote]);
  expect(merged.map(t => t.answered_elsewhere)).toEqual([true, true]);
  for (const flag of [false, undefined]) {
    const refreshed = mergeRelayTargets(merged, [{ ...remote, answered_by: "install", answered_elsewhere: flag }]);
    expect(refreshed[0]!.answered_elsewhere).toBe(flag);
    updateRelayStore(store => ({ ...store, relays: [{ ...stored, targets: refreshed }] }));
    expect(readRelayStore().relays[0]!.targets[0]!.answered_elsewhere).toBe(flag);
  }
});

test("a Legatus reservation survives process exit and a new lease without authorizing another dispatch", async () => {
  const { bindOwnerHandoff, readLegatusHandoff } = await import("./store");
  const { bridgeDirectiveId } = await import("@/lib/bridge/directive");
  const key = bridgeDirectiveId("telegram_legatus_fixture", 0);
  const binding = { requestId: "restart-legatus", relayId: "relay", targetId: "target", grantId: "grant",
    grantProject: null, ownerId: "owner", pairedAt: "2026-10-01T00:00:00Z", seatProject: "legatus:fixture",
    conversationId: "conversation_first", seatEpoch: 1, deadlineAt: Date.now() + 60_000 };
  const writer = Bun.spawn([process.execPath, "-e", `
    import { claimRelayRequestAsync, bindOwnerHandoff } from "./src/lib/externalRelay/store";
    const binding = ${JSON.stringify(binding)};
    const claim = await claimRelayRequestAsync(binding.requestId, "first", binding.deadlineAt);
    if (claim.kind !== "claimed" || !await bindOwnerHandoff(${JSON.stringify(key)}, "first", binding)) process.exit(1);
  `], { env: { ...process.env, LLV_STATE_DIR: root }, stdout: "pipe", stderr: "pipe" });
  expect(await writer.exited, await new Response(writer.stderr).text()).toBe(0);
  expect(readLegatusHandoff(key)).toEqual(binding);
  expect(await claimRelayRequestAsync(binding.requestId, "next", binding.deadlineAt)).toMatchObject({ kind: "claimed", legatusOperationId: key });
  expect(await bindOwnerHandoff(key, "next", binding)).toBe(false);
  expect(await bindOwnerHandoff(bridgeDirectiveId("telegram_legatus_changed", 0), "next", {
    ...binding, conversationId: "conversation_second", seatEpoch: 2,
  })).toBe(false);
  expect(readLegatusHandoff(key)).toEqual(binding);
});

test("project and Legatus reservations race across leases and retain only the winning operation", async () => {
  const { bindOwnerHandoff, startLegatusHandoff, readLegatusHandoff } = await import("./store");
  const shared = { requestId: "race-destinations", relayId: "relay", targetId: "target", grantId: "grant",
    grantProject: null, ownerId: "owner", pairedAt: "2026-10-01T00:00:00Z", deadlineAt: Date.now() + 60_000 };
  const legatus = { ...shared, seatProject: "legatus:fixture", conversationId: "conversation_first", seatEpoch: 1,
    dispatch: { state: "reserved" as const, text: "original", instructionHash: "fixture" } };
  const project = { ...shared, project: "project-b", recipient: "conversation_second", downstreamKey: "original-send", sender: "conversation_owner", text: "request" };
  for (const lease of ["one", "two"]) await claimRelayRequestAsync(shared.requestId, lease, shared.deadlineAt);
  const won = await Promise.all([bindOwnerHandoff("first", "one", legatus), bindOwnerHandoff("second", "two", project)]);
  expect(won.filter(Boolean)).toHaveLength(1);
  const claim = await claimRelayRequestAsync(shared.requestId, "three", shared.deadlineAt);
  expect(claim).toEqual(won[0] ? { kind: "claimed", legatusOperationId: "first" }
    : { kind: "claimed", projectHandoff: { key: "second", ...project } });
  expect(await startLegatusHandoff("first", "three", { ...legatus, seatEpoch: 2 }, () => true)).toBe(false);
  expect(await startLegatusHandoff("first", "three", legatus, () => false)).toBe(false);
  expect(await startLegatusHandoff("first", "three", legatus, () => true)).toBe(won[0]);
  expect(await startLegatusHandoff("first", "one", legatus, () => true)).toBe(false);
  expect(readLegatusHandoff("first")?.dispatch?.state).toBe(won[0] ? "started" : undefined);
});
