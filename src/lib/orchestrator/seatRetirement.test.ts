import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installProcessCleanupHook, retiredSeatDirectory } from "@/lib/agent/processCleanupPolicy";
import { AgentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import { onSeatChannelChange } from "./seatChannelSignal";
import { refreshRetiredSeatRecords } from "./seatRetirement";
import { abandonStillbornOrchestratorSeat, beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "./seats";

/* The shell fence of a replaced orchestrator: the record activation leaves on
   disk and the hook that reads it, run exactly as an engine runs it. */

const now = "2026-12-11T23:11:35.156Z";
const at = Date.parse(now);
const project = "fixture-retirement";
const session = (digit: number) => `${String(digit).repeat(8)}-${String(digit).repeat(4)}-4${String(digit).repeat(3)}-8${String(digit).repeat(3)}-${String(digit).repeat(12)}`;
const environment = { ...process.env };
let root: string;
let registry: AgentRegistry;
let seats: { id: string; session: string; file: string }[];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "seat-retirement-"));
  process.env.LLV_STATE_DIR = path.join(root, "state");
  fs.mkdirSync(process.env.LLV_STATE_DIR);
  registry = new AgentRegistry(path.join(root, "fixture.json"), undefined, undefined, { sqliteMode: "off" });
  setAgentRegistryForTests(registry);
  seats = [1, 2, 3].map(digit => {
    const file = path.join(root, "sessions", `${session(digit)}.jsonl`);
    return { id: registry.ensureConversation("claude", file, null).id, session: session(digit), file };
  });
});

afterEach(() => {
  setAgentRegistryForTests(null);
  for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
  Object.assign(process.env, environment);
  fs.rmSync(root, { force: true, recursive: true });
});

async function designate(index: number, key: string, provisional = false) {
  const request = { conversationId: seats[index]!.id, project, clientRequestId: key, now };
  beginOrchestratorSeatIntent({ ...request, mode: provisional ? "spawn" : "existing", mandate: "fixture" });
  const done = completeOrchestratorSeatIntent({ ...request, path: provisional ? null : seats[index]!.file });
  if (done.kind !== "activated") throw new Error("fixture designation failed");
  await refreshRetiredSeatRecords(registry, done.revoked ? [done.revoked.conversationId] : [], at);
}

async function tool(sessionId: string | undefined, command = "gh pr merge 1", env: Record<string, string> = {}) {
  const child = Bun.spawn(["sh", "-c", installProcessCleanupHook(root)], {
    env: { PATH: process.env.PATH!, HOME: root, ...env },
    stdin: new Blob([JSON.stringify({ session_id: sessionId, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } })]),
    stderr: "pipe",
  });
  return { status: await child.exited, message: (await new Response(child.stderr).text()).trim() };
}
const runs = { status: 0, message: "" };

test("activation refuses the replaced seat's shell and names the current seat through later rotations", async () => {
  await designate(0, "first");
  expect(await tool(seats[0]!.session)).toEqual(runs);
  await designate(1, "second");
  expect(await tool(seats[0]!.session)).toEqual({ status: 2, message: expect.stringContaining(seats[1]!.id) });
  expect(await tool(seats[1]!.session)).toEqual(runs);
  await designate(2, "third");
  expect(await tool(seats[0]!.session)).toEqual({ status: 2, message: expect.stringContaining(seats[2]!.id) });
  expect(await tool(seats[1]!.session)).toEqual({ status: 2, message: expect.stringContaining(seats[2]!.id) });
  // Designated again, the first seat is the current one.
  await designate(0, "fourth");
  expect(await tool(seats[0]!.session)).toEqual(runs);
  expect(await tool(seats[2]!.session)).toMatchObject({ status: 2 });
});

test("a failed provisional activation gives the predecessor its shell back", async () => {
  await designate(0, "first");
  await designate(1, "failed", true);
  expect(await tool(seats[0]!.session)).toMatchObject({ status: 2 });
  abandonStillbornOrchestratorSeat({ project, clientRequestId: "failed", now, error: "fixture" });
  await refreshRetiredSeatRecords(registry, [seats[1]!.id], at);
  expect(await tool(seats[0]!.session)).toEqual(runs);
  expect(await tool(seats[1]!.session)).toEqual({ status: 2, message: expect.stringContaining(seats[0]!.id) });
});

test.each(["down", "slow", "failing"])("a working agent's tool runs without a request while the server is %s", async state => {
  await designate(0, "first");
  await designate(1, "second");
  let requests = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async () => {
    requests++;
    if (state === "slow") await Bun.sleep(30_000);
    return new Response("unavailable", { status: 500 });
  } });
  const env = { LLV_SPAWN_CAPABILITY: "a".repeat(43), LLV_VIEWER_PORT: String(server.port),
    LLV_VIEWER_CONTROL_URL: `http://127.0.0.1:${server.port}` };
  if (state === "down") await server.stop(true);
  try {
    // The current seat, an agent with no seat history and an unnamed session.
    for (const id of [seats[1]!.session, session(9), undefined]) expect(await tool(id, "true", env)).toEqual(runs);
    expect(await tool(seats[0]!.session, "true", env)).toMatchObject({ status: 2 });
    expect(requests).toBe(0);
  } finally { await server.stop(true); }
});

test.each(["{", "{}", JSON.stringify({ message: 1 }), ""])("a damaged record %j lets the tool run", async content => {
  await designate(0, "first");
  await designate(1, "second");
  fs.writeFileSync(path.join(retiredSeatDirectory(), seats[0]!.session), content);
  expect(await tool(seats[0]!.session)).toEqual(runs);
  await refreshRetiredSeatRecords(registry, [seats[0]!.id], at);
  expect(await tool(seats[0]!.session)).toMatchObject({ status: 2 });
});

test("a session name cannot leave the record directory", async () => {
  await designate(0, "first");
  await designate(1, "second");
  fs.writeFileSync(path.join(process.env.LLV_STATE_DIR!, "outside"), JSON.stringify({ message: "outside" }));
  expect(await tool("../outside")).toEqual(runs);
});

test("the process-cleanup refusal still applies to every seat", async () => {
  await designate(0, "first");
  expect(await tool(seats[0]!.session, "pkill fixture")).toMatchObject({ status: 2, message: expect.stringContaining("PID-only") });
});

test("a launch updates the hook of agents already running in that home", () => {
  const command = installProcessCleanupHook(root);
  const file = command.match(/'(.+)'/)![1]!;
  fs.writeFileSync(file, "process.exitCode = 0;\n");
  expect(installProcessCleanupHook(root)).toBe(command);
  expect(fs.readFileSync(file, "utf8")).toContain(retiredSeatDirectory());
});

test("records are rebuilt at start and dropped after their retention", async () => {
  await designate(0, "first");
  await designate(1, "second");
  const record = path.join(retiredSeatDirectory(), seats[0]!.session);
  fs.rmSync(record);
  await refreshRetiredSeatRecords(registry, [seats[0]!.id], at);
  expect(fs.existsSync(record)).toBe(true);
  await refreshRetiredSeatRecords(registry, [], at + 31 * 24 * 60 * 60_000);
  expect(fs.readdirSync(retiredSeatDirectory())).toEqual([]);
});

test("a conversation that cannot be read keeps nobody else's record", async () => {
  const other = { conversationId: seats[2]!.id, project: "another-project", clientRequestId: "other", now };
  beginOrchestratorSeatIntent({ ...other, mode: "existing", mandate: "fixture" });
  completeOrchestratorSeatIntent({ ...other, path: seats[2]!.file });
  await designate(0, "first");
  await designate(1, "second");
  const read = registry.conversationIds.bind(registry);
  const fault = spyOn(registry, "conversationIds").mockImplementation(id => {
    if (id === seats[2]!.id) throw new Error("database is locked");
    return read(id);
  });
  await expect(designate(0, "third")).rejects.toThrow("database is locked");
  expect(await tool(seats[0]!.session)).toEqual(runs);
  expect(await tool(seats[1]!.session)).toEqual({ status: 2, message: expect.stringContaining(seats[0]!.id) });
  fault.mockRestore();
});

/* Last in this file: the channel's listener stays with the process. */
test("the active seat's shell runs again after a transient failure at a restoration and at a re-designation", async () => {
  const change = (index: number, key: string, provisional = false) => {
    const request = { conversationId: seats[index]!.id, project, clientRequestId: key, now };
    beginOrchestratorSeatIntent({ ...request, mode: provisional ? "spawn" : "existing", mandate: "fixture" });
    completeOrchestratorSeatIntent({ ...request, path: provisional ? null : seats[index]!.file });
  };
  const shell = async (index: number, status: number) => {
    for (const deadline = Date.now() + 15_000; Date.now() < deadline; await Bun.sleep(50)) {
      if ((await tool(seats[index]!.session)).status === status) return;
    }
    throw new Error(`the shell of seat ${index} never answered ${status}`);
  };
  const duringOutage = async (seatChange: () => void) => {
    const failed = Promise.withResolvers<void>();
    const log = spyOn(console, "error").mockImplementation(line => { if (String(line).includes("retired seat records failed")) failed.resolve(); });
    const fault = spyOn(registry, "conversationIds").mockImplementation(() => { throw new Error("database is locked"); });
    try { seatChange(); await failed.promise; } finally { fault.mockRestore(); log.mockRestore(); }
  };
  const { startSeatChannel } = await import("./seatChannel");
  startSeatChannel();
  try {
    change(0, "first");
    change(1, "failed", true);
    await shell(0, 2);
    await duringOutage(() => { abandonStillbornOrchestratorSeat({ project, clientRequestId: "failed", now, error: "fixture" }); });
    await shell(0, 0);
    // The seat that lost it had no record yet: only a repeated refresh writes one.
    await shell(1, 2);

    change(2, "third");
    await shell(0, 2);
    await duringOutage(() => change(0, "fourth"));
    await shell(0, 0);
    await shell(2, 2);
  } finally { onSeatChannelChange(() => {}); }
}, 60_000);
