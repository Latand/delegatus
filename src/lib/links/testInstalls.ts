/** Shared two-install HTTP fixtures. Each suite owns its roots and child PIDs. */
import { expect } from "bun:test";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { projectIdentityFromRemote } from "@/lib/projects/identity";
import type { MessageOrigin } from "@/lib/runtime/messageOrigin";
import type { BoardTask } from "@/lib/tasks/types";

export type Captured = { request: string; response: string };

/** Absolute, so a server started from a historical source tree binds too. */
const FIXTURE_LIFETIME = path.resolve(import.meta.dir, "../testing/fixtureLifetime.ts");

export function createLinkTestInstalls() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-link-http-test-"));
  const remote = "code.example.test/acme/widget";
  const key = projectIdentityFromRemote(`https://${remote}`, "/")!.project;
  const installProcesses = new Map<string, ChildProcessWithoutNullStreams>();
  const installPorts = new Map<string, number>();
  const children = new Set<ChildProcessWithoutNullStreams>();
  const cookies = new Map<string, string>();
  const ownerCookie = (base: string) => cookies.get(base) ?? "llv_auth=key"; // Older test servers predate the signed fixture.
  async function install(name: string, extraRemotes: Record<string, string> = {}, source = process.cwd(), site?: { origin: string; ca: string }): Promise<string> {
    const state = path.join(root, name);
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, "project-remotes.json"), JSON.stringify({ schemaVersion: 1, remotes: { [key]: remote, ...extraRemotes } }));
    // Each install scans only its own homes, never the operator's transcripts.
    const home = path.join(state, "home");
    const claudeHome = path.join(home, ".claude");
    const codexHome = path.join(home, ".codex");
    fs.mkdirSync(path.join(state, "tmp"), { recursive: true });
    const preferredPort = installPorts.get(name);
    // A runner stopped at its deadline never reaches afterEach. Each server,
    // including one from a historical source tree, exits once its recorded
    // test runner is gone, so no install outlives the run that started it.
    const child = spawn(process.execPath, ["--preload", FIXTURE_LIFETIME, "src/lib/links/testServer.ts", state, ...(site ? ["--no-address", "--fixture-site"] : []), ...(preferredPort ? [`--port=${preferredPort}`] : [])], {
      cwd: source,
      env: {
        ...process.env,
        HOME: home,
        ...(site ? { NODE_EXTRA_CA_CERTS: site.ca, DELEGATUS_PUBLIC_ORIGIN: site.origin } : {}),
        XDG_CONFIG_HOME: path.join(state, "config"),
        TMPDIR: path.join(state, "tmp"),
        LLV_STATE_DIR: state,
        LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1",
        // The test preload sets the public aliases, and they take precedence
        // when the child imports the environment normalizer.
        DELEGATUS_CLAUDE_HOME: claudeHome,
        DELEGATUS_CODEX_HOME: codexHome,
        LLV_CLAUDE_HOME: claudeHome,
        LLV_CODEX_HOME: codexHome,
      },
    });
    children.add(child);
    child.once("exit", () => children.delete(child));
    const port = await new Promise<number>((resolve, reject) => {
      let output = "";
      let errors = "";
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString();
        const line = output.split("\n")[0];
        if (line && output.includes("\n")) {
          try { resolve((JSON.parse(line) as { port: number }).port); } catch (error) { reject(error); }
        }
      });
      child.stderr.on("data", (chunk: Buffer) => { errors += chunk.toString(); });
      child.on("exit", (code) => reject(new Error(`test server exited ${code}: ${errors}`)));
      setTimeout(() => reject(new Error(`test server did not start: ${errors}`)), 15_000).unref();
    });
    const url = `http://127.0.0.1:${port}`;
    const session = path.join(state, "test-owner");
    if (source === process.cwd() || fs.existsSync(session)) cookies.set(url, "llv_auth=key; llv_link_owner=" + fs.readFileSync(session, "utf8"));
    installPorts.set(name, port);
    installProcesses.set(url, child);
    return url;
  }

  async function stopInstall(url: string): Promise<void> {
    const child = installProcesses.get(url);
    if (!child) return;
    installProcesses.delete(url);
    if (child.exitCode !== null || child.signalCode !== null) return;
    // A server held by its test answers nothing; it is stopped either way.
    await fetch(`${url}/test/stop-helpers`, { signal: AbortSignal.timeout(4_000) }).then((answer) => answer.arrayBuffer()).catch(() => {});
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.kill("SIGTERM"); });
  }

  async function request(base: string, route: string, method = "GET", body?: object) {
    const response = await fetch(base + route, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(["/api/links/peers", "/api/links/codes"].includes(route) ? { cookie: ownerCookie(base) } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }

  /** Pairs A to B (through `via`, a proxy in front of B, when given) and links the given projects on both sides. */
  async function link(a: string, b: string, share: { all?: boolean; projects?: string[] } = { projects: [key] }, via = b, initialSync = true): Promise<string> {
    const code = String((await request(b, "/api/links/codes", "POST")).body.code);
    expect((await request(a, "/api/links/peers", "POST", { url: via, code })).status).toBe(200);
    const peerId = ((await request(a, "/api/links/peers")).body.peers as { id: string }[])[0]!.id;
    for (const side of [a, b]) expect((await request(side, "/api/links/shared", "POST", { v: 1, all: share.all ?? false, projects: share.projects ?? [] })).status).toBe(200);
    if (initialSync) await sync(a, peerId);
    return peerId;
  }

  async function sync(a: string, peerId: string): Promise<void> {
    const answer = await request(a, `/api/links/peers/${peerId}`, "POST");
    if (answer.status !== 200) throw new Error(`sync failed: ${JSON.stringify(answer.body)}`);
  }

  const tasksOf = async (base: string) => (await request(base, "/test/tasks")).body as unknown as BoardTask[];
  const taskOn = async (base: string, id: string) => (await tasksOf(base)).find((task) => task.id === id);
  async function createOn(base: string, text: string, extra: Record<string, unknown> = {}): Promise<BoardTask> {
    const created = await request(base, "/api/tasks", "POST", { project: key, text, placement: "unplaced", ...extra });
    expect(created.status).toBe(200);
    return created.body.task as BoardTask;
  }
  async function patchOn(base: string, id: string, patch: Record<string, unknown>) {
    const answer = await request(base, `/api/tasks/${id}`, "PATCH", patch);
    return answer;
  }
  const captured = async (base: string, reset = true) => (await request(base, `/test/captured${reset ? "?reset=1" : ""}`)).body as unknown as Captured[];

  /** Execute the actual stage decoder/routes, with no branch or live install. */
  function oldSource(revision = "c18ab355"): string {
    const source = path.join(root, `source-${revision}`);
    if (fs.existsSync(source)) return source;
    const archivePath = `${source}.tar`;
    fs.mkdirSync(source);
    try {
      const archivePaths = ["src", "bin", "tsconfig.json", "package.json"];
      const fingerprints = "scripts/privacy-known-value-fingerprints.json";
      // eslint-disable-next-line no-restricted-syntax -- Test-only linked-install harness checking the historical tree for an import dependency.
      const entry = spawnSync("git", ["ls-tree", "--name-only", revision, "--", fingerprints], { encoding: "utf8" });
      if (entry.error) throw entry.error;
      if (entry.status !== 0) throw new Error(`old source tree lookup failed: ${entry.stderr}`);
      if (entry.stdout.trim() === fingerprints) archivePaths.push(fingerprints);
      // eslint-disable-next-line no-restricted-syntax -- Test-only linked-install harness exporting a historical source revision.
      const archive = spawnSync("git", ["archive", `--output=${archivePath}`, revision, "--", ...archivePaths], { encoding: "utf8" });
      if (archive.error) throw archive.error;
      if (archive.status !== 0) throw new Error(`old source archive failed: ${archive.stderr}`);
      // eslint-disable-next-line no-restricted-syntax -- Test-only linked-install harness unpacking its isolated historical source.
      const unpack = spawnSync("tar", ["-xf", archivePath, "-C", source], { encoding: "utf8" });
      if (unpack.error) throw unpack.error;
      if (unpack.status !== 0) throw new Error(`old source extraction failed: ${unpack.stderr}`);
      fs.symlinkSync(path.join(process.cwd(), "node_modules"), path.join(source, "node_modules"), "dir");
      return source;
    } catch (error) {
      fs.rmSync(source, { recursive: true, force: true });
      throw error;
    } finally {
      fs.rmSync(archivePath, { force: true });
    }
  }

  /** A Claude transcript on A whose first prompt carries a canary, in a checkout of the linked repository. */
  function seedTranscript(name: string, prompt: string, origin = remote, sessionId = "session-canary"): void {
    const checkout = path.join(root, name, "checkout", origin.split("/").at(-1)!);
    fs.mkdirSync(checkout, { recursive: true });
    for (const args of fs.existsSync(path.join(checkout, ".git")) ? [] : [["init", "-q"], ["remote", "add", "origin", `https://${origin}`]]) {
      // eslint-disable-next-line no-restricted-syntax -- Test-only linked-install harness initializing an isolated fixture repository.
      const git = Bun.spawnSync(["git", ...args], { cwd: checkout, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
      if (git.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${git.stderr.toString()}`);
    }
    const projects = path.join(root, name, "home", ".claude", "projects", checkout.replace(/[/.]/g, "-"));
    fs.mkdirSync(projects, { recursive: true });
    const at = (offset: number) => new Date(Date.now() - 60_000 + offset).toISOString();
    const envelope = { isSidechain: false, userType: "external", entrypoint: "sdk-cli", cwd: checkout, sessionId, version: "2.1.0", gitBranch: "main" };
    const records = [
      { ...envelope, parentUuid: null, uuid: "rec-prompt", timestamp: at(0), type: "user", message: { role: "user", content: [{ type: "text", text: prompt }] } },
      { ...envelope, parentUuid: "rec-prompt", uuid: "rec-answer", timestamp: at(1_000), type: "assistant", requestId: "req-1",
        message: { id: "msg-1", model: "claude-opus-5", role: "assistant", type: "message", stop_reason: "end_turn", stop_sequence: null, content: [{ type: "text", text: "Done." }] } },
    ];
    fs.writeFileSync(path.join(projects, `${sessionId}.jsonl`), records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  }

  function selfIdentity(installName: string): { installId: string; label: string } {
    return JSON.parse(fs.readFileSync(path.join(root, installName, "links/self.json"), "utf8"));
  }

  function seedSelfIdentity(name: string, suffix: number, prefix = "11223344"): void {
    const dir = path.join(root, name, "links");
    fs.mkdirSync(dir, { recursive: true });
    const installId = [prefix, "5566", "4777", "8899", String(suffix).padStart(12, "0")].join("-");
    fs.writeFileSync(path.join(dir, "self.json"), JSON.stringify({ v: 1, installId, label: name, publicUrl: null, check: null }));
  }

  async function expectScannedClaudeAgents(base: string, count: number): Promise<void> {
    const scan = await request(base, "/test/scan");
    expect(scan.status).toBe(200);
    const files = scan.body.files as { engine: string }[];
    expect(files.filter(file => file.engine === "claude")).toHaveLength(count);
  }

  async function stopAll(): Promise<void> {
    for (const url of [...installProcesses.keys()]) await stopInstall(url);
    // A startup timeout still owns its recorded child, even without a URL.
    for (const child of [...children]) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      await new Promise<void>(resolve => { child.once("exit", () => resolve()); child.kill("SIGTERM"); });
    }
  }
  async function cleanup(): Promise<void> {
    await stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
  /** The handles of the servers that still run. */
  const servers = () => [...children];
  return { root, remote, key, ownerCookie, install, stopInstall, stopAll, cleanup, servers, request, link, sync,
    tasksOf, taskOn, createOn, patchOn, captured, oldSource, seedTranscript, selfIdentity, seedSelfIdentity, expectScannedClaudeAgents };
}

export function createLegatusTestInstalls() {
  const fixtures = createLinkTestInstalls();
  const { key, install, link, request, sync, oldSource, selfIdentity, seedSelfIdentity } = fixtures;
  const ownerPage = { cookie: "llv_auth=key", "sec-fetch-site": "same-origin" };
  async function switchLetters(base: string, side: "peer" | "grant", id: string, legatus: unknown, headers: Record<string, string> = { ...ownerPage, cookie: fixtures.ownerCookie(base) }) {
    const response = await fetch(base + "/api/links", { method: "PATCH", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ side, id, legatus }) });
    return response.status;
  }

  async function legatusPair(name: string, old?: "client" | "server" | "shared" | "off") {
    const left = name + "-a", right = name + "-b";
    seedSelfIdentity(left, 31);
    seedSelfIdentity(right, 32, "22334455");
    const a = await install(left, {}, old === "client" ? oldSource("d4f39325") : undefined);
    const b = await install(right, {}, old === "server" ? oldSource("d4f39325") : undefined);
    const id = await link(a, b, { projects: old ? [key] : [] });
    const first = selfIdentity(left), second = selfIdentity(right);
    const grant = ((await request(b, "/api/links/grants")).body.grants as { id: string }[])[0]!.id;
    if (old !== "off") {
      if (old !== "client") expect(await switchLetters(a, "peer", id, true)).toBe(200);
      if (old !== "server") expect(await switchLetters(b, "grant", grant, true)).toBe(200);
      await sync(a, id);
    }
    const designate = (base: string, member = false) => request(base, "/test/seat", "POST", {
      project: "legatus:" + (base === a ? first : second).installId, member,
    });
    const send = (base: string, clientMessageId: string, extra = {}) => request(base, "/test/seat-send", "POST", {
      project: "legatus", machine: (base === a ? second : first).installId, clientMessageId, text: "Wait.",
      senderProject: "legatus:" + (base === a ? first : second).installId, ...extra,
    });
    return { a, b, id, first, second, designate, send, left, right, grant };
  }

  const linkedDeliveries = async (base: string) => (await request(base, "/test/seat-deliveries")).body as unknown as
    { conversationId: string; text: string; command: { origin: MessageOrigin } }[];
  const receiptFor = async (base: string, sent: { body: Record<string, unknown> }) =>
    (await request(base, "/test/seat-receipt?operationId=" + sent.body.operationId)).body;

  return { ...fixtures, ownerPage, switchLetters, legatusPair, linkedDeliveries, receiptFor };
}
