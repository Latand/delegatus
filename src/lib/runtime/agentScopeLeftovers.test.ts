import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENT_SCOPE_TASK_ALARM, agentScopeTaskCount, agentSliceDirectories, classifyAgentScopes, describeProcesses, scanAgentScopes } from "./agentScopeLeftovers";

const MEMBERSHIPS = "0::/user.slice/user-1000.slice/user@1000.service/delegatus.slice/delegatus.service\n";
const AGENTS = "user.slice/user-1000.slice/user@1000.service/delegatus.slice/delegatus-agents.slice";
const WORK = `${AGENTS}/delegatus-agents-work.slice`;
const unit = (engine: string, id: string) => `delegatus-agent-${engine}-${id.repeat(12).slice(0, 12)}.scope`;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function cgroupTree(scopes: Record<string, string | null>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-scope-census-"));
  roots.push(root);
  for (const [relative, tasks] of Object.entries(scopes)) {
    fs.mkdirSync(path.join(root, relative), { recursive: true });
    if (tasks !== null) fs.writeFileSync(path.join(root, relative, "pids.current"), `${tasks}\n`);
  }
  return root;
}

test("the agent slices come from this process's own user-service cgroup", () => {
  expect(agentSliceDirectories(MEMBERSHIPS)).toEqual([AGENTS, WORK]);
  // Outside a user manager (a container, a system service) there is nothing to read.
  expect(agentSliceDirectories("0::/system.slice/docker-1.scope\n")).toEqual([]);
  expect(agentSliceDirectories("")).toEqual([]);
});

test("the census reads pids.current of structured-agent scopes in both slices and nothing else", () => {
  const root = cgroupTree({
    [`${AGENTS}/${unit("claude", "a")}`]: "2515",
    [`${WORK}/${unit("codex", "b")}`]: "40",
    [`${AGENTS}/${unit("copilot", "c")}`]: "0",
    // Headless runs, setup scopes, pane scopes and gates are not structured hosts.
    [`${WORK}/delegatus-agent-headless-dddddddddddd.scope`]: "9",
    [`${WORK}/delegatus-agent-setup-eeeeeeeeeeee.scope`]: "9",
    [`${AGENTS}/delegatus-agent-claude-pane-ffffffffffff.scope`]: "9",
    [`${WORK}/delegatus-gate-1.service`]: "9",
    // An unreadable counter is skipped, never guessed.
    [`${AGENTS}/${unit("antigravity", "f")}`]: null,
  });
  const found = scanAgentScopes({ cgroupRoot: root, memberships: MEMBERSHIPS })
    .sort((left, right) => left.unit < right.unit ? -1 : 1);
  expect(found).toEqual([
    { unit: unit("claude", "a"), tasks: 2515 },
    { unit: unit("codex", "b"), tasks: 40 },
    { unit: unit("copilot", "c"), tasks: 0 },
  ]);
  expect(agentScopeTaskCount(unit("codex", "b"), { cgroupRoot: root, memberships: MEMBERSHIPS })).toBe(40);
  expect(agentScopeTaskCount(unit("codex", "9"), { cgroupRoot: root, memberships: MEMBERSHIPS })).toBeNull();
  expect(agentScopeTaskCount("../../etc.scope", { cgroupRoot: root, memberships: MEMBERSHIPS })).toBeNull();
  expect(scanAgentScopes({ cgroupRoot: path.join(root, "missing"), memberships: MEMBERSHIPS })).toEqual([]);
});

test("classification names an exited agent, a twice-unrecorded scope and a runaway task count", () => {
  const dead = { pid: 101, startIdentity: "101:1", bootEpoch: "boot" };
  const live = { pid: 102, startIdentity: "102:1", bootEpoch: "boot" };
  const recorded = [
    { key: "claude:ended", unit: unit("claude", "1"), root: dead },
    { key: "claude:empty", unit: unit("claude", "2"), root: dead },
    { key: "codex:live", unit: unit("codex", "3"), root: live },
    { key: "codex:busy", unit: unit("codex", "4"), root: live },
    { key: "claude:rootless", unit: unit("claude", "5"), root: null },
  ];
  const rootExited = (root: { pid: number }) => root.pid === dead.pid;
  const census = [
    { unit: unit("claude", "1"), tasks: 2515 },
    { unit: unit("claude", "2"), tasks: 0 },
    { unit: unit("codex", "3"), tasks: 40 },
    { unit: unit("codex", "4"), tasks: AGENT_SCOPE_TASK_ALARM },
    { unit: unit("claude", "5"), tasks: 3 },
    { unit: unit("claude", "6"), tasks: 12 },
    { unit: unit("claude", "7"), tasks: 0 },
    { unit: unit("claude", "8"), tasks: AGENT_SCOPE_TASK_ALARM + 1 },
  ];
  // First sighting: a scope with no row may be a launch whose row is not written yet.
  const first = classifyAgentScopes(census, recorded, { rootExited, unrecordedBefore: new Set() });
  expect(first.leftovers).toEqual([
    { unit: unit("claude", "1"), tasks: 2515, reason: "agent-ended", key: "claude:ended" },
    { unit: unit("codex", "4"), tasks: AGENT_SCOPE_TASK_ALARM, reason: "task-count", key: "codex:busy" },
    { unit: unit("claude", "8"), tasks: AGENT_SCOPE_TASK_ALARM + 1, reason: "task-count", key: null },
  ]);
  expect([...first.unrecorded].sort()).toEqual([unit("claude", "6"), unit("claude", "8")]);
  // Second sighting of the same unrecorded scopes: nobody owns them.
  const second = classifyAgentScopes(census, recorded, { rootExited, unrecordedBefore: first.unrecorded });
  expect(second.leftovers.filter(row => row.key === null)).toEqual([
    { unit: unit("claude", "6"), tasks: 12, reason: "unrecorded", key: null },
    { unit: unit("claude", "8"), tasks: AGENT_SCOPE_TASK_ALARM + 1, reason: "unrecorded", key: null },
  ]);
  // A scope that emptied between sweeps is forgotten.
  const emptied = classifyAgentScopes([{ unit: unit("claude", "6"), tasks: 0 }], [], { rootExited, unrecordedBefore: first.unrecorded });
  expect(emptied).toEqual({ leftovers: [], unrecorded: new Set() });
  // The alarm is a parameter.
  expect(classifyAgentScopes([{ unit: unit("codex", "3"), tasks: 40 }], recorded, { rootExited, unrecordedBefore: new Set(), taskAlarm: 40 }).leftovers)
    .toEqual([{ unit: unit("codex", "3"), tasks: 40, reason: "task-count", key: "codex:live" }]);
});

test("a process is named by its executable and the script it runs, never by another argument", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-scope-names-"));
  roots.push(directory);
  const script = path.join(directory, "chain.sh");
  fs.writeFileSync(script, "read _\n");
  for (const [argv, name] of [
    [["bash", script, "--token", "argument-value"], "bash chain.sh"],
    [["bash", "-c", "read _ # argument-value"], "bash"],
  ] as const) {
    const child = Bun.spawn([...argv], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    try { expect(describeProcesses([child.pid])).toMatch(new RegExp(`^1 process: pid ${child.pid} \\([^)]+\\) ${name}$`)); }
    finally { child.kill("SIGKILL"); await child.exited; }
  }
});
