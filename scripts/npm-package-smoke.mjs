import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { builtinModules, createRequire } from "node:module";

import { cliRuntimeHostConfig } from "../bin/server-runtime.mjs";
import { runtimeHostStartIdentity } from "../bin/self-update-supervisor.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(scriptPath), "..");
const standaloneServer = path.join(root, "dist/standalone/server.js");
const observationMs = 60_000;
const startupTimeoutMs = 30_000;
const pipelineTimeoutMs = 30_000;
const outputLimitBytes = 2 * 1024 * 1024;
const smokeVerdict = "Packed pipeline stage completed.\n\n```json\n{\"status\":\"pass\",\"findings\":[],\"confidence\":1}\n```";

function fakeCodexSource() {
  return `#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

if (!process.argv.includes("app-server")) {
  process.stdout.write("[]\\n");
  process.exit(0);
}

const home = process.env.CODEX_HOME || process.env.HOME || process.cwd();
const threadId = randomUUID();
const transcript = path.join(home, "sessions", "smoke", threadId + ".jsonl");
let cwd = process.cwd();
let buffer = "";
const verdict = ${JSON.stringify(smokeVerdict)};
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const reply = (message, result) => send({ jsonrpc: "2.0", id: message.id, result });
const append = (payload) => fs.appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), ...payload }) + "\\n");

function startThread(message) {
  cwd = typeof message.params?.cwd === "string" ? message.params.cwd : cwd;
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  reply(message, { thread: { id: threadId, path: transcript, turns: [], status: { type: "idle", activeFlags: [] } } });
}

function startTurn(message) {
  const turnId = "smoke-turn-" + Date.now();
  const input = Array.isArray(message.params?.input) ? message.params.input : [];
  const text = input.map((part) => typeof part?.text === "string" ? part.text : "").join("");
  const clientId = typeof message.params?.clientUserMessageId === "string" ? message.params.clientUserMessageId : "smoke-client";
  const userItem = { id: "smoke-user", type: "userMessage", clientId, text };
  const assistantItem = { id: "smoke-assistant", type: "agentMessage", text: verdict };
  reply(message, { turn: { id: turnId, status: "inProgress" } });
  setTimeout(() => {
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
    send({ jsonrpc: "2.0", method: "item/completed", params: { threadId, turnId, item: userItem } });
  }, 10);
  setTimeout(() => {
    fs.writeFileSync(transcript, [
      JSON.stringify({ timestamp: new Date().toISOString(), type: "session_meta", payload: { id: threadId, cwd } }),
      JSON.stringify({ timestamp: new Date().toISOString(), type: "turn_context", payload: { cwd } }),
    ].join("\\n") + "\\n");
    append({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
    append({ type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: verdict }] } });
    append({ type: "event_msg", payload: { type: "task_complete", last_agent_message: verdict } });
    send({ jsonrpc: "2.0", method: "item/completed", params: { threadId, turnId, item: assistantItem } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [userItem, assistantItem] } } });
    send({ jsonrpc: "2.0", method: "thread/status/changed", params: { threadId, status: { type: "idle", activeFlags: [] } } });
  }, 1_500);
}

function handle(message) {
  if (!message || typeof message !== "object" || message.id === undefined) return;
  switch (message.method) {
    case "initialize": reply(message, { appServerVersion: "package-smoke" }); break;
    case "account/read": reply(message, { account: { type: "chatgpt", planType: "test" }, requiresOpenaiAuth: false }); break;
    case "account/rateLimits/read": reply(message, { rateLimits: { primary: null, secondary: null, planType: "test" } }); break;
    case "model/list": reply(message, { data: [{ id: "gpt-5.6-sol", isDefault: true, inputModalities: ["text"] }] }); break;
    case "config/read": reply(message, { config: { mcp_servers: {} } }); break;
    case "thread/start": startThread(message); break;
    case "thread/read": reply(message, { thread: { id: threadId, path: transcript, turns: [], status: { type: "idle", activeFlags: [] } } }); break;
    case "turn/start": startTurn(message); break;
    case "turn/interrupt": reply(message, {}); break;
    default: reply(message, {}); break;
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf("\\n");
    if (newline < 0) break;
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    handle(JSON.parse(line));
  }
});
process.stdin.resume();
`;
}

function command(command, args, { expectedExit = 0, ...options } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { timeout: startupTimeoutMs, killSignal: "SIGKILL", ...options, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const collect = (chunk) => {
      output = `${output}${chunk}`;
      if (Buffer.byteLength(output) > outputLimitBytes) {
        output = Buffer.from(output).subarray(-outputLimitBytes).toString("utf8");
      }
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === expectedExit) resolve(output.trim());
      else reject(new Error(`${command} stopped with ${signal ?? code ?? "unknown"}${output.trim() ? `: ${output.trim()}` : ""}`));
    });
  });
}

function pathWithoutBunContainer(environmentPath = "") {
  return environmentPath.split(path.delimiter)
    .filter(Boolean)
    .filter((directory) => !existsSync(path.join(directory, "bun-container")))
    .join(path.delimiter);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function availablePort() {
  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("smoke probe could not reserve a port");
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

function probe(port, pathname) {
  return new Promise((resolve) => {
    const request = http.get({ hostname: "127.0.0.1", port, path: pathname, timeout: 5_000 }, (response) => {
      let bytes = 0;
      response.on("data", chunk => { bytes += chunk.length; });
      response.once("end", () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        bytes,
      }));
    });
    request.once("timeout", () => {
      request.destroy();
      resolve({ status: 0, headers: {} });
    });
    request.once("error", () => resolve({ status: 0, headers: {} }));
  });
}

function socketReady(socketPath) {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath);
    let settled = false;
    const finish = (ready) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ready);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(1_000, () => finish(false));
  });
}

/** Opens the operator's page session the way a browser tab does: a top-level
    navigation, whose response sets the session cookie operator actions need. */
function openPageSession(port) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: "127.0.0.1",
      port,
      path: "/",
      method: "GET",
      timeout: 30_000,
      headers: { accept: "text/html", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-site": "none" },
    }, (response) => {
      response.resume();
      response.once("end", () => {
        const cookie = (response.headers["set-cookie"] ?? []).map((value) => value.split(";")[0]).find((value) => value.startsWith("llv_operator="));
        if (cookie) resolve(cookie);
        else reject(new Error(`page navigation opened no operator session (status ${response.statusCode ?? 0})`));
      });
    });
    request.once("timeout", () => request.destroy(new Error("page navigation timed out")));
    request.once("error", reject);
    request.end();
  });
}

function jsonRequest(port, pathname, method = "GET", body = undefined, cookie = undefined) {
  return new Promise((resolve, reject) => {
    const encoded = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const request = http.request({
      hostname: "127.0.0.1",
      port,
      path: pathname,
      method,
      timeout: 5_000,
      headers: {
        origin: `http://127.0.0.1:${port}`,
        "sec-fetch-site": "same-origin",
        ...(cookie ? { cookie } : {}),
        ...(encoded ? { "content-type": "application/json", "content-length": String(encoded.byteLength) } : {}),
      },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.once("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        try {
          resolve({ status: response.statusCode ?? 0, body: text ? JSON.parse(text) : null });
        } catch {
          reject(new Error(`${method} ${pathname} returned invalid JSON: ${text.slice(0, 500)}`));
        }
      });
    });
    request.once("timeout", () => request.destroy(new Error(`${method} ${pathname} timed out`)));
    request.once("error", reject);
    if (encoded) request.write(encoded);
    request.end();
  });
}

async function waitForRuntimeHostIdentity(socketPath, child, output, previousPid = null) {
  const deadline = Date.now() + startupTimeoutMs;
  const fencePath = `${socketPath}.lock`;
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    try {
      const metadata = JSON.parse(await readFile(fencePath, "utf8"));
      if (
        Number.isSafeInteger(metadata.pid)
        && metadata.pid > 1
        && metadata.pid !== previousPid
        && typeof metadata.startIdentity === "string"
        && runtimeHostStartIdentity(metadata.pid) === metadata.startIdentity
        && await socketReady(socketPath)
      ) return { pid: metadata.pid, startIdentity: metadata.startIdentity };
    } catch {
      // The fence and socket move independently during a supervised restart.
    }
    await delay(100);
  }
  throw new Error(`runtime host did not publish a new supervised generation${output() ? `: ${output()}` : ""}`);
}

async function waitForStructuredStartup(port, afterMs, child, output) {
  const deadline = Date.now() + startupTimeoutMs;
  let sawRecovery = false;
  let consecutiveReady = 0;
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    const response = await jsonRequest(port, "/api/runtime/snapshot");
    const ready = response.status === 200 && response.body?.structuredStartup === "ready";
    if (!ready) {
      sawRecovery = true;
      consecutiveReady = 0;
    } else if (sawRecovery || Date.now() - afterMs >= 2_000) {
      consecutiveReady += 1;
      if (consecutiveReady >= 2) return;
    }
    await delay(200);
  }
  throw new Error(`Viewer did not recover structured startup after the supervised host restart${output() ? `: ${output()}` : ""}`);
}

export function signalRuntimeHost(identity, signal, readIdentity = runtimeHostStartIdentity, send = process.kill) {
  if (!Number.isSafeInteger(identity.pid) || identity.pid <= 1 || typeof identity.startIdentity !== "string"
    || !identity.startIdentity || readIdentity(identity.pid) !== identity.startIdentity) return false;
  try { send(identity.pid, signal); return true; }
  catch (error) { if (error?.code !== "ESRCH") throw error; return false; }
}

async function stopCliAndVerifyHost(child, runtimeHost, output) {
  child.kill("SIGINT");
  await Promise.race([
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise((resolve) => child.once("exit", resolve)),
    delay(5_000),
  ]);
  if (child.exitCode === null && child.signalCode === null) {
    throw new Error(`CLI did not exit after SIGINT${output() ? `: ${output()}` : ""}`);
  }
  const deadline = Date.now() + 5_000;
  const alive = () => runtimeHostStartIdentity(runtimeHost.pid) === runtimeHost.startIdentity;
  while (Date.now() < deadline && alive()) await delay(100);
  if (alive()) {
    throw new Error(`CLI left its supervised runtime host alive after SIGINT${output() ? `: ${output()}` : ""}`);
  }
}

async function runPipelineSmoke(port, repoDirectory, baseRef, child, output) {
  const session = await openPageSession(port);
  const created = await jsonRequest(port, "/api/pipelines", "POST", {
    task: "packed structured pipeline",
    repoDir: repoDirectory,
    baseRef,
    autoStart: false,
    stages: [{
      id: "run",
      kind: "run",
      role: { roleId: "builder" },
      engine: "codex",
      "prompt": "Return the smoke verdict.",
      next: null,
    }],
  }, session);
  if (created.status !== 201 || typeof created.body?.pipeline?.id !== "string") {
    throw new Error(`pipeline creation failed with ${created.status}: ${JSON.stringify(created.body)}`);
  }
  const id = created.body.pipeline.id;
  const started = await jsonRequest(port, `/api/pipelines/${id}`, "PATCH", { action: "start" }, session);
  if (started.status !== 200 || started.body?.pipeline?.state !== "provisioning") {
    throw new Error(`pipeline start failed with ${started.status}: ${JSON.stringify(started.body)}`);
  }
  const deadline = Date.now() + pipelineTimeoutMs;
  let lastPipeline = null;
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    await probe(port, "/api/files");
    await jsonRequest(port, "/api/pipelines/tick", "POST", undefined, session);
    const response = await jsonRequest(port, "/api/pipelines", "GET", undefined, session);
    const pipeline = response.body?.pipelines?.find((candidate) => candidate.id === id);
    lastPipeline = pipeline ?? null;
    if (pipeline?.state === "needs_decision") {
      throw new Error(`packed pipeline parked: ${pipeline.stateDetail ?? pipeline.runs?.[0]?.attempts?.at(-1)?.error ?? "unknown reason"}`);
    }
    if (pipeline?.state === "completed") {
      const attempt = pipeline.runs?.[0]?.attempts?.at(-1);
      if (attempt?.state !== "passed" || attempt?.verdict?.status !== "pass" || !attempt?.conversationId) {
        throw new Error(`packed pipeline completion lacks structured stage evidence: ${JSON.stringify(attempt)}`);
      }
      return pipeline;
    }
    await delay(200);
  }
  const summary = lastPipeline ? JSON.stringify({
    state: lastPipeline.state,
    stateDetail: lastPipeline.stateDetail,
    cursor: lastPipeline.cursor,
    attempt: lastPipeline.runs?.[0]?.attempts?.at(-1),
  }) : "pipeline missing";
  throw new Error(`packed pipeline did not complete (${summary})${output() ? `: ${output()}` : ""}`);
}

export function assertHealthyResourceDiagnostic(rawHeader) {
  if (typeof rawHeader !== "string") {
    throw new Error("resource worker diagnostic is missing");
  }
  let diagnostic;
  try {
    diagnostic = JSON.parse(rawHeader);
  } catch {
    throw new Error("resource worker diagnostic is invalid JSON");
  }
  if (
    !diagnostic
    || typeof diagnostic !== "object"
    || Array.isArray(diagnostic)
    || diagnostic.status !== "complete"
    || diagnostic.degradedReason !== undefined
    || diagnostic.failure !== undefined
  ) {
    throw new Error(`resource worker diagnostic is unhealthy: ${rawHeader}`);
  }
}

function workerFailure(output) {
  return output.split("\n").find((line) => (
    line.includes("Cannot find module")
    || line.includes("Module not found")
    || /worker(?:_|\s)(?:exited|start_failed|failed to start)/i.test(line)
    || /worker exit/i.test(line)
  ));
}

async function waitForOk(port, pathname, child, output) {
  const deadline = Date.now() + startupTimeoutMs;
  let response = { status: 0, headers: {} };
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    const failure = workerFailure(output());
    if (failure) throw new Error(`worker failure before ${pathname} became ready: ${failure}`);
    response = await probe(port, pathname);
    if (response.status === 200) return response;
    await delay(250);
  }
  throw new Error(`${pathname} did not answer 200 (last status ${response.status})${output() ? `: ${output()}` : ""}`);
}

function scrubOutput(output, tempDirectory) {
  return output
    .replaceAll(tempDirectory, "<package-smoke>")
    .replaceAll(root, "<repo>")
    .trim();
}

export async function stop(child, termMs = 500, timeoutMs = 2_000) {
  if (!child.pid) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  const forced = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, termMs);
  let deadline;
  try {
    await Promise.race([exited, new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error("package smoke child survived bounded cleanup")), timeoutMs);
    })]);
  } finally { clearTimeout(forced); clearTimeout(deadline); }
}

// Tracing cannot discover public URLs or file-based launcher dependencies.
// Compare every runtime input, including ambient audio and the service worker.
export async function auditStandaloneAssets(sourceRoot, packageRoot) {
  let checked = 0;
  async function compare(source, destination, label) {
    const entries = await readdir(source, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = `${label}/${entry.name}`;
      if (entry.isDirectory()) await compare(path.join(source, entry.name), path.join(destination, entry.name), relative);
      else {
        const expected = await readFile(path.join(source, entry.name));
        let actual;
        try { actual = await readFile(path.join(destination, entry.name)); }
        catch { throw new Error(`standalone runtime asset missing: ${relative}`); }
        if (!actual.equals(expected)) throw new Error(`standalone runtime asset differs: ${relative}`);
        checked++;
      }
    }
  }
  const standalone = path.join(packageRoot, "dist", "standalone");
  await compare(path.join(sourceRoot, "public"), path.join(standalone, "public"), "public");
  await compare(path.join(packageRoot, "bin"), path.join(standalone, "bin"), "bin");
  await compare(path.join(packageRoot, "vendor"), path.join(standalone, "vendor"), "vendor");
  await compare(path.join(packageRoot, "dist", "gate"), path.join(standalone, "dist", "gate"), "dist/gate");
  for (const bundle of ["mcp-server.mjs", "runtime-host.mjs"]) {
    if (!(await stat(path.join(packageRoot, "dist", bundle))).size
      || await readFile(path.join(standalone, "dist", bundle), "utf8") !== `import "../../${bundle}";\n`) {
      throw new Error(`standalone runtime bundle differs: dist/${bundle}`);
    }
    checked++;
  }
  return checked;
}

// Inspect the installed graph without executing entry points or their lazy
// imports. Package dependencies resolve from each installed importer; only
// first-party files are traversed, since optional peers inside dependencies
// follow those libraries' own runtime fallback policies.
export async function auditPackagedEntryImports(packageRoot, entries) {
  const manifest = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));
  const bins = [...new Set(Object.values(manifest.bin ?? {}))];
  const roots = ["", "dist/standalone"];
  const pending = (entries ?? roots.flatMap(root => [...bins, "dist/mcp-server.mjs", "dist/runtime-host.mjs"]
    .map(entry => path.join(root, entry)))).map(entry => path.normalize(entry));
  // Next also traces files that no bin imports. Audit every installed script,
  // including detached workers, even when nothing in this smoke invokes it.
  if (!entries) {
    const server = "dist/standalone/.next/server";
    if (existsSync(path.join(packageRoot, server))) {
      for (const name of await readdir(path.join(packageRoot, server))) {
        if (name.endsWith("-worker.js")) pending.push(path.join(server, name));
      }
    }
    async function collectScripts(dir) {
      for (const entry of await readdir(path.join(packageRoot, dir), { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!["node_modules", ".next", "public", "vendor"].includes(entry.name)) await collectScripts(file);
        } else if (/\.(?:[cm]?[jt]sx?)$/.test(file)) pending.push(file);
      }
    }
    await collectScripts("");
  }
  const visited = new Set();
  const builtins = new Set(builtinModules);
  // ws declares these native accelerators as optional peers and catches their
  // load failures in lib/buffer-util.js and lib/validation.js. Only its bundled
  // require calls may be absent; all other literal dependencies must resolve.
  const optionalBundledPeers = new Set(["bufferutil", "utf-8-validate"]);
  while (pending.length) {
    const relative = pending.pop();
    const file = path.resolve(packageRoot, relative);
    if (visited.has(file)) continue;
    visited.add(file);
    let source;
    try { source = await readFile(file, "utf8"); }
    catch { throw new Error(`packaged entry module missing: ${relative}`); }
    const loader = file.endsWith(".tsx") ? "tsx" : file.endsWith(".ts") ? "ts" : "js";
    const transpiler = new Bun.Transpiler({ loader });
    source = source.replace(/^#![^\r\n]*(?:\r?\n|$)/, "");
    // scanImports includes require calls; scan also retains require.resolve,
    // which scanImports omits under the pinned Bun runtime.
    const imports = [...transpiler.scanImports(source), ...transpiler.scan(source).imports.filter(imported => imported.kind === "require-resolve")];
    for (const imported of imports) {
      const specifier = imported.path;
      if (specifier.startsWith("node:") || specifier.startsWith("bun:") || builtins.has(specifier)) continue;
      const local = specifier.startsWith(".") || specifier.startsWith("@/");
      const bundled = roots.some(root => ["mcp-server.mjs", "runtime-host.mjs"].some(name => relative === path.join(root, "dist", name)));
      if (bundled && !local && imported.kind === "require-call" && optionalBundledPeers.has(specifier)) continue;
      let resolved;
      // Checkout bootstrap optionally creates this backup at runtime. Its
      // existsSync guard selects the shipped CLI body when no backup exists.
      if (specifier === "./cli-checkout.mjs" && roots.some(root => relative === path.join(root, "bin/cli.mjs"))) {
        resolved = path.resolve(path.dirname(file), specifier);
        if (!existsSync(resolved)) continue;
      } else {
        try {
          resolved = !local && ["require-call", "require-resolve"].includes(imported.kind)
            ? createRequire(file).resolve(specifier)
            : Bun.resolveSync(specifier, path.dirname(file));
        }
        catch { throw new Error(`packaged import missing: ${relative} -> ${specifier}`); }
      }
      const next = path.relative(packageRoot, resolved);
      if (!next.startsWith(`..${path.sep}`) && !path.isAbsolute(next)
        && !next.split(path.sep).includes("node_modules") && /\.(?:[cm]?js|tsx?)$/.test(next)) pending.push(next);
    }
  }
  return visited.size;
}

// An intact host bundle can still lack the maintenance dispatch. Exercise the
// installed entry with a disposable freelist before launching any services.
export async function smokeJournalVacuum(bun, packageRoot, env) {
  const { Database } = await import("bun:sqlite");
  const work = await mkdtemp(path.join(env.TMPDIR, "vacuum-"));
  try {
    const journal = path.join(work, "events.sqlite");
    const db = new Database(journal);
    try {
      db.exec(`
        CREATE TABLE journal_meta (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE discarded (payload BLOB);
        INSERT INTO discarded VALUES (zeroblob(1024 * 1024));
        DROP TABLE discarded;
      `);
    } finally {
      db.close();
    }
    const before = (await stat(journal)).size;
    await command(bun, ["run", path.join(packageRoot, "dist/runtime-host.mjs"), "--journal-vacuum", journal], {
      cwd: work, env: { ...env, LLV_STATE_DIR: work, LLV_VIEWER_PORT: "0" }, timeout: 5_000,
    });
    const after = (await stat(journal)).size;
    if (after >= before) throw new Error("packaged journal vacuum did not reclaim space");
    return { before, after };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

// Exercise the stdio launcher selected by the real spawned-agent resolver.
// Keep stdin open until tools/list answers: EOF starts the launcher's drain.
export async function smokeMcp(command, args, options, timeoutMs = startupTimeoutMs) {
  const child = spawn(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-outputLimitBytes); });
  const lines = createInterface({ input: child.stdout });
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      let initialized = false;
      const fail = detail => reject(new Error(`MCP smoke ${detail}${stderr ? `: ${stderr}` : ""}`));
      child.once("error", error => fail(error.message));
      child.once("exit", (code, signal) => fail(`exited before tools/list (${signal ?? code})`));
      child.stdin.on("error", error => fail(error.message));
      timer = setTimeout(() => fail("timed out waiting for tools/list"), timeoutMs);
      const send = message => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
      lines.on("line", line => {
        let message;
        try { message = JSON.parse(line); } catch { fail("received non-JSON stdout"); return; }
        if (message.id !== 1 && message.id !== 2) return;
        if (message.error) { fail(`request ${message.id} failed: ${JSON.stringify(message.error)}`); return; }
        if (message.id === 1) {
          if (initialized) { fail("received duplicate initialize result"); return; }
          if (!message.result?.serverInfo || !message.result?.protocolVersion) { fail("received invalid initialize result"); return; }
          initialized = true;
          send({ method: "notifications/initialized" });
          send({ id: 2, method: "tools/list", params: {} });
        } else {
          if (!initialized) { fail("received tools/list before initialize"); return; }
          const tools = message.result?.tools;
          if (!Array.isArray(tools) || !tools.length || tools.some(tool => typeof tool.name !== "string" || !tool.name)) {
            fail("tools/list returned no valid tools"); return;
          }
          resolve(tools.length);
        }
      });
      send({ id: 1, method: "initialize", params: {
        protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "package-smoke", version: "1.0.0" },
      } });
    });
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin.end();
    await stop(child, 2_000, 5_000);
  }
}

async function smokeGate(bun, packageRoot, env) {
  const cwd = path.join(packageRoot, "dist/standalone");
  const gateEnv = { ...env, LLV_GATE_LOCK_DIR: path.join(env.TMPDIR, "gate locks"), LLV_GATE_RUNNER: "off",
    DELEGATUS_AGENT_CPU: "off", DELEGATUS_CPU_PRESSURE: "off" };
  const entry = JSON.parse(await command(bun, ["-e", `
    const { installedGateAdmissionEnv, resolveSignalTooling } = await import(process.argv[1]);
    const { agentForgeDir } = await import(process.argv[2]);
    console.log(JSON.stringify({ gate: resolveSignalTooling().gate, launcher: installedGateAdmissionEnv(), forge: agentForgeDir(process.env) }));
  `, path.join(root, "src/lib/runtime/agentSignalSandbox.ts"), path.join(root, "src/lib/git/agentForgeCredentials.ts")], { cwd, env: gateEnv }));
  const helper = "forge-app-token.mjs";
  assert((await readFile(path.join(entry.forge, helper))).equals(await readFile(path.join(cwd, "dist/gate", helper))));
  if (path.basename(path.dirname(entry.gate)) !== "gate") throw new Error("Installed launcher selected checkout tooling");
  if (process.platform === "linux" && !entry.launcher.LLV_GATE_BUN) throw new Error("Missing agent admission launcher");
  const gate = path.join(packageRoot, "dist/gate/gate-slot.sh");
  const routes = [
    [gate, {}],
    [path.join(cwd, "scripts/gate-slot.sh"), {}],
    [gate, entry.launcher],
    [entry.gate, entry.launcher],
  ];
  if (process.platform === "linux") {
    // Reproduce the traced scripts selected by 2.9.0. Its launcher pins
    // this incomplete helper even when the agent switches to a new gate.
    const launcherSource = process.env.LLV_PREVIOUS_RELEASE || root;
    const old = path.join(env.TMPDIR, "previous install", "dist/standalone");
    await mkdir(path.join(old, "scripts"), { recursive: true });
    await mkdir(path.join(old, "bin"));
    for (const name of ["package.json", "bin/cli.mjs", "bin/agent-signal-sandbox.py"]) {
      await copyFile(path.join(packageRoot, name), path.join(old, name));
    }
    const { gateToolingFiles } = await import("../src/lib/runtime/gateTooling.ts");
    for (const name of [...gateToolingFiles, "cpu-admission-lock.ts"]) await copyFile(path.join(launcherSource, "scripts", name), path.join(old, "scripts", name));
    const inherited = JSON.parse(await command(bun, ["-e", `
      const { installedGateAdmissionEnv } = await import(process.argv[1]);
      console.log(JSON.stringify(installedGateAdmissionEnv()));
    `, path.join(launcherSource, "src/lib/runtime/agentSignalSandbox.ts")], { cwd: old, env: gateEnv }));
    assert(inherited.LLV_GATE_BUN);
    await assert.rejects(command(inherited.LLV_GATE_BUN, [path.join(cwd, "dist/gate/cpu-admission.ts"), "--wait"],
      { cwd, env: gateEnv }), /cpuPriority/);
    routes.push([gate, inherited], [entry.gate, inherited]);
  }
  for (const [file, extra] of routes) {
    for (const args of [["--help"], ["--", "true"]]) {
      await command("bash", [file, ...args], { cwd, env: { ...gateEnv, ...extra } });
    }
  }
  console.log("npm package smoke: gate help and no-op passed directly and via fresh and inherited agent admission.");
}

async function smokeBrokenWorker(bun, packageRoot, env) {
  const worker = path.join(packageRoot, "dist/standalone/.next/server/mcp-task-worker.js");
  const saved = path.join(env.TMPDIR, "worker.js");
  const manifest = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));
  const port = await availablePort();
  const cli = path.join(packageRoot, "bin/cli.mjs");
  const report = JSON.parse(await command(bun, [cli, "doctor", "--json", "--port", String(port)], {
    cwd: env.HOME, env: { ...env, PATH: env.TMPDIR }, expectedExit: 1,
  }));
  assert(report.capabilities.some(row => row.id === "worker.mcp" && row.state === "available"));
  assert(report.capabilities.some(row => row.id === "update.node" && row.reason === "NODE_MISSING"));
  let child;
  await rename(worker, saved);
  try {
    await writeFile(worker, 'import "./missing-worker-dependency.js";');
    const opener = path.join(env.TMPDIR, process.platform === "darwin" ? "open" : "xdg-open");
    const opened = path.join(env.TMPDIR, "opened");
    await writeFile(opener, '#!/bin/sh\nprintf "%s" "$1" > "$TMPDIR/opened"\n', { mode: 0o700 });
    const origin = "http://127.0.0.1:" + port;
    const signal = AbortSignal.timeout(startupTimeoutMs);
    let output = "";
    child = Bun.spawn([path.join(packageRoot, "../.bin/delegatus"), "--port", String(port)], {
      cwd: env.HOME, env: { ...env, PATH: env.TMPDIR + path.delimiter + env.PATH, LLV_LANG: "en" },
      terminal: { data(_, chunk) { output = (output + Buffer.from(chunk).toString()).slice(-8192); } },
    });
    while (!existsSync(opened) && !signal.aborted && child.exitCode == null && child.signalCode == null) await delay(100);
    if (!existsSync(opened)) throw new Error("Installed CLI did not open worker repair: " + scrubOutput(output, path.dirname(env.TMPDIR)));
    assert.equal(await readFile(opened, "utf8"), origin + "/");
    assert.match(output, /MCP task worker.*bun add -g/);
    const { installId } = cliRuntimeHostConfig(packageRoot, { env });
    const record = JSON.parse(await readFile(path.join(env.LLV_STATE_DIR, "self-update", `launcher-${installId}.json`), "utf8"));
    assert.equal(record.web.state, "failed");
    assert.equal(record.launcher.state, "failed");
    const response = await fetch(origin + "/api/ready?revision=" + manifest.gitHead, { signal });
    await response?.body?.cancel();
    if (response?.status !== 503) throw new Error("Broken MCP task worker readiness returned " + response?.status);
    for (const lang of ["en", "uk"]) {
      const page = await fetch(origin, { headers: { "accept-language": lang }, signal });
      if (page.status !== 503) throw new Error("Broken MCP task worker needs a repair page");
      const doctor = await command(bun, [cli, "doctor", "--port", String(port)],
        { env: { ...env, LLV_LANG: lang }, cwd: env.HOME, expectedExit: 1 });
      for (const message of [await page.text(), doctor]) {
        if (!message.includes("MCP") || !message.includes("bun add -g") || !message.includes(lang === "uk" ? "завдань" : "task worker")) {
          throw new Error("The repair for a broken MCP worker is missing in " + lang);
        }
      }
    }
    console.log("npm package smoke: broken MCP task worker refused readiness, page and doctor supplied repairs in en and uk.");
  } finally {
    if (child) {
      if (child.exitCode == null && child.signalCode == null) child.kill("SIGTERM");
      const forced = setTimeout(() => child.kill("SIGKILL"), 15000);
      try { await child.exited; }
      finally { clearTimeout(forced); child.terminal.close(); }
    }
    await rename(saved, worker);
  }
}

// This check runs before publishing the exact tarball. The downloading
// installation applies its own ceiling before it can run any incoming code.
export function checkUpdateSize(size, archiveLimit) {
  if (size > 64 * 1024 * 1024) throw new Error("Archive exceeds the 2.9.0 updater limit of 64 MiB");
  if (size * 1.25 > archiveLimit) throw new Error("Less than 25% update archive headroom");
}

async function smokeUpdate(tarball, packageRoot, env) {
  const { archiveLimit, downloadArchive, requireUpdateNode } = await import(pathToFileURL(path.join(packageRoot, "bin/package-update.mjs")).href);
  const size = (await stat(tarball)).size;
  checkUpdateSize(size, archiveLimit);
  const file = path.join(env.TMPDIR, "update.tgz");
  const archive = Bun.file(tarball);
  const digest = await downloadArchive(new Response(archive), file);
  const hash = new Bun.CryptoHasher("sha512");
  for await (const chunk of archive.stream()) hash.update(chunk);
  if (!digest.equals(hash.digest()) || (await stat(file)).size !== size) throw new Error("Update archive mismatch");
  await rm(file);
  await assert.rejects(downloadArchive(new Response("x", { headers: { "content-length": String(2 ** 32) } }), file), /size limit/);
  if (existsSync(file)) throw new Error("Oversized update left an archive");
  await requireUpdateNode();
  await assert.rejects(requireUpdateNode({ ...env, PATH: env.TMPDIR }), /Node.js.*PATH/);
  // Exercise the production runner with no registry or installer available.
  await command(process.execPath, ["-e", `
    const { PackageRunner } = await import(process.argv[1]);
    let requests = 0;
    const run = new PackageRunner({ releasesDir: process.env.TMPDIR }, process.execPath, {},
      process.env.TMPDIR, () => {}, undefined, async () => { requests++; throw Error("unexpected registry request"); });
    await run.start("a".repeat(40), { version: "1.0.0" });
    if (requests || !/Node.js.*PATH/.test(run.state.steps[0].failure?.text)) throw Error("Missing Node preflight");
  `, path.join(root, "src/lib/selfUpdate/package.ts")], { cwd: root, env: { ...env, PATH: env.TMPDIR } });
  console.log(`npm package smoke: update read ${size} of ${archiveLimit} bytes, refused 4 GiB and missing Node.js.`);
}

async function main() {
  const mcpAssetsOnly = process.argv.includes("--mcp-assets");
  const tarballArgument = process.argv[process.argv.indexOf("--mcp-assets") + 1];
  const suppliedTarball = mcpAssetsOnly && tarballArgument ? path.resolve(tarballArgument) : null;
  if (!suppliedTarball && !existsSync(standaloneServer)) {
    if (mcpAssetsOnly) throw new Error("npm package smoke requires a standalone build; run node scripts/prepack.mjs first.");
    console.log("SKIP npm package smoke: run node scripts/prepack.mjs first.");
    return;
  }

  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "dlg-pack-"));
  let server;
  try {
    const packageDirectory = path.join(tempDirectory, "pack");
    const extractDirectory = path.join(tempDirectory, "Library", "Application Support", "Delegatus");
    const homeDirectory = path.join(tempDirectory, "home");
    const configDirectory = path.join(tempDirectory, "config");
    const stateDirectory = path.join(tempDirectory, "state");
    const runtimeTempDirectory = path.join(tempDirectory, "runtime-tmp");
    const repoDirectory = path.join(tempDirectory, "repo");
    const fakeCodex = path.join(tempDirectory, "bin", "codex");
    await Promise.all([
      mkdir(packageDirectory),
      mkdir(extractDirectory, { recursive: true }),
      mkdir(homeDirectory, { recursive: true }),
      mkdir(configDirectory),
      mkdir(stateDirectory),
      mkdir(runtimeTempDirectory),
      mkdir(repoDirectory),
      mkdir(path.dirname(fakeCodex)),
      mkdir(path.join(homeDirectory, ".codex"), { recursive: true }),
      mkdir(path.join(homeDirectory, ".claude"), { recursive: true }),
    ]);

    const packOutput = suppliedTarball ? "" : await command("npm", [
      "pack",
      "--ignore-scripts",
      "--pack-destination",
      packageDirectory,
      "--silent",
    ], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: homeDirectory,
        npm_config_cache: path.join(tempDirectory, "npm-cache"),
      },
    });
    console.log("npm package smoke: packed current standalone output.");
    const tarballs = suppliedTarball ? [suppliedTarball] : (await readdir(packageDirectory)).filter((name) => name.endsWith(".tgz"));
    if (tarballs.length !== 1) throw new Error(`npm pack produced ${tarballs.length} tarballs: ${packOutput}`);
    const tarball = suppliedTarball ?? path.join(packageDirectory, tarballs[0]);
    await command("npm", ["install", "--prefix", extractDirectory, "--ignore-scripts", "--no-audit", "--no-fund", tarball], {
      env: { PATH: process.env.PATH, HOME: homeDirectory, npm_config_cache: path.join(tempDirectory, "npm-cache") },
      timeout: 180_000,
    });
    const extractedPackage = path.join(extractDirectory, "node_modules", "delegatus-cli");
    if (existsSync(path.join(extractedPackage, "src"))) throw new Error("packed package unexpectedly contains src/");
    const runtimePath = pathWithoutBunContainer(process.env.PATH);
    if (!runtimePath) throw new Error("smoke PATH is empty after removing bun-container");
    const bunRuntime = process.versions.bun ? process.execPath : (process.env.LLV_BUN_EXECUTABLE || "bun");
    const nodeRuntime = process.env.LLV_NODE_EXECUTABLE || "node";
    await writeFile(fakeCodex, fakeCodexSource());
    await chmod(fakeCodex, 0o700);
    await command("git", ["init", "-b", "main"], { cwd: repoDirectory, env: { PATH: runtimePath, HOME: homeDirectory } });
    await command("git", [
      "-c", "user.name=Package Smoke",
      "-c", "user.email=noreply",
      "commit", "--allow-empty", "-m", "package smoke baseline",
    ], { cwd: repoDirectory, env: { PATH: runtimePath, HOME: homeDirectory } });
    const baseRef = await command("git", ["rev-parse", "HEAD"], { cwd: repoDirectory, env: { PATH: runtimePath, HOME: homeDirectory } });
    const port = await availablePort();
    const runtimeEnvironment = {
      PATH: runtimePath,
      HOME: homeDirectory,
      XDG_CONFIG_HOME: configDirectory,
      LLV_STATE_DIR: stateDirectory,
      LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1",
      LLV_BUN_EXECUTABLE: bunRuntime,
      LLV_CODEX_BINARY: fakeCodex,
      LLV_CODEX_HOME: path.join(homeDirectory, ".codex"),
      LLV_CLAUDE_HOME: path.join(homeDirectory, ".claude"),
      TMPDIR: runtimeTempDirectory,
      NODE_ENV: "production",
    };
    const standalone = path.join(extractedPackage, "dist", "standalone");
    const moduleCount = await auditPackagedEntryImports(extractedPackage);
    console.log(`npm package smoke: ${moduleCount} packaged entry modules have resolvable imports.`);
    const privacy = await command(bunRuntime, ["scripts/privacy-publication-gate.ts", "--require-known-values", "--paths", "package.json"],
      { cwd: standalone, env: runtimeEnvironment });
    assert.equal(privacy, "PRIVACY GATE: PASS");
    await smokeGate(bunRuntime, extractedPackage, runtimeEnvironment);
    await smokeUpdate(tarball, extractedPackage, runtimeEnvironment);
    await smokeBrokenWorker(bunRuntime, extractedPackage, runtimeEnvironment);
    const assetCount = await auditStandaloneAssets(root, extractedPackage);
    console.log(`npm package smoke: ${assetCount} standalone runtime assets match their inputs.`);
    const vacuum = await smokeJournalVacuum(bunRuntime, extractedPackage, runtimeEnvironment);
    console.log(`npm package smoke: journal vacuum reduced ${vacuum.before} bytes to ${vacuum.after}.`);
    const entry = JSON.parse(await command(bunRuntime, ["-e", `
      const { viewerMcpServerEntry } = await import(process.argv[1]);
      console.log(JSON.stringify(viewerMcpServerEntry(process.argv[2], process.env)));
    `, path.join(root, "src/lib/agent/spawnPolicy.ts"), standalone], { cwd: root, env: runtimeEnvironment }));
    const toolCount = await smokeMcp(bunRuntime, entry.args, { cwd: standalone, env: { ...runtimeEnvironment, ...entry.env } });
    console.log(`npm package smoke: spawned-agent stdio initialize + tools/list returned ${toolCount} tools.`);
    let output = "";
    const collect = (chunk) => {
      output = `${output}${chunk}`;
      if (Buffer.byteLength(output) > outputLimitBytes) {
        output = Buffer.from(output).subarray(-outputLimitBytes).toString("utf8");
      }
    };
    server = spawn(nodeRuntime, ["dist/standalone/server.js"], {
      cwd: extractedPackage,
      detached: true,
      env: {
        ...runtimeEnvironment,
        HOSTNAME: "127.0.0.1",
        LLV_STRUCTURED_HOSTS: "off",
        PORT: String(port),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.stdout.on("data", collect);
    server.stderr.on("data", collect);
    server.once("error", collect);

    const safeOutput = () => scrubOutput(output, tempDirectory);
    await waitForOk(port, "/api/files", server, safeOutput);
    console.log("npm package smoke: /api/files returned 200.");
    const { gitHead } = JSON.parse(await readFile(path.join(extractedPackage, "package.json"), "utf8"));
    if (gitHead) await waitForOk(port, "/api/ready?revision=" + gitHead, server, safeOutput);
    const report = path.join(stateDirectory, "evidence", "agents", "package-smoke", "report.html");
    const heading = "<h1>Packaged evidence report</h1>";
    await mkdir(path.dirname(report), { recursive: true });
    await writeFile(report, `${heading}<script>document.body.remove()</script>`);
    const metadata = await jsonRequest(port, `/api/artifact?${new URLSearchParams({ mode: "meta", path: report })}`);
    if (metadata.status !== 200 || !metadata.body?.frameOnly || !metadata.body?.frame?.startsWith("/api/artifact/frame/")) {
      throw new Error(`packed evidence report metadata failed with HTTP ${metadata.status}`);
    }
    const frame = await fetch(new URL(metadata.body.frame, `http://127.0.0.1:${port}`), {
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    const reportBody = await frame.text();
    if (frame.status !== 200 || !reportBody.includes(heading) || reportBody.includes("<script")) {
      throw new Error(`packed evidence report frame failed with HTTP ${frame.status}: ${safeOutput()}`);
    }
    console.log(`npm package smoke: evidence metadata and frame returned HTTP ${metadata.status}/${frame.status}; body contained ${heading}.`);
    const cue = await probe(port, "/audio/cues/tool-tick-1.mp3");
    if (cue.status !== 200 || !(cue.bytes > 0) || cue.bytes !== Number(cue.headers["content-length"]) || !String(cue.headers["content-type"]).startsWith("audio/")) {
      throw new Error(`packed audio cue failed: status ${cue.status}, type ${cue.headers["content-type"]}`);
    }
    console.log("npm package smoke: /audio/cues/tool-tick-1.mp3 returned audio bytes.");
    const { serveProvisioningFixture } = await import("./verify-provisioning-release.mjs");
    const provisioned = await serveProvisioningFixture({ root: standalone, bun: bunRuntime, standalone: true, temporaryRoot: tempDirectory });
    console.log(`npm package smoke: ${provisioned.workerEntry} emitted ready and consumed its verified graph under ${provisioned.runtime}.`);
    if (mcpAssetsOnly) return;
    const resourceResponse = await waitForOk(port, "/api/resources", server, safeOutput);
    assertHealthyResourceDiagnostic(resourceResponse.headers["x-llv-resource-phases"]);
    console.log("npm package smoke: /api/resources returned a healthy worker diagnostic; observing worker health.");
    const observationDeadline = Date.now() + observationMs;
    while (Date.now() < observationDeadline) {
      if (server.exitCode !== null || server.signalCode !== null) {
        throw new Error(`standalone server exited during smoke observation: ${safeOutput()}`);
      }
      const failure = workerFailure(safeOutput());
      if (failure) throw new Error(`worker failure during smoke observation: ${failure}`);
      await delay(250);
    }
    await stop(server);
    server = undefined;

    output = "";
    const cliPort = await availablePort();
    server = spawn(bunRuntime, [
      "--bun",
      "bin/cli.mjs",
      "--no-open",
      "--hostname",
      "127.0.0.1",
      "--port",
      String(cliPort),
    ], {
      cwd: extractedPackage,
      detached: true,
      env: runtimeEnvironment,
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.stdout.on("data", collect);
    server.stderr.on("data", collect);
    server.once("error", collect);
    await waitForOk(cliPort, "/api/files", server, safeOutput);
    const cliFailure = workerFailure(safeOutput());
    if (cliFailure) throw new Error(`worker failure during CLI smoke: ${cliFailure}`);
    const socketPath = cliRuntimeHostConfig(extractedPackage, {
      env: runtimeEnvironment,
      home: homeDirectory,
    }).socketPath;
    const firstRuntimeHost = await waitForRuntimeHostIdentity(socketPath, server, safeOutput);
    if (firstRuntimeHost.pid === process.pid || firstRuntimeHost.pid === server.pid) {
      throw new Error("runtime host fence points at the smoke runner or Viewer process");
    }
    const restartRequestedAt = Date.now();
    if (!signalRuntimeHost(firstRuntimeHost, "SIGTERM")) throw new Error("runtime host restart lost its recorded identity");
    const restartedRuntimeHost = await waitForRuntimeHostIdentity(socketPath, server, safeOutput, firstRuntimeHost.pid);
    if (restartedRuntimeHost.pid === firstRuntimeHost.pid) throw new Error("runtime host supervisor reused a dead process id");
    await waitForStructuredStartup(cliPort, restartRequestedAt, server, safeOutput);
    console.log("npm package smoke: CLI runtime host restarted with a new supervised generation.");
    await runPipelineSmoke(cliPort, repoDirectory, baseRef, server, safeOutput);
    await stopCliAndVerifyHost(server, restartedRuntimeHost, safeOutput);
    console.log("npm package smoke passed: direct and CLI launches stayed healthy; the packed structured pipeline completed; Ctrl-C stopped its host.");
  } finally {
    if (server) await stop(server);
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
