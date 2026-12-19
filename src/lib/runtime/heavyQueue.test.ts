import { expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { captureProcessIdentity, processIdentityStatus, type ProcessIdentity } from "@/lib/processIdentity";
import { stopFixtureProcess } from "@/lib/testing/fixtureProcess";
import { blockedFlockRequests, heavyQueueLocks, heavyQueuePort, readHeavyQueueWaiters, stopHeavyQueueWaiters } from "./heavyQueue";

const linux = process.platform === "linux" ? test : test.skip;
const CAPABILITY_A = "A".repeat(43);
const CAPABILITY_B = "B".repeat(43);
const digest = (capability: string) => createHash("sha256").update(capability).digest("hex");

test("blocked requests on the exact queue file are read in queue order behind the holder", () => {
  // The shape this kernel prints: each waiter chained one level behind the last.
  const table = [
    "100: FLOCK  ADVISORY  WRITE 1934987 09:02:51294559 0 EOF",
    "100: -> FLOCK  ADVISORY  WRITE 1934992 09:02:51294559 0 EOF",
    "100:  -> FLOCK  ADVISORY  WRITE 1935008 09:02:51294559 0 EOF",
    "100:   -> FLOCK  ADVISORY  WRITE 1935044 09:02:51294559 0 EOF",
    "101: FLOCK  ADVISORY  WRITE 5000 09:03:51294559 0 EOF",
    "101: -> FLOCK  ADVISORY  WRITE 5001 09:03:51294559 0 EOF",
    "102: -> FLOCK  ADVISORY  WRITE 5002 09:02:51294560 0 EOF",
    "103: POSIX  ADVISORY  WRITE 5003 09:02:51294559 0 EOF",
    "104: -> POSIX  ADVISORY  WRITE 5004 09:02:51294559 0 EOF",
  ].join("\n");
  expect(blockedFlockRequests(table, { major: 9, minor: 2 }, BigInt(51294559))).toEqual([
    { pid: 1934992, ahead: 1 }, { pid: 1935008, ahead: 2 }, { pid: 1935044, ahead: 3 },
  ]);
  // A waiter whose pid this namespace cannot name still holds its place.
  expect(blockedFlockRequests([table.split("\n")[0], "100: -> FLOCK  ADVISORY  WRITE -1 09:02:51294559 0 EOF",
    "100:  -> FLOCK  ADVISORY  WRITE 42 09:02:51294559 0 EOF"].join("\n"), { major: 9, minor: 2 }, BigInt(51294559)))
    .toEqual([{ pid: 42, ahead: 2 }]);
  expect(blockedFlockRequests(table, { major: 9, minor: 2 }, BigInt(1))).toEqual([]);
});

test("the queue files come from the setting, and an empty setting reads none", () => {
  expect(heavyQueueLocks({})).toEqual(["/tmp/delegatus-queue.lock"]);
  expect(heavyQueueLocks({ DELEGATUS_HEAVY_QUEUE_LOCKS: "" })).toEqual([]);
  expect(heavyQueueLocks({ DELEGATUS_HEAVY_QUEUE_LOCKS: "/q/one:relative:/q/two" })).toEqual(["/q/one", "/q/two"]);
  expect(heavyQueueLocks({ LLV_HEAVY_QUEUE_LOCKS: "/q/llv" })).toEqual(["/q/llv"]);
});

async function until(check: () => boolean | Promise<boolean>, what: string) {
  const deadline = performance.now() + 10_000;
  while (!await check()) {
    if (performance.now() > deadline) throw new Error(`fixture never reached: ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

linux("pause finds reparented queued runs by their launch and stops only that stage's, by recorded identity", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "heavy-queue-"));
  const lock = path.join(root, "queue.lock");
  const wrapper = path.join(root, "queue-wrapper.sh");
  fs.writeFileSync(lock, "");
  // The queue step of a machine wrapper such as delegatus-heavy: hold the
  // queue file open, wait for the lock, and fail if that wait ends otherwise.
  fs.writeFileSync(wrapper, '#!/bin/bash\nexec 8>>"$1"\nflock -w 60 8 || { echo refused; exit 1; }\necho admitted\n', { mode: 0o700 });
  const children: ChildProcess[] = [];
  const started: ProcessIdentity[] = [];
  const blocked = () => {
    const stat = fs.statSync(lock, { bigint: true });
    const dev = stat.dev;
    const major = Number(((dev >> BigInt(8)) & BigInt(0xfff)) | ((dev >> BigInt(32)) & BigInt(0xfffff000)));
    const minor = Number((dev & BigInt(0xff)) | ((dev >> BigInt(12)) & BigInt(0xffffff00)));
    return blockedFlockRequests(fs.readFileSync("/proc/locks", "utf8"), { major, minor }, stat.ino);
  };
  /* Started from a shell that exits at once, so the waiter no longer has the
     process that launched it as an ancestor, as after an agent's pause. */
  const enqueue = async (name: string, capability: string | null) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (capability) env.LLV_SPAWN_CAPABILITY = capability; else delete env.LLV_SPAWN_CAPABILITY;
    const before = blocked().length;
    const output = path.join(root, `${name}.out`);
    const launched = spawnSync("sh", ["-c", '"$0" "$1" >"$2" 2>&1 </dev/null & echo $!', wrapper, lock, output], { env, encoding: "utf8" });
    expect(launched.status).toBe(0);
    const identity = captureProcessIdentity(Number(launched.stdout.trim()));
    started.push(identity);
    await until(() => blocked().length === before + 1, `${name} queued`);
    started.push(captureProcessIdentity(blocked().at(-1)!.pid));
    return { identity, output };
  };
  const holder = spawn("flock", [lock, "sh", "-c", "echo held; read line"], { stdio: ["pipe", "pipe", "ignore"] });
  children.push(holder);
  try {
    expect(String((await once(holder.stdout!, "data"))[0]).trim()).toBe("held");
    const paused = await enqueue("paused-stage", CAPABILITY_A);
    const other = await enqueue("other-stage", CAPABILITY_B);
    const unattributed = await enqueue("operator-shell", null);
    // The same launch, running but not queued, is no queued run.
    const running = spawn("sleep", ["60"], { env: { ...process.env, LLV_SPAWN_CAPABILITY: CAPABILITY_A }, stdio: "ignore" });
    children.push(running);

    const waiters = await readHeavyQueueWaiters([lock]);
    expect(waiters.map(({ digest, ahead }) => ({ digest, ahead }))).toEqual([
      { digest: digest(CAPABILITY_A), ahead: 1 }, { digest: digest(CAPABILITY_B), ahead: 2 },
    ]);
    const conversations = new Map([[digest(CAPABILITY_A), "conversation_paused"], [digest(CAPABILITY_B), "conversation_other"]]);
    const port = heavyQueuePort(value => conversations.get(value) ?? null, () => [lock]);
    expect([...await port.observe()]).toEqual([["conversation_paused", 1], ["conversation_other", 2]]);

    expect(await port.stop("conversation_paused")).toEqual({ stopped: 1, refused: 0 });
    // Its wrapper fails the queue wait and leaves; its place is gone.
    await until(() => processIdentityStatus(paused.identity) === "dead", "paused wrapper exits");
    // bash may first report its signalled child; the wrapper never reaches admission.
    expect(fs.readFileSync(paused.output, "utf8")).toEndWith("refused\n");
    expect(fs.readFileSync(paused.output, "utf8")).not.toContain("admitted");
    expect(blocked().map(request => request.ahead)).toEqual([1, 2]);
    expect([...await port.observe()]).toEqual([["conversation_other", 1]]);
    // Nothing else carrying that launch, and nothing of another, was touched.
    expect(running.exitCode).toBeNull();
    expect(processIdentityStatus(other.identity)).toBe("alive");
    expect(processIdentityStatus(unattributed.identity)).toBe("alive");
    expect(await port.stop("conversation_paused")).toEqual({ stopped: 0, refused: 0 });
    expect(await stopHeavyQueueWaiters(() => false, [lock])).toEqual({ stopped: 0, refused: 0 });

    // The queue still turns over for the runs that stayed.
    holder.stdin!.end("release\n");
    await until(() => processIdentityStatus(other.identity) === "dead" && processIdentityStatus(unattributed.identity) === "dead", "queue drains");
    expect(fs.readFileSync(other.output, "utf8")).toBe("admitted\n");
    expect(fs.readFileSync(unattributed.output, "utf8")).toBe("admitted\n");
  } finally {
    await Promise.all(children.map(child => stopFixtureProcess(child)));
    // Without a holder every remaining waiter is admitted and exits by itself.
    await until(() => started.every(identity => processIdentityStatus(identity) === "dead"), "fixture processes exit").catch(() => {
      for (const identity of started) if (processIdentityStatus(identity) === "alive") process.kill(identity.pid, "SIGKILL");
    });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
