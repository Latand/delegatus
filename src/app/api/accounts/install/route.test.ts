import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

import { AgentInstaller } from "@/lib/agentInstall/job";
import { installFixturePorts } from "@/lib/agentInstall/job.fixture";
import { setAgentInstallForTests, type InstallHost } from "@/lib/agentInstall/service";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { claimInstall, createInvite, redeemJoin } from "@/lib/team/members";
import { MEMBER_COOKIE } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";

import { GET, POST } from "./route";
import { DELETE, GET as POLL } from "./[operationId]/route";

/* One case per gate of docs/design/onboarding-v2.md §12.4. The installer behind the route is the real job over a stub
   server and a home under the temp root; the host it believes it runs on is named by each case. */

const origin = "http://127.0.0.1:8898";
const LINUX: InstallHost = { platform: "linux", arch: "x64", container: false, staging: false };
/* Holds until its home has a `go` file, so a case can read the job while it runs. */
const HELD = `#!/usr/bin/env bash
echo "Unpacking"
while [ ! -e "$HOME/go" ]; do sleep 0.05; done
mkdir -p "$HOME/.local/bin"
printf '#!/bin/sh\\necho "2.1.334 (Claude Code)"\\n' > "$HOME/.local/bin/claude"
chmod +x "$HOME/.local/bin/claude"
`;

let root: string;
let server: ReturnType<typeof Bun.serve>;
let installer: AgentInstaller;
let requests: string[];
let home: string;
const formerState = process.env.LLV_STATE_DIR;

const request = (method: string, pathname = "/api/accounts/install", body?: unknown, headers: Record<string, string> = {}, cookie: string | null = `llv_operator=${soloBrowserSession()}`) =>
  new NextRequest(`${origin}${pathname}`, { method, headers: { host: new URL(origin).host, origin, "content-type": "application/json", ...(cookie ? { cookie } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
const start = (program: unknown = "claude", headers: Record<string, string> = {}, cookie?: string | null) => POST(request("POST", undefined, { program }, headers, cookie));
const operation = (operationId: string) => ({ params: Promise.resolve({ operationId }) });
const host = (facts: Partial<InstallHost>) => setAgentInstallForTests({ installer, host: { ...LINUX, ...facts } });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "install-route-")));
  process.env.LLV_STATE_DIR = path.join(root, "viewer-state");
  resetTeamStoreForTests();
  requests = [];
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(incoming) { requests.push(new URL(incoming.url).pathname); return new Response(HELD); } });
  const ports = installFixturePorts(root, `http://127.0.0.1:${server.port}`, undefined, { operationId: (() => { let issued = 0; return () => `operation-${String(++issued).padStart(4, "0")}`; })() });
  home = ports.home;
  installer = new AgentInstaller(ports);
  host({});
});

afterEach(async () => {
  /* Every install a case started ends before its folders go. */
  for (const job of Object.values(installer.current(false))) if (job?.state === "running") await installer.cancel(job.operationId);
  setAgentInstallForTests(null);
  await server.stop(true);
  resetTeamStoreForTests();
  if (formerState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = formerState;
  fs.rmSync(root, { recursive: true, force: true });
});

test("the owner starts one install, a second press joins it, the poll follows it and Cancel ends it", async () => {
  const offered = await GET(request("GET"));
  expect(offered.headers.get("cache-control")).toBe("no-store");
  expect(await offered.json()).toEqual({ offer: { mode: "button", reason: null }, jobs: { claude: null, codex: null, antigravity: null } });
  const first = await start();
  expect(first.status).toBe(202);
  const { install } = await first.json() as { install: { operationId: string; state: string; details: unknown } };
  expect(install).toMatchObject({ operationId: "operation-0001", program: "claude", state: "running" });
  expect(install.details).not.toBeNull();
  const joined = await start();
  expect(joined.status).toBe(202);
  expect((await joined.json() as { install: { operationId: string } }).install.operationId).toBe("operation-0001");
  const polled = await POLL(request("GET", "/api/accounts/install/operation-0001"), operation("operation-0001"));
  expect(await polled.json()).toMatchObject({ install: { operationId: "operation-0001", state: "running", details: { folder: "~/.local/bin" } } });
  expect((await GET(request("GET")).then((answer) => answer.json()) as { jobs: { claude: { operationId: string } } }).jobs.claude.operationId).toBe("operation-0001");
  const canceled = await DELETE(request("DELETE", "/api/accounts/install/operation-0001"), operation("operation-0001"));
  expect(await canceled.json()).toMatchObject({ install: { state: "canceled" } });
  expect(requests).toEqual(["/claude/install.sh"]);
  expect(fs.existsSync(path.join(home, ".local/bin/claude"))).toBeFalse();
});

test("an install that is let finish is reported as succeeded by the poll", async () => {
  await start();
  fs.writeFileSync(path.join(home, "go"), "");
  await installer.settled("operation-0001");
  expect(await (await POLL(request("GET", "/api/accounts/install/operation-0001"), operation("operation-0001"))).json()).toMatchObject({ install: { state: "succeeded", step: "check", failure: null } });
});

test("the body names one program and nothing else", async () => {
  for (const body of [{}, { program: "copilot" }, { program: "claude", url: "https://example.invalid/install.sh" }, { program: "claude", args: ["--force"] }, { program: "claude", directory: "/opt" }, { program: ["claude"] }]) {
    const answer = await POST(request("POST", undefined, body));
    expect(answer.status).toBe(400);
    expect(await answer.json()).toMatchObject({ code: "invalid_request" });
  }
  const large = await POST(request("POST", undefined, { program: "claude", padding: "x".repeat(1_000) }));
  expect(large.status).toBe(400);
  expect(requests).toEqual([]);
  expect(installer.current(false)).toEqual({ claude: null, codex: null, antigravity: null });
});

test("a cross-origin request is rejected on every method", async () => {
  const foreign = { origin: "https://example.invalid", "sec-fetch-site": "cross-site" };
  expect((await start("claude", foreign)).status).toBe(403);
  expect((await GET(request("GET", undefined, undefined, foreign))).status).toBe(403);
  await start();
  expect((await POLL(request("GET", "/api/accounts/install/operation-0001", undefined, foreign), operation("operation-0001"))).status).toBe(403);
  expect((await DELETE(request("DELETE", "/api/accounts/install/operation-0001", undefined, foreign), operation("operation-0001"))).status).toBe(403);
  expect(installer.get("operation-0001", false)?.state).toBe("running");
});

test("a request from an agent, and one with no browser session, answer 403 and start nothing", async () => {
  const agent = { "x-llv-spawn-capability": "a".repeat(43) };
  for (const answer of [await start("claude", agent), await GET(request("GET", undefined, undefined, agent)), await start("claude", {}, null), await GET(request("GET", undefined, undefined, {}, null))]) {
    expect(answer.status).toBe(403);
    expect(await answer.json()).toMatchObject({ code: "operator_only" });
  }
  expect(requests).toEqual([]);
  expect(installer.current(false).claude).toBeNull();
  await start();
  expect((await DELETE(request("DELETE", "/api/accounts/install/operation-0001", undefined, agent), operation("operation-0001"))).status).toBe(403);
  expect((await POLL(request("GET", "/api/accounts/install/operation-0001", undefined, agent), operation("operation-0001"))).status).toBe(403);
  expect(installer.get("operation-0001", false)?.state).toBe("running");
});

test("a team member answers 403, is offered no button, and reads the row's state without its details", async () => {
  const store = teamStore();
  const owner = claimInstall(store, "Owner fixture", { surface: "desktop", browser: "chrome" });
  const member = redeemJoin(store, createInvite(store, owner.member, null).code, "Member fixture", { surface: "phone", browser: "safari" });
  const ownerCookie = `${MEMBER_COOKIE}=${owner.cookie}`, memberCookie = `${MEMBER_COOKIE}=${member.cookie}`;
  const refused = await start("claude", {}, memberCookie);
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ code: "owner_required" });
  expect(requests).toEqual([]);
  expect((await start("claude", {}, ownerCookie)).status).toBe(202);
  const seen = await (await GET(request("GET", undefined, undefined, {}, memberCookie))).json() as { offer: unknown; jobs: { claude: { state: string; details: unknown } } };
  expect(seen.offer).toEqual({ mode: "command", reason: "member" });
  expect(seen.jobs.claude).toMatchObject({ state: "running", details: null });
  expect(await (await POLL(request("GET", "/api/accounts/install/operation-0001", undefined, {}, memberCookie), operation("operation-0001"))).json()).toMatchObject({ install: { state: "running", details: null } });
  expect((await DELETE(request("DELETE", "/api/accounts/install/operation-0001", undefined, {}, memberCookie), operation("operation-0001"))).status).toBe(403);
  expect(installer.get("operation-0001", false)?.state).toBe("running");
  expect(await (await GET(request("GET", undefined, undefined, {}, ownerCookie))).json()).toMatchObject({ offer: { mode: "button", reason: null }, jobs: { claude: { details: { folder: "~/.local/bin" } } } });
});

test("a staging release answers 409 and offers the command", async () => {
  host({ staging: true });
  const answer = await start();
  expect(answer.status).toBe(409);
  expect(await answer.json()).toMatchObject({ code: "staging", command: "curl -fsSL https://claude.ai/install.sh | bash" });
  expect(await (await GET(request("GET"))).json()).toMatchObject({ offer: { mode: "command", reason: "staging" } });
  expect(requests).toEqual([]);
});

test("a Viewer in a container answers 409 with the command for the host", async () => {
  host({ container: true });
  for (const [program, command] of [["claude", "curl -fsSL https://claude.ai/install.sh | bash"], ["codex", "curl -fsSL https://chatgpt.com/codex/install.sh | sh -s -- --release 0.180.0"], ["antigravity", "curl -fsSL https://antigravity.google/cli/install.sh | bash"]]) {
    const answer = await start(program);
    expect(answer.status).toBe(409);
    expect(await answer.json()).toMatchObject({ code: "container", command });
  }
  expect(await (await GET(request("GET"))).json()).toMatchObject({ offer: { mode: "command", reason: "container" } });
  expect(requests).toEqual([]);
});

test("macOS and Windows answer 409 with their command, and a system with no build answers 409 with none", async () => {
  host({ platform: "darwin", arch: "arm64" });
  expect(await (await start()).json()).toMatchObject({ code: "unsupported_platform", command: "curl -fsSL https://claude.ai/install.sh | bash" });
  host({ platform: "win32" });
  const windows = await start("antigravity");
  expect(windows.status).toBe(409);
  expect(await windows.json()).toMatchObject({ code: "unsupported_platform", command: "irm https://antigravity.google/cli/install.ps1 | iex" });
  host({ arch: "riscv64" });
  const none = await start();
  expect(none.status).toBe(409);
  const body = await none.json() as Record<string, unknown>;
  expect(body.code).toBe("unsupported_platform");
  expect(body.command).toBeUndefined();
  expect(await (await GET(request("GET"))).json()).toMatchObject({ offer: { mode: "no_build", reason: "platform" } });
  expect(requests).toEqual([]);
});

test("an operation nobody started answers 404", async () => {
  for (const operationId of ["operation-0404", "../../etc/passwd", "x"]) {
    expect((await POLL(request("GET", `/api/accounts/install/${encodeURIComponent(operationId)}`), operation(operationId))).status).toBe(404);
    expect((await DELETE(request("DELETE", `/api/accounts/install/${encodeURIComponent(operationId)}`), operation(operationId))).status).toBe(404);
  }
});
