import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import type { SpawnCommandDependencies } from "@/lib/agent/spawnCommand";
import type { McpReceiptStore, McpToolArgs, McpToolResult } from "./server";

/*
 * One Legatus seat over real stores, receipts and Viewer routes, for the tests
 * of its standing authority. Only what sits past the routes, the provider and
 * a running agent, is replaced. Import this before anything that reads state.
 */

const saved = { ...process.env };
/** A child process that stands for the attempt before a crash is handed the same state. */
const inherited = process.env.LEGATUS_FIXTURE_SANDBOX;
export const sandbox = inherited ?? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "legatus-authority-")));
for (const key of Object.keys(process.env)) if (key.startsWith("LLV_") && key !== "LLV_TEST_STARTUP_HOME") delete process.env[key];
for (const key of ["HOME", "XDG_CONFIG_HOME", "LLV_STATE_DIR", "LLV_CODEX_HOME", "LLV_CLAUDE_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR"]) {
  process.env[key] = path.join(sandbox, key);
  fs.mkdirSync(process.env[key]!, { recursive: true });
}
Object.assign(process.env, { LLV_SPAWN_TRANSPORT: "structured", LLV_STRUCTURED_HOSTS: "1", LLV_RUNTIME_EVENTS: "1", LLV_RUNTIME_HOST_SOCKET: path.join(sandbox, "host.sock") });

const { sharedClaudeProjectsRoot } = await import("@/lib/accounts/claude");
const { agentRegistry } = await import("@/lib/agent/registry");
const { setCallerConversationResolverForTests } = await import("@/lib/agent/operatorAuthority");
const { ensureOperatorSpawnCapability } = await import("@/lib/agent/operatorCapability");
const { executeSpawnRequest } = await import("@/lib/agent/spawnCommand");
const { withLegatusHandoff } = await import("@/lib/orchestrator/legatusHandoff");
const { ensureLegatusProject } = await import("@/lib/orchestrator/legatusSeat");
const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, orchestratorSeatFor } = await import("@/lib/orchestrator/seats");
const { readOperatorSettings, updateOperatorSettings } = await import("@/lib/operator/settings");
const { createManualProject } = await import("@/lib/projects/curation");
const { projectForCwd } = await import("@/lib/scanner/describe");
const { productionDomainDependencies, productionViewerControlDependencies, viewerMcpBindings, viewerMcpRecoverableTools } = await import("./bindings");
const { createMcpToolService, MemoryMcpReceiptStore, SqliteMcpReceiptStore } = await import("./server");
const { withWorkspaceMcpFence } = await import("./workspaceFence");

ensureOperatorSpawnCapability();
export const legatusProject = ensureLegatusProject();
const transcripts = path.join(sharedClaudeProjectsRoot(), "fixture");
fs.mkdirSync(transcripts, { recursive: true });
export const transcriptOf = (name: string): string => path.join(transcripts, `${name}.jsonl`);
function conversation(name: string): string {
  const transcript = transcriptOf(name);
  if (!inherited) fs.writeFileSync(transcript, "");
  return agentRegistry().ensureConversation("claude", transcript, null).id;
}
export const LEGATUS = conversation("legatus-one");
export const SUCCESSOR = conversation("legatus-two");
export const WORKER = conversation("worker");
export function projectAt(name: string, folder = name): string {
  const directory = path.join(sandbox, folder);
  fs.mkdirSync(directory, { recursive: true });
  if (!inherited && !createManualProject(name, directory).ok) throw new Error("the fixture project was not registered");
  return projectForCwd(directory)!;
}
/** A project with no seat of its own. */
export const project = projectAt("alpha");
export const projectDir = path.join(sandbox, "alpha");
/** A project for the tests that seat an orchestrator on it. */
export const seatedProject = projectAt("beta");
export const seatedProjectDir = path.join(sandbox, "beta");
export const ORCHESTRATORS = [conversation("beta-one"), conversation("beta-two")] as const;

/** An agent whose work belongs to `of`, with a transcript the board can read. */
export function agentIn(name: string, of: string, cwd: string): { id: string; path: string } {
  const transcript = transcriptOf(name);
  fs.writeFileSync(transcript, `${JSON.stringify({ type: "user", sessionId: name, cwd, timestamp: "2026-12-01T09:00:00.000Z", message: { role: "user", content: "Look at the parser." } })}\n`);
  return { id: agentRegistry().ensureForkedConversation("claude", transcript, null, { project: of, cwd }).id, path: transcript };
}

/** The stores answer reads from memory while their file keeps its time stamp, and the stamp moves in ticks. A write in
    the tick of an earlier read can stay unseen, so every fixture write waits for the next one. */
function nextStamp(): void {
  const clock = path.join(sandbox, "clock");
  const stamp = () => { fs.writeFileSync(clock, "."); return fs.statSync(clock, { bigint: true }).mtimeNs; };
  const now = stamp();
  while (stamp() === now) Bun.sleepSync(1);
}
let seats = 0;
/** Seats a Legatus, or a project's own orchestrator; a second call is a rotation. */
export function seat(conversationId: string, of = legatusProject): void {
  const clientRequestId = `legatus-seat-${seats += 1}`;
  nextStamp();
  beginOrchestratorSeatIntent({ project: of, conversationId, clientRequestId, mandate: "Look after the work", mode: "existing" });
  nextStamp();
  if (completeOrchestratorSeatIntent({ project: of, conversationId, clientRequestId, path: null }).kind !== "activated") throw new Error("the fixture seat was not designated");
  if (orchestratorSeatFor(of).active?.conversationId !== conversationId) throw new Error("the fixture seat is not visible yet");
}
let switches = 0;
export function legatusSwitch(enabled: boolean): void {
  nextStamp();
  updateOperatorSettings({ legatus: { enabled, changedBy: { kind: "operator" } } }, new Date(Date.UTC(2026, 11, 1) + (switches += 1) * 1_000).toISOString());
  if (readOperatorSettings().legatus?.enabled !== enabled) throw new Error("the fixture switch is not visible yet");
}

/** One line per agent that started, across every process of a test. */
const launchLog = path.join(sandbox, "launches");
export const launches = (): string[] => fs.existsSync(launchLog) ? fs.readFileSync(launchLog, "utf8").trim().split("\n") : [];
/** Work the launch route left running after its answer, and what happens as the agent starts. */
export const launching: { work: Promise<void>; started?: () => void } = { work: Promise.resolve() };
const launchAccount = { engine: "claude" as const, accountId: "account-a", kind: "managed" as const, home: path.join(sandbox, "account"),
  transcriptRoot: path.join(sandbox, "account", "projects"), env: { NODE_ENV: "test" as const } };
/** The real launch admission; only the account probe and the agent itself are replaced. */
const spawnRoute = withLegatusHandoff((request: NextRequest) => executeSpawnRequest(request, {
  registry: agentRegistry, assertStructuredRuntime: () => {}, resolveHealthySpawnAccount: async () => launchAccount, resolveSpawnAccount: () => launchAccount,
  runtimeHostClient: () => ({}), storeImages: () => [], defer: (work: () => Promise<void>) => { launching.work = work(); },
  spawnStructuredConversation: async ({ receipt }: { receipt: { launchId: string; conversationId: string } }) => {
    fs.appendFileSync(launchLog, `${receipt.launchId}\n`);
    launching.started?.();
    return { ok: true, target: null, path: null, launchId: receipt.launchId, conversationId: receipt.conversationId, launched: true, retrySafe: false, initialMessage: "delivered", state: "settled" };
  },
} as unknown as SpawnCommandDependencies)) as unknown as Route;

type Route = (request: NextRequest, context: { params: Promise<Record<string, string>> }) => Response | Promise<Response>;
const routes: [RegExp, () => Promise<Route>][] = [
  [/^\/api\/legatus\/changes\/run$/, async () => (await import("@/app/api/legatus/changes/run/route")).POST as Route],
  [/^\/api\/legatus\/changes\/(?<id>[^/]+)\/undo$/, async () => (await import("@/app/api/legatus/changes/[id]/undo/route")).POST as Route],
  [/^\/api\/conversation-host$/, async () => (await import("@/app/api/conversation-host/route")).POST as unknown as Route],
  [/^\/api\/projects\/cloud-environments$/, async () => (await import("@/app/api/projects/cloud-environments/route")).POST as unknown as Route],
  [/^\/api\/spawn$/, async () => spawnRoute],
];
export const requests: { path: string; status: number }[] = [];
/** Set to act between the MCP call's admission and the route's work; answer a response to lose the real one. */
export const wire: { before?: (pathname: string) => void | Promise<void>; after?: (pathname: string, response: Response) => Response | Promise<Response> } = {};
const viewer = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, async fetch(request) {
  const { pathname } = new URL(request.url);
  for (const [pattern, load] of routes) {
    const match = pattern.exec(pathname);
    if (!match) continue;
    await wire.before?.(pathname);
    const response = await (await load())(new NextRequest(request), { params: Promise.resolve({ ...match.groups }) });
    requests.push({ path: pathname, status: response.status });
    return wire.after ? wire.after(pathname, response) : response;
  }
  await request.arrayBuffer(); // An unread body would drop the kept-alive connection under the next request.
  requests.push({ path: pathname, status: 404 });
  return Response.json({ error: "not served by this fixture" }, { status: 404 });
} });
process.env.LLV_VIEWER_CONTROL_URL = `http://127.0.0.1:${viewer.port}`;

/** The undo button on the operator's own page. */
export async function operatorUndo(changeId: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const { OPERATOR_COOKIE, soloBrowserSession } = await import("@/lib/agent/operatorSession");
  const origin = process.env.LLV_VIEWER_CONTROL_URL!;
  const answer = await fetch(`${origin}/api/legatus/changes/${changeId}/undo`, { method: "POST", headers: { origin, "content-type": "application/json", cookie: `${OPERATOR_COOKIE}=${soloBrowserSession()}` }, body: "{}" });
  return { status: answer.status, body: await answer.json() as Record<string, unknown> };
}

export interface Rig { call(tool: string, args: McpToolArgs): Promise<McpToolResult & Record<string, unknown>>; receipts: McpReceiptStore }
/** The MCP service as `caller` reaches it. Give two rigs one receipt file to stand for a restart. */
export function rig(caller = LEGATUS, receiptFile?: string): Rig {
  const dependencies = { ...productionDomainDependencies,
    attentionAuthority: () => ({ kind: "worker" as const, conversationId: caller, role: null }),
    callerAttribution: () => ({ kind: caller === WORKER ? "agent" as const : "manager" as const, conversationId: caller, role: null }),
  } as unknown as typeof productionDomainDependencies;
  const receipts: McpReceiptStore = receiptFile ? new SqliteMcpReceiptStore(path.join(sandbox, receiptFile)) : new MemoryMcpReceiptStore();
  const service = withWorkspaceMcpFence(createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true), dependencies), receipts,
    undefined, { recovery: viewerMcpRecoverableTools(dependencies) }), dependencies);
  return { receipts, call: async (tool, args) => await service.callTool(tool, args) as McpToolResult & Record<string, unknown> };
}

setCallerConversationResolverForTests(() => null);
/** Close everything and put the environment back; call it from `afterAll`. */
export async function closeFixture(): Promise<void> {
  await viewer.stop(true);
  setCallerConversationResolverForTests(null);
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  if (!inherited) fs.rmSync(sandbox, { recursive: true, force: true });
}
