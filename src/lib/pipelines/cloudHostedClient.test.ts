import { expect, jest, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import type WebSocket from "ws";
import { signInMemory } from "./cloudSignIns";
import { CLOUD_CONNECT_MAX_WAITS, DIFF_CHUNK_BYTES, createHostedCloudStageClient, CloudSubmissionNotStartedError, CodexSignedOutError, CodexSignInUnnamedError, hostedCloudDependencies, hostedCloudPrincipal, type HostedCloudDependencies } from "./cloudHostedClient";
import { HostedLoginChanged, HostedRateLimit, HostedReplyTooLarge, HostedRpcRefusal, HostedSignedOut, HostedSubmitterUnknown } from "./cloudHostedErrors";
import { createCloudTranscriptReader } from "./cloudTranscript";
import type { Pipeline } from "./types";
import type { CloudTaskAccess, CloudStageClient } from "./cloudStage";
import { CLOUD_SAVE_COMMAND_MS, CLOUD_STAGE_TIMEOUT_MS } from "./cloudStage";
import { RoleMemoryRefusal } from "@/lib/memory/roleStore";
import { deadlineChild, deadlineReport, heldCloudAcknowledgement, superviseCloudDeadline } from "./fixtures/cloudDeadline";

type Frame = { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };
const model = "gpt-6.1-sol", environmentId = "asenvcfg_fixture", headSha = "a".repeat(40);
const environment = { environmentId: "ccarenv_fixture", environmentConfigId: environmentId, cwd: "/workspace/project" };
const thread = { id: "00000000-0000-0000-0000-000000000000", ephemeral: false, environments: [environment] };
const turn = { id: "turn-fixture", model, status: "completed" };
const account = { engine: "codex" as const, accountId: "fixture", kind: "managed" as const, home: "fixture", transcriptRoot: "fixture", env: { NODE_ENV: "test" as const } };

function fixture(overrides: Partial<HostedCloudDependencies> = {}) {
  const frames: Frame[] = [], sockets: FakeSocket[] = [], fetches: { url: string; options?: RequestInit }[] = [];
  let handle: (frame: Frame, socket: FakeSocket) => unknown = frame => {
    switch (frame.method) {
      case "initialize": return {};
      case "thread/start": return { model, thread };
      case "turn/start": return { turn };
      case "command/exec": return { exitCode: 0, stdout: headSha + "\n", stderr: "" };
      case "thread/read": return { model, thread };
      case "thread/turns/list": return { data: [turn], nextCursor: null };
      case "thread/items/list": return { data: [{ turnId: turn.id, item: { type: "agentMessage", text: 'Verdict: pass\n```json\n{"status":"pass","findings":[]}\n```' } }], nextCursor: null };
      default: return {};
    }
  };
  class FakeSocket extends EventEmitter {
    readyState = 1;
    send(value: string, done?: (error?: Error) => void) {
      const frame = JSON.parse(value) as Frame; frames.push(frame); done?.();
      if (frame.id !== undefined && frame.method) queueMicrotask(() => {
        try {
          const result = handle(frame, this);
          if (result !== undefined) this.receive({ id: frame.id, result });
        } catch { this.receive({ id: frame.id, error: { code: -32602, message: "fixture-auth" } }); }
      });
    }
    receive(frame: Frame) { this.emit("message", Buffer.from(JSON.stringify(frame))); }
    terminate() { this.readyState = 3; this.emit("close"); }
  }
  const abort = new AbortController();
  let current = true, authCalls = 0;
  const client = createHostedCloudStageClient({
    authenticate: async () => { authCalls++; return { token: "fixture-auth", account: "fixture-routing" }; },
    socket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket as unknown as WebSocket; },
    fetch: (async (url: string | URL | Request, options?: RequestInit) => {
      fetches.push({ url: String(url), options });
      return Response.json({ id: environmentId, repositories: [{ mount_path: environment.cwd }] });
    }),
    uuid: () => "command-fixture",
    ...overrides,
  });
  const access: CloudTaskAccess = { taskId: thread.id, thread: { threadId: thread.id, turnId: turn.id,
    hosted: { environmentId: environment.environmentId, cwd: environment.cwd, model } },
    environmentId, branch: "pipeline/fixture", headSha, account, signal: abort.signal,
    assertCurrent: () => { if (!current) throw new Error("lane moved"); } };
  const input: Parameters<CloudStageClient["submit"]>[0] = { ...access, prompt: "Review the lane", model, reasoningEffort: "xhigh", allowProviderModelFallback: false };
  const original = handle;
  return { client, access, input, frames, fetches, sockets, abort, original,
    authCalls: () => authCalls, supersede: () => { current = false; },
    current: () => handle,
    respond: (fn: typeof handle) => { handle = fn; } };
}

test("a principal change after environment preparation refuses before thread or turn submission", async () => {
  const f = fixture();
  const error = await f.client.submit({ ...f.input, environmentPrincipal: "f".repeat(64) }).catch(error => error);
  expect(error).toBeInstanceOf(CloudSubmissionNotStartedError);
  expect(error.message).toContain("account identity changed");
  expect(f.frames.some(frame => frame.method === "thread/start" || frame.method === "turn/start")).toBe(false);
});

test.each(["ready", "repository-changed", "ref-changed", "metadata-refused"])("submission revalidates prepared scope despite an existing mount: %s", async outcome => {
  let metadataReads = 0;
  const f = fixture({ fetch: async url => {
    if (url.includes("/environment-configs/")) return Response.json({ id: environmentId,
      repositories: [{ repository_id: "repository-fixture", ref: outcome === "ref-changed" ? "other" : "refs/heads/main", mount_path: environment.cwd }] });
    metadataReads++;
    if (outcome === "metadata-refused") return new Response(null, { status: 403 });
    return Response.json({ repository_full_name: outcome === "repository-changed" ? "other/project" : "Fixture/Project" });
  } });
  const input = { ...f.input, environmentScope: { repository: "fixture/project", ref: "main" } };
  if (outcome === "ready") {
    await f.client.submit(input);
    expect(f.frames.some(frame => frame.method === "turn/start")).toBe(true);
  } else {
    const error = await f.client.submit(input).catch(error => error);
    expect(error).toBeInstanceOf(CloudSubmissionNotStartedError);
    expect(["cloud-limit", "account-limit"]).toContain(error.category);
    expect(f.frames.some(frame => frame.method === "thread/start" || frame.method === "turn/start")).toBe(false);
  }
  expect(metadataReads).toBe(outcome === "ref-changed" ? 0 : 1);
});

test("a configuration disappearing after preparation remains a confirmed pre-turn fallback cause", async () => {
  const f = fixture({ fetch: async () => Response.json({}, { status: 404 }) });
  const error = await f.client.submit(f.input).catch(error => error);
  expect(error).toBeInstanceOf(CloudSubmissionNotStartedError);
  expect(error.category).toBe("cloud-limit");
  expect(f.frames.some(frame => frame.method === "thread/start" || frame.method === "turn/start")).toBe(false);
});

test.each([200, 403, 404] as const)("account catalog admission handles HTTP %i before any Cloud work", async status => {
  const f = fixture({ fetch: async () => status === 200 ? Response.json({ id: environmentId, repositories: [{ mount_path: environment.cwd }] }) : new Response(null, { status }) });
  expect(await f.client.hasEnvironment(f.access)).toBe(status === 200);
  expect(f.frames).toHaveLength(0);
  expect(f.sockets).toHaveLength(0);
  expect(f.authCalls()).toBe(1);
});

test.each(["initialize", "turn/start"])("a lost %s reply preserves whether any model turn could have started", async seam => {
  const f = fixture();
  f.respond((frame, socket) => {
    if (frame.method === seam) { socket.terminate(); return undefined; }
    return f.original(frame, socket);
  });
  const error = await f.client.submit(f.input).catch(error => error);
  expect(error.category).toBe("unavailable");
  expect(error instanceof CloudSubmissionNotStartedError).toBe(seam === "initialize");
  expect(f.frames.filter(frame => frame.method === "turn/start")).toHaveLength(seam === "initialize" ? 0 : 1);
  expect(f.sockets.every(socket => socket.readyState === 3)).toBe(true);
});

test("account catalog admission keeps an unavailable cause and refuses withdrawal during authentication", async () => {
  const unavailable = fixture({ fetch: async () => { throw Object.assign(new Error("private diagnostic"), { code: "ECONNRESET" }); } });
  const error = await unavailable.client.hasEnvironment(unavailable.access).catch(error => error);
  expect(error.category).toBe("unavailable");
  expect(error.message).not.toContain("private diagnostic");
  const withdrawn = fixture({ authenticate: async () => { withdrawn.supersede(); return { token: "fixture-auth" }; } });
  await expect(withdrawn.client.hasEnvironment(withdrawn.access)).rejects.toThrow("lane moved");
  expect(withdrawn.fetches).toHaveLength(0);
});

test("hosted launch pins model, effort, permissions, ASB configuration and published branch before the work turn", async () => {
  const f = fixture();
  const receipt = await f.client.submit(f.input);
  expect(receipt).toEqual({ taskId: thread.id, taskUrl: `codex://threads/${thread.id}?hostId=durable`, thread: f.access.thread });
  expect(f.fetches[0]!.url).toEndWith(`/v1/environment-configs/${environmentId}`);
  expect(f.fetches[0]!.options?.redirect).toBe("error");
  expect(f.frames.filter(frame => frame.method).map(frame => frame.method)).toEqual(["initialize", "initialized", "thread/start", "command/exec", "turn/start"]);
  expect(f.frames.find(frame => frame.method === "thread/start")!.params).toMatchObject({ model, allowProviderModelFallback: false,
    ephemeral: false, sandbox: "danger-full-access", approvalPolicy: "never", deferredEnvironment: true,
    config: { "skills.include_instructions": false, model_reasoning_effort: "xhigh" }, environments: [{ environmentConfigId: environmentId, cwd: environment.cwd }] });
  expect(f.frames.find(frame => frame.method === "command/exec")!.params).toMatchObject({ environmentId: environment.environmentId, processId: "command-fixture", outputBytesCap: 8192 });
  expect(String((f.frames.find(frame => frame.method === "command/exec")!.params!.command as string[])[2])).toContain("'refs/heads/pipeline/fixture'");
  expect(f.frames.find(frame => frame.method === "turn/start")!.params).toMatchObject({ threadId: thread.id, model,
    allowProviderModelFallback: false, effort: "xhigh", approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" },
    input: [{ type: "text", text: f.input.prompt, text_elements: [] }] });
  expect(f.sockets.every(socket => socket.readyState === 3)).toBe(true);
});

test.each(["default", "priority", "ultrafast"])("hosted submission refuses explicit %s tiers before authentication or remote I/O", async serviceTier => {
  const f = fixture();
  await expect(f.client.submit({ ...f.input, serviceTier })).rejects.toThrow("service tier unsupported");
  expect(f.authCalls()).toBe(0);
  expect(f.sockets).toHaveLength(0);
  expect(f.fetches).toHaveLength(0);
  expect(f.frames).toHaveLength(0);
});

test.each(["model", "environment", "head", "rpc", "disconnect"])("launch refuses %s mismatch without starting work or replaying a mutation", async failure => {
  const f = fixture();
  f.respond((frame, socket) => {
    if (frame.method === "thread/start") {
      if (failure === "model") return { model: "other-model", thread };
      if (failure === "environment") return { model, thread: { ...thread, environments: [{ ...environment, environmentConfigId: "asenvcfg_other" }] } };
      if (failure === "rpc") throw new Error("fixture-auth");
      if (failure === "disconnect") { socket.terminate(); return undefined; }
    }
    if (failure === "head" && frame.method === "command/exec") return { exitCode: 0, stdout: "b".repeat(40), stderr: "" };
    return f.original(frame, socket);
  });
  const error = await f.client.submit(f.input).then(() => "unexpected success", error => error.message);
  expect(error).toStartWith("Codex Cloud "); expect(error).not.toContain("fixture-auth");
  expect(f.frames.filter(frame => frame.method === "thread/start")).toHaveLength(1);
  expect(f.frames.filter(frame => frame.method === "turn/start")).toHaveLength(0);
});

const providerText = "refused for Bearer fixture-auth (fixture-routing) at https://provider.example/trace?id=1";
test.each([
  { name: "observed unknown checkout refusal", method: "command/exec", error: { code: -32600, message: providerText, data: { codexErrorInfo: "providerRefusalFixture" } },
    category: "cloud-limit", summary: "(command/exec, code providerRefusalFixture, rpc -32600, category unknown)" },
  { name: "unknown refusal without provider data", method: "command/exec", error: { code: -32603, message: providerText },
    category: "cloud-limit", summary: "(command/exec, code -32603, category unknown)" },
  { name: "bad request outside the stage configuration", method: "command/exec", error: { code: -32600, message: providerText, data: { codexErrorInfo: "badRequest" } },
    category: "cloud-limit", summary: "(command/exec, code badRequest, rpc -32600, category unknown)" },
  { name: "account limit", method: "command/exec", error: { code: -32000, message: providerText, data: { codexErrorInfo: "usageLimitExceeded" } },
    category: "account-limit", summary: "(command/exec, code usageLimitExceeded, rpc -32000, category account-limit)" },
  { name: "stage configuration refusal", method: "thread/start", error: { code: -32600, message: providerText, data: { codexErrorInfo: "badRequest" } },
    category: "invalid", summary: "(thread/start, code badRequest, rpc -32600, category configuration)" },
])("a pre-model $name keeps its scrubbed provider code and routing category", async ({ method, error, category, summary }) => {
  const f = fixture();
  f.respond((frame, socket) => {
    if (frame.method === method) { socket.receive({ id: frame.id, error }); return undefined; }
    return f.original(frame, socket);
  });
  const refused = await f.client.submit(f.input).catch(error => error);
  expect(refused).toBeInstanceOf(CloudSubmissionNotStartedError);
  expect(refused.category).toBe(category);
  expect(refused.message).toStartWith(`Codex Cloud RPC refused ${summary}: refused for `);
  expect(refused.message).not.toContain("fixture-auth");
  expect(refused.message).not.toContain("fixture-routing");
  expect(refused.message).not.toContain("provider.example");
  expect(f.frames.filter(frame => frame.method === "command/exec")).toHaveLength(method === "command/exec" ? 1 : 0);
  expect(f.frames.filter(frame => frame.method === "turn/start")).toHaveLength(0);
  expect(f.sockets.every(socket => socket.readyState === 3)).toBe(true);
});

test("an opaque provider body is not recorded as the refusal message", async () => {
  const f = fixture();
  f.respond((frame, socket) => {
    if (frame.method === "command/exec") { socket.receive({ id: frame.id, error: { code: -32600, message: JSON.stringify({ headers: "fixture-auth" }) } }); return undefined; }
    return f.original(frame, socket);
  });
  const refused = await f.client.submit(f.input).catch(error => error);
  expect(refused.message).toBe("Codex Cloud RPC refused (command/exec, code -32600, category unknown)");
});

const privateDiagnostics = [
  'upstream refused: <!DOCTYPE html><html><body>private-body-marker</body></html>',
  'upstream refused: <body data-route="private-header-marker">private-body-marker</body>',
  'upstream refused: <?xml version="1.0"?><error>private-body-marker</error>',
  'upstream refused: <error xmlns="urn:fixture">private-body-marker</error>',
  'upstream refused: <!-- private-body-marker -->',
  'upstream refused: <![CDATA[private-body-marker]]>',
  'upstream refused: <error private-body-marker',
  'upstream refused: <body>' + "x".repeat(66_000) + 'private-body-marker</body>',
  'upstream refused: {"headers":{"x-fixture-route":"private-header-marker"},"payload":"private-body-marker"}',
  'upstream refused: [{"payload":"private-body-marker","route":"private-header-marker"}]',
  'upstream refused\r\nHTTP/1.1 503 Unavailable\r\nX-Fixture-Route: private-header-marker\r\n\r\nprivate-body-marker',
  'upstream refused\nX-Fixture-Route: private-header-marker\n\nprivate-body-marker',
  'upstream refused; headers: X-Fixture-Route: private-header-marker\nprivate-body-marker',
  'upstream refused\nVia: private-header-marker\n\nprivate-body-marker',
  'upstream refused: Via: private-header-marker\nprivate-body-marker',
  'upstream refused:Via: private-header-marker\nprivate-body-marker',
  'upstream refused: {"payload":"' + "x".repeat(66_000) + 'private-body-marker", "route":"private-header-marker"}',
];
test.each(privateDiagnostics.map((message, index) => ({ message, index })))("review privacy: RPC diagnostic $index drops body and headers while keeping its cause", async ({ message }) => {
  const f = fixture();
  f.respond((frame, socket) => {
    if (frame.method === "command/exec") {
      socket.receive({ id: frame.id, error: { code: -32600, message, data: { codexErrorInfo: "providerRefusalFixture" } } });
      return undefined;
    }
    return f.original(frame, socket);
  });
  const refused = await f.client.submit(f.input).catch(error => error);
  expect(refused).toBeInstanceOf(CloudSubmissionNotStartedError);
  expect(refused.category).toBe("cloud-limit");
  expect(refused.message).toBe("Codex Cloud RPC refused (command/exec, code providerRefusalFixture, rpc -32600, category unknown): upstream refused");
  expect(f.frames.some(frame => frame.method === "turn/start")).toBe(false);
});

test.each(privateDiagnostics.map((message, index) => ({ message, index })))("review privacy: preparation diagnostic $index drops body and headers before selecting its tail", async ({ message }) => {
  const f = fixture();
  f.respond((frame, socket) => frame.method === "command/exec" ? { exitCode: 128, stdout: "", stderr: message } : f.original(frame, socket));
  const refused = await f.client.submit(f.input).catch(error => error);
  expect(refused).toBeInstanceOf(CloudSubmissionNotStartedError);
  expect(refused.category).toBe("cloud-limit");
  expect(refused.message).toBe("Codex Cloud lane branch preparation failed (exit 128, category preparation): upstream refused");
  expect(f.frames.some(frame => frame.method === "turn/start")).toBe(false);
});

test("review privacy: terminal turn diagnostics use the same body and header boundary", async () => {
  for (const message of privateDiagnostics) {
    const f = fixture();
    f.respond((frame, socket) => frame.method === "thread/turns/list"
      ? { data: [{ ...turn, status: "failed", error: { code: "provider_error", message } }] } : f.original(frame, socket));
    expect(await f.client.poll(f.access)).toEqual({ state: "failed", error: "Codex Cloud turn failed (provider_error): upstream refused", model });
  }
});

test.each([
  { name: "a failed fetch", stderr: "fatal: could not read Username for 'https://github.com': fixture-auth\nfatal: couldn't find remote ref refs/heads/pipeline/fixture\n",
    tail: "fatal: couldn't find remote ref refs/heads/pipeline/fixture" },
  { name: "long output", stderr: "x".repeat(7000) + "\nfatal: unable to access the origin\n", tail: "fatal: unable to access the origin" },
])("a non-zero branch preparation exit after $name is a Cloud preparation failure with its scrubbed stderr tail", async ({ stderr, tail }) => {
  const f = fixture();
  f.respond((frame, socket) => frame.method === "command/exec" ? { exitCode: 128, stdout: "", stderr } : f.original(frame, socket));
  const refused = await f.client.submit(f.input).catch(error => error);
  expect(refused).toBeInstanceOf(CloudSubmissionNotStartedError);
  expect(refused.category).toBe("cloud-limit");
  expect(refused.message).toStartWith("Codex Cloud lane branch preparation failed (exit 128, category preparation): ");
  expect(refused.message).toEndWith(tail);
  expect(refused.message.length).toBeLessThan(700);
  expect(refused.message).not.toContain("fixture-auth");
  expect(refused.message).not.toContain("github.com");
  expect(f.frames.filter(frame => frame.method === "turn/start")).toHaveLength(0);
});

test("status reads only its recorded turn, ignores foreign activity and makes no permission change", async () => {
  const f = fixture();
  f.respond((frame, socket) => {
    socket.receive({ id: 80, method: "item/commandExecution/requestApproval", params: { threadId: thread.id } });
    socket.receive({ id: 81, method: "item/fileChange/requestApproval", params: { threadId: "foreign" } });
    socket.receive({ method: "model/rerouted", params: { threadId: "foreign" } });
    if (frame.method === "thread/turns/list") return { data: [{ id: "foreign-turn", status: "failed", model: "other-model" }, turn] };
    return f.original(frame, socket);
  });
  expect(await f.client.poll(f.access)).toEqual({ state: "completed", model });
  expect(f.frames.map(frame => frame.method)).toEqual(["initialize", "initialized", "thread/read", "thread/turns/list"]);
});

test.each(["inProgress", "failed", "interrupted", "unknown"])("status maps %s and refuses unknown states", async status => {
  const f = fixture(); f.respond((frame, socket) => frame.method === "thread/turns/list" ? { data: [{ ...turn, status }] } : f.original(frame, socket));
  if (status === "unknown") await expect(f.client.poll(f.access)).rejects.toThrow("turn status unknown");
  else expect((await f.client.poll(f.access)).state).toBe(status === "inProgress" ? "pending" : "failed");
});

test.each([
  { error: { message: "Environment setup failed: missing dependency", code: "environment_setup_failed" },
    diagnostic: "Codex Cloud turn failed (environment_setup_failed): Environment setup failed: missing dependency" },
  { error: { message: "Provider connection failed", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503, body: "fixture-auth" } }, additionalDetails: "fixture-auth" },
    diagnostic: "Codex Cloud turn failed (httpConnectionFailed): Provider connection failed" },
  { error: { message: "Quota exhausted", codexErrorInfo: "usageLimitExceeded" }, diagnostic: "Codex Cloud turn failed (usageLimitExceeded): Quota exhausted" },
  { error: { message: "Setup unavailable", code: "fixture-auth", payload: "fixture-auth" }, diagnostic: "Codex Cloud turn failed: Setup unavailable" },
  { error: { message: JSON.stringify({ headers: "fixture-auth" }) }, diagnostic: "Codex Cloud turn failed" },
])("failed turns retain only sanitized messages and recognized cause codes: $diagnostic", async ({ error, diagnostic }) => {
  const f = fixture();
  f.respond((frame, socket) => frame.method === "thread/turns/list" ? { data: [{ ...turn, status: "failed", error }] } : f.original(frame, socket));
  expect(await f.client.poll(f.access)).toEqual({ state: "failed", error: diagnostic, model });
});

test("cloud failure messages redact credentials and raw payload fields before bounding the diagnostic", async () => {
  const f = fixture();
  const secrets = ["fixture-auth", "fixture-routing", "header-credential", "cookie-credential", "quoted-credential", "url-credential", "inline-credential"];
  const authorization = ["Author", "ization"].join("");
  const bearer = ["Bear", "er"].join("");
  const apiKey = ["api", "key"].join("_");
  const message = ["Environment setup failed: missing dependency; fixture-auth fixture-routing",
    `${authorization}: ${bearer} ${secrets[2]}`, "Cookie: session=cookie-credential",
    `Configuration ${JSON.stringify({ [apiKey]: secrets[4] + '"escaped-tail' })}`, `Provider refused ${authorization}: ${bearer} ${secrets[6]}`,
    "See https://example.com/setup?key=url-credential", "x".repeat(3000), "fixture-auth"].join("\n");
  f.respond((frame, socket) => frame.method === "thread/turns/list" ? { data: [{ ...turn, status: "failed",
    error: { message, code: "environment_setup_failed", additionalDetails: "raw-payload", cause: { headers: "raw-payload" } } }] } : f.original(frame, socket));
  const result = await f.client.poll(f.access);
  expect(result.state).toBe("failed");
  if (result.state !== "failed") throw new Error("expected failure");
  expect(result.error).toStartWith("Codex Cloud turn failed (environment_setup_failed): Environment setup failed: missing dependency;");
  expect(result.error).toContain("[redacted]");
  expect(result.error).toEndWith("[redacted] [redacted]");
  expect(result.error.length).toBeLessThan(1600);
  expect(result.error).not.toMatch(/[\r\n]/);
  for (const secret of [...secrets, "escaped-tail", "raw-payload"]) expect(result.error).not.toContain(secret);
});

test("a long plain Cloud diagnostic stays bounded after credential scrubbing", async () => {
  const f = fixture();
  const message = "Environment setup failed: fixture-auth fixture-routing " + "x".repeat(3000);
  f.respond((frame, socket) => frame.method === "thread/turns/list" ? { data: [{ ...turn, status: "failed",
    error: { message, code: "environment_setup_failed" } }] } : f.original(frame, socket));
  const result = await f.client.poll(f.access);
  if (result.state !== "failed") throw new Error("expected failure");
  expect(result.error).toStartWith("Codex Cloud turn failed (environment_setup_failed): Environment setup failed: [redacted] [redacted]");
  expect(result.error).toEndWith("…");
  expect(result.error.length).toBeLessThan(1600);
  expect(result.error).not.toContain("fixture-auth");
  expect(result.error).not.toContain("fixture-routing");
});

test.each([false, 0, "", [], "fixture-auth", {}, { message: "" }, { message: { headers: "fixture-auth" } }].map(error => ({ error })))("malformed turn errors never confirm failure: $error", async ({ error }) => {
  const f = fixture();
  for (const status of ["inProgress", "completed", "failed", "interrupted", "unknown"]) {
    f.respond((frame, socket) => frame.method === "thread/turns/list" ? { data: [{ ...turn, status, error }] } : f.original(frame, socket));
    await expect(f.client.poll(f.access)).rejects.toThrow("Codex Cloud");
  }
  await expect(f.client.readFinalMessage(f.access)).rejects.toThrow("turn is not completed");
  await expect(f.client.readDiff(f.access)).rejects.toThrow("turn is not completed");
});

test.each(["inProgress", "completed", "unknown"])("%s with a valid error never confirms terminal failure", async status => {
  const f = fixture();
  f.respond((frame, socket) => frame.method === "thread/turns/list" ? { data: [{ ...turn, status, error: { message: "Provider failure" } }] } : f.original(frame, socket));
  await expect(f.client.poll(f.access)).rejects.toThrow("Codex Cloud");
});

test("readFinalMessage refuses a failed turn without emitting its credential-bearing payload", async () => {
  const f = fixture();
  f.respond((frame, socket) => frame.method === "thread/turns/list" ? { data: [{ ...turn, status: "failed", error: { message: "fixture-auth", additionalDetails: "raw-payload" } }] } : f.original(frame, socket));
  const error = await f.client.readFinalMessage(f.access).then(() => "unexpected success", error => error.message);
  expect(error).toBe("Codex Cloud turn is not completed");
  expect(error).not.toContain("fixture-auth");
  expect(error).not.toContain("raw-payload");
});

test.each(["model", "thread", "environment", "turn", "rerouted", "missing"])("status fails closed for %s", async failure => {
  const f = fixture();
  f.respond((frame, socket) => {
    if (frame.method === "thread/read") {
      if (failure === "model") return { model: "other-model", thread };
      if (failure === "thread") return { model, thread: { ...thread, id: "foreign" } };
      if (failure === "environment") return { model, thread: { ...thread, environments: [{ ...environment, environmentConfigId: "asenvcfg_other" }] } };
      if (failure === "rerouted") socket.receive({ method: "model/rerouted", params: { threadId: thread.id } });
    }
    if (frame.method === "thread/turns/list") {
      if (failure === "turn") return { data: [{ ...turn, model: "other-model" }] };
      if (failure === "missing") return { data: [] };
    }
    return f.original(frame, socket);
  });
  await expect(f.client.poll(f.access)).rejects.toThrow("Codex Cloud");
});

test("only owned launch approval requests receive acceptance, server and client IDs stay separate", async () => {
  const f = fixture();
  f.respond((frame, socket) => {
    if (frame.method === "command/exec") {
      socket.receive({ id: frame.id, method: "item/commandExecution/requestApproval", params: { threadId: "foreign" } });
      socket.receive({ id: 90, method: "item/commandExecution/requestApproval", params: { threadId: thread.id } });
    }
    return f.original(frame, socket);
  });
  await f.client.submit(f.input);
  expect(f.frames.filter(frame => !frame.method && frame.id !== undefined)).toEqual([{ id: 90, result: { decision: "acceptForSession" } }]);
});

test.each(["superseded", "abort"])("a %s response cannot start the next remote effect", async failure => {
  const f = fixture();
  f.respond((frame, socket) => {
    if (frame.method === "thread/start") {
      if (failure === "superseded") f.supersede(); else f.abort.abort();
    }
    return f.original(frame, socket);
  });
  await expect(f.client.submit(f.input)).rejects.toThrow("Codex Cloud");
  expect(f.frames.filter(frame => frame.method === "turn/start" || frame.method === "command/exec")).toHaveLength(0);
});

test("abort releases an unanswered socket read", async () => {
  const f = fixture();
  f.respond((frame, socket) => {
    if (frame.method === "thread/read") { f.abort.abort(); return undefined; }
    return f.original(frame, socket);
  });
  await expect(f.client.poll(f.access)).rejects.toThrow("timed out");
  expect(f.sockets[0]!.readyState).toBe(3);
});

test("an already cancelled operation opens no authentication client or socket", async () => {
  const f = fixture(); f.abort.abort();
  await expect(f.client.submit(f.input)).rejects.toThrow("timed out");
  expect(f.authCalls()).toBe(0);
  expect(f.sockets).toHaveLength(0);
});

test.each(["success", "foreign", "missing", "changed-head", "cursor"])("final message read handles %s", async failure => {
  const f = fixture();
  f.respond((frame, socket) => {
    if (frame.method === "command/exec" && failure === "changed-head") return { exitCode: 0, stdout: "b".repeat(40) };
    if (frame.method === "thread/items/list") {
      if (failure === "foreign") return { data: [{ turnId: "foreign", item: { type: "agentMessage", text: "foreign" } }] };
      if (failure === "missing") return { data: [] };
      if (failure === "cursor") return { data: [], nextCursor: "repeated" };
      return { data: [{ turnId: turn.id, item: { type: "agentMessage", text: "Verdict: pass fixture-auth" } }] };
    }
    return f.original(frame, socket);
  });
  if (failure === "success") expect(await f.client.readFinalMessage(f.access)).toEqual({ message: "Verdict: pass [redacted]", model });
  else await expect(f.client.readFinalMessage(f.access)).rejects.toThrow("Codex Cloud");
});

/** Answers the export's manifest and chunk commands for a compressed patch. */
function exportedPatch(f: ReturnType<typeof fixture>, patch: Buffer, override: { sha256?: string; bytes?: number; packed?: Buffer; chunk?: string } = {}) {
  const packed = override.packed ?? gzipSync(patch), sha256 = createHash("sha256").update(patch).digest("hex");
  const offsets: number[] = [];
  let commands = 0;
  f.respond((frame, socket) => {
    if (frame.method !== "command/exec") return f.original(frame, socket);
    if (commands++ === 0) return { exitCode: 0, stderr: "", stdout: JSON.stringify({ bytes: override.bytes ?? patch.length, packed: packed.length, sha256: override.sha256 ?? sha256 }) };
    const offset = Number(/f\.seek\((\d+)\)/.exec((frame.params!.command as string[])[2]!)![1]);
    offsets.push(offset);
    return { exitCode: 0, stderr: "", stdout: (override.chunk ?? packed.subarray(offset, offset + DIFF_CHUNK_BYTES).toString("base64")) + "\n" };
  });
  return { packed, offsets };
}
/** Incompressible enough to need many reads, and the same on every run. */
const noisy = (lines: number) => Buffer.from(Array.from({ length: lines }, (_, i) => createHash("sha256").update(String(i)).digest("base64")).join("\n") + "\n");

test.each(["success", "unicode", "invalid-utf8", "checksum", "chunk", "not-gzip", "oversized"])("chunked diff export verifies %s without launching a turn", async failure => {
  const f = fixture();
  const content = Buffer.from((failure === "unicode" ? "файл diff\n" : "fixture diff\n").repeat(600));
  const patch = failure === "invalid-utf8" ? Buffer.concat([content, Buffer.from([0xff])]) : content;
  const exported = exportedPatch(f, patch, { ...(failure === "checksum" ? { sha256: "b".repeat(64) } : {}), ...(failure === "chunk" ? { chunk: "bad" } : {}),
    ...(failure === "not-gzip" ? { packed: content } : {}), ...(failure === "oversized" ? { bytes: 10 } : {}) });
  if (["success", "unicode"].includes(failure)) expect(await f.client.readDiff(f.access)).toBe(patch.toString());
  else await expect(f.client.readDiff(f.access)).rejects.toThrow("Codex Cloud diff");
  expect(exported.offsets).toEqual(failure === "not-gzip" ? [0, DIFF_CHUNK_BYTES] : [0]);
  expect(f.frames.some(frame => frame.method === "turn/start" || frame.method === "thread/resume")).toBe(false);
});

test("a diff over 2 MB arrives in compressed reads, each inside the output cap", async () => {
  const f = fixture(), patch = noisy(50_000);
  expect(patch.length).toBeGreaterThan(2 * 1024 * 1024);
  const exported = exportedPatch(f, patch);
  expect(await f.client.readDiff(f.access)).toBe(patch.toString());
  expect(exported.offsets).toEqual(Array.from({ length: Math.ceil(exported.packed.length / DIFF_CHUNK_BYTES) }, (_, i) => i * DIFF_CHUNK_BYTES));
  // Uncompressed 3,072-byte reads of the same patch would take over twice as many.
  expect(exported.offsets.length).toBeLessThan(patch.length / 3072 / 2);
  const commands = f.frames.filter(frame => frame.method === "command/exec");
  expect(commands.every(frame => frame.params!.outputBytesCap === 8192 && frame.params!.timeoutMs === CLOUD_SAVE_COMMAND_MS)).toBe(true);
  expect(Math.ceil(DIFF_CHUNK_BYTES / 3) * 4 + 1).toBeLessThanOrEqual(8192);
});

test.each(["progressing", "stalled"])("the export deadline restarts with each read: a %s transfer", async transfer => {
  const stepMs = 2_000;
  const f = fixture({ exportStepMs: stepMs });
  const patch = noisy(3_000), packed = gzipSync(patch), sha256 = createHash("sha256").update(patch).digest("hex");
  const chunks = Math.ceil(packed.length / DIFF_CHUNK_BYTES);
  let commands = 0;
  const openBeforeDeadline: boolean[] = [];
  jest.useFakeTimers();
  try {
    f.respond((frame, socket) => {
      if (frame.method !== "command/exec") return f.original(frame, socket);
      const index = commands++;
      // Every answer uses all but one millisecond of its own budget.
      // Missing even one renewal expires the socket before the next answer.
      jest.advanceTimersByTime(stepMs - 1);
      openBeforeDeadline.push(socket.readyState === 1);
      if (transfer === "stalled" && index === chunks) {
        jest.advanceTimersByTime(1);
        return undefined;
      }
      const stdout = index === 0 ? JSON.stringify({ bytes: patch.length, packed: packed.length, sha256 })
        : packed.subarray((index - 1) * DIFF_CHUNK_BYTES, index * DIFF_CHUNK_BYTES).toString("base64");
      return { exitCode: 0, stderr: "", stdout };
    });
    if (transfer === "stalled") await expect(f.client.readDiff(f.access)).rejects.toMatchObject({ category: "unavailable" });
    else expect(await f.client.readDiff(f.access)).toBe(patch.toString());
    expect(openBeforeDeadline).toEqual(Array(chunks + 1).fill(true));
  } finally { jest.useRealTimers(); }
});

test("unsupported models and source-version configuration IDs are refused", async () => {
  const f = fixture();
  expect(f.client.supportsModel("other-model", "xhigh")).toBe(false);
  expect(f.client.supportsModel(model, "unsupported")).toBe(false);
  await expect(f.client.submit({ ...f.input, environmentId: "cecfg_fixture" })).rejects.toThrow("ASB configuration");
  expect(f.frames.some(frame => frame.method === "thread/start")).toBe(false);
});

test("qualified ASB configuration IDs retain their exact identity", async () => {
  const qualified = "region~asenvcfg_fixture-config";
  const f = fixture({ fetch: async () => Response.json({ id: qualified, repositories: [{ mount_path: environment.cwd }] }) });
  f.respond((frame, socket) => frame.method === "thread/start"
    ? { model, thread: { ...thread, environments: [{ ...environment, environmentConfigId: qualified }] } }
    : f.original(frame, socket));
  await f.client.submit({ ...f.input, environmentId: qualified });
  expect(f.frames.find(frame => frame.method === "thread/start")!.params!.environments).toEqual([{ environmentConfigId: qualified, cwd: environment.cwd }]);
});

test("the verified minimal hosted metadata retains launch proof across status reads", async () => {
  const f = fixture();
  const minimal = { ...thread, environments: [{ environmentId: environment.environmentId, cwd: environment.cwd }] };
  f.respond((frame, socket) => {
    if (frame.method === "thread/start") return { model, thread: minimal };
    if (frame.method === "thread/read") return { thread: minimal };
    return f.original(frame, socket);
  });
  const receipt = await f.client.submit(f.input);
  expect(receipt.thread?.hosted).toEqual({ environmentId: environment.environmentId, cwd: environment.cwd, model });
  expect(await f.client.poll({ ...f.access, thread: JSON.parse(JSON.stringify(receipt.thread)) })).toEqual({ state: "completed", model });
  await expect(f.client.poll({ ...f.access, thread: { threadId: thread.id, turnId: turn.id } })).rejects.toThrow("thread receipt missing");
});

test.each(["success", "http", "invalid-name", "revoked"])("empty environment mounts resolve through the shared repository catalog: %s", async outcome => {
  const calls: string[] = [];
  const f: ReturnType<typeof fixture> = fixture({ fetch: async url => {
    calls.push(url);
    if (url.includes("/environment-configs/")) return Response.json({ id: environmentId,
      repositories: [{ repository_id: "repository-fixture", mount_path: "" }] });
    if (outcome === "http") return new Response("fixture-auth", { status: 403 });
    if (outcome === "revoked") f.supersede();
    return Response.json({ repository_full_name: outcome === "invalid-name" ? "fixture/../other" : "fixture/project" });
  } });
  if (outcome === "success") {
    await f.client.submit(f.input);
    expect(f.frames.find(frame => frame.method === "thread/start")!.params!.environments).toEqual([{ environmentConfigId: environmentId, cwd: environment.cwd }]);
  } else {
    await expect(f.client.submit(f.input)).rejects.toThrow("Codex Cloud");
    expect(f.frames.some(frame => frame.method === "thread/start")).toBe(false);
  }
  expect(calls).toHaveLength(2);
  expect(calls[1]).toBe("https://chatgpt.com/backend-api/wham/github/repositories/repository-fixture");
});

test("a known accepted receipt is returned after authority changes without another effect", async () => {
  const f = fixture();
  f.respond((frame, socket) => { if (frame.method === "turn/start") f.supersede(); return f.original(frame, socket); });
  const receipt = await f.client.submit(f.input);
  expect(receipt.thread?.turnId).toBe(turn.id);
  expect(f.frames.at(-1)!.method).toBe("turn/start");
});

test.each(["authentication", "configuration"])("authority is checked after asynchronous %s preparation", async seam => {
  const f: ReturnType<typeof fixture> = fixture(seam === "authentication" ? {
    authenticate: async () => { f.supersede(); return { token: "fixture-auth" }; },
  } : {
    fetch: async () => { f.supersede(); return Response.json({ id: environmentId, repositories: [{ mount_path: environment.cwd }] }); },
  });
  await expect(f.client.submit(f.input)).rejects.toThrow("Codex Cloud");
  expect(f.frames.some(frame => frame.method === "thread/start")).toBe(false);
});

test.each(["auth", "http", "catalog", "oversized"])("hosted %s failure is bounded, credential-free and starts no thread", async failure => {
  const f = fixture(failure === "auth" ? { authenticate: async () => { throw new Error("fixture-auth"); } } : {
    fetch: (async () => failure === "http" ? new Response("fixture-auth", { status: 403 })
      : failure === "catalog" ? Response.json({ id: "foreign", repositories: [] }) : new Response("x".repeat(1024 * 1024 + 1))),
  });
  const message = await f.client.submit(f.input).then(() => "unexpected success", error => error.message);
  expect(message).toStartWith("Codex Cloud "); expect(message).not.toContain("fixture-auth");
  expect(f.frames.some(frame => frame.method === "thread/start")).toBe(false);
  expect(f.sockets.every(socket => socket.readyState === 3)).toBe(true);
});

test.each(["command/exec", "thread/read", "thread/turns/list", "thread/items/list"])("authority is checked after the %s await", async seam => {
  const f = fixture();
  f.respond((frame, socket) => { if (frame.method === seam) f.supersede(); return f.original(frame, socket); });
  if (seam === "command/exec") await expect(f.client.submit(f.input)).rejects.toThrow("Codex Cloud");
  else await expect(f.client.readFinalMessage(f.access)).rejects.toThrow("Codex Cloud");
  expect(f.frames.at(-1)!.method).toBe(seam);
});


test("oversized composed input arrives losslessly through ordered acknowledged turns", async () => {
  const f = fixture();
  const prompt = "界🙂\n".repeat(14000);
  let started = 0, acknowledged = 0;
  let release: (() => void) | undefined;
  let ready: (() => void) | undefined;
  const held = new Promise<void>(resolve => { ready = resolve; });
  f.respond((frame, socket) => {
    if (frame.method === "turn/start") {
      expect(started).toBe(acknowledged);
      return { turn: { ...turn, id: `part_${++started}` } };
    }
    if (frame.method === "thread/turns/list") {
      const answer = () => { acknowledged++; socket.receive({ id: frame.id, result: { data: [{ ...turn, id: `part_${started}` }], nextCursor: null } }); };
      if (started === 1) { release = answer; ready!(); }
      else answer();
      return undefined;
    }
    return f.original(frame, socket);
  });
  const run = f.client.submit({ ...f.input, prompt });
  await Promise.race([held, run.then(() => { throw new Error("submission returned before its input acknowledgements"); })]);
  expect(started).toBe(1);
  release!();
  const receipt = await run;
  const sent = f.frames.filter(frame => frame.method === "turn/start").map(frame =>
    (frame.params!.input as { text: string }[])[0]!.text);
  expect(sent.length).toBeGreaterThan(1);
  expect(sent.every(text => Buffer.byteLength(text) <= 32000)).toBe(true);
  expect(sent.map(text => text.slice(text.indexOf("\n\n") + 2)).join("")).toBe(prompt);
  expect(acknowledged).toBe(started - 1);
  expect(receipt.thread?.turnId).toBe(`part_${started}`);
  expect(f.sockets.every(socket => socket.readyState === 3)).toBe(true);
});

for (const failure of ["failed", "interrupted", "error", "model", "withdrawn", "aborted", "disconnect"] as const) {
  test(`oversized input stops after an acknowledgement ${failure} and retains submission uncertainty`, async () => {
    const f = fixture();
    f.respond((frame, socket) => {
      if (frame.method === "thread/turns/list") {
        if (failure === "withdrawn") f.supersede();
        if (failure === "aborted") f.abort.abort();
        if (failure === "disconnect") { socket.terminate(); return undefined; }
        return { data: [{ ...turn, status: ["failed", "interrupted"].includes(failure) ? failure : "completed",
          ...(failure === "error" ? { error: { message: "acknowledgement refused" } } : {}),
          ...(failure === "model" ? { model: "other-model" } : {}) }], nextCursor: null };
      }
      return f.original(frame, socket);
    });
    const error = await f.client.submit({ ...f.input, prompt: "界🙂".repeat(12000) }).catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof CloudSubmissionNotStartedError).toBe(false);
    expect(f.frames.filter(frame => frame.method === "turn/start")).toHaveLength(1);
    expect(f.sockets.every(socket => socket.readyState === 3)).toBe(true);
  });
}

test("thread-bound composition completes before a model turn, and refusal starts no work", async () => {
  const f = fixture();
  let identity: string | undefined;
  await f.client.submit({ ...f.input, preparePrompt: async threadId => { identity = threadId; return "Complete composed input"; } });
  expect(identity).toBe(thread.id);
  expect(f.frames.find(frame => frame.method === "turn/start")!.params!.input).toEqual([
    { type: "text", text: "Complete composed input", text_elements: [] },
  ]);
  const refused = fixture();
  await expect(refused.client.submit({ ...refused.input, preparePrompt: async () => { throw new Error("privacy unavailable"); } })).rejects.toThrow();
  expect(refused.frames.filter(frame => frame.method === "turn/start")).toHaveLength(0);
  expect(refused.sockets.every(socket => socket.readyState === 3)).toBe(true);
});

test.each([
  { kind: "ordinary error", cause: new Error("private composition diagnostic") },
  { kind: "role-memory refusal", cause: new RoleMemoryRefusal("LESSON_PRIVACY_UNAVAILABLE", "private privacy diagnostic") },
  { kind: "thrown value", cause: "private thrown value" },
])("pre-turn composition refusal is safely retryable and sanitized: $kind", async ({ cause }) => {
  const f = fixture();
  const error = await f.client.submit({ ...f.input, preparePrompt: async () => { throw cause; } }).catch(error => error);
  expect(error).toBeInstanceOf(CloudSubmissionNotStartedError);
  expect(error.category).toBe("invalid");
  expect(error.message).toBe("Codex Cloud transport failed");
  expect(f.frames.some(frame => frame.method === "turn/start")).toBe(false);
  expect(f.sockets.every(socket => socket.readyState === 3)).toBe(true);
  await f.client.submit(f.input);
  expect(f.frames.filter(frame => frame.method === "turn/start")).toHaveLength(1);
});

test("refusal at the final turn dispatch guard is known not to have started work", async () => {
  const f = fixture();
  let prepared = false, guards = 0;
  const error = await f.client.submit({ ...f.input,
    preparePrompt: async () => { prepared = true; return f.input.prompt; },
    assertCurrent: () => { if (prepared && ++guards === 2) throw new Error("authority withdrawn"); },
  }).catch(error => error);
  expect(guards).toBe(2);
  expect(error).toBeInstanceOf(CloudSubmissionNotStartedError);
  expect(error.category).toBe("invalid");
  expect(f.frames.some(frame => frame.method === "turn/start")).toBe(false);
  expect(f.sockets.every(socket => socket.readyState === 3)).toBe(true);
  await f.client.submit(f.input);
  expect(f.frames.filter(frame => frame.method === "turn/start")).toHaveLength(1);
});

for (const expired of [false, true]) for (const size of [4_000, 70_000]) {
  const name = `multipart delivery uses a real stage deadline: expired=${expired} size=${size}`;
  test(name, async () => {
    const budgetMs = expired ? 5_123 : 60_123;
    if (!deadlineChild(name)) return superviseCloudDeadline(import.meta.path, name, expired, budgetMs);
    const f = fixture();
    const acknowledgement = heldCloudAcknowledgement();
    const realTimer = globalThis.setTimeout;
    // Keep the production timer and cancellation semantics. Compress only the
    // thirty-minute session budget; the parent measures real elapsed time.
    let armed = 0;
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms: number) => {
      const handle = realTimer(callback, ms === CLOUD_STAGE_TIMEOUT_MS ? budgetMs : ms);
      if (ms === CLOUD_STAGE_TIMEOUT_MS) { armed++; deadlineReport("armed"); }
      return handle;
    }) as typeof setTimeout);
    let crossed = false, started = 0, acknowledged = 0;
    f.respond((frame, socket) => {
      if (frame.method === "turn/start") { expect(started).toBe(acknowledged); started++; }
      if (frame.method === "thread/turns/list" && !crossed) {
        crossed = true;
        acknowledgement.hold(() => { acknowledged++; socket.receive({ id: frame.id, result: f.original(frame, socket) }); });
        return undefined;
      }
      if (frame.method === "thread/turns/list") acknowledged++;
      return f.original(frame, socket);
    });
    try {
      const prompt = "Accepted detail 界🙂. ".repeat(size);
      if (size === 70_000) expect(Buffer.byteLength(prompt)).toBeGreaterThan(1024 * 1024);
      const result = await f.client.submit({ ...f.input, prompt, preparePrompt: async () => prompt }).catch(error => error);
      const sent = f.frames.filter(frame => frame.method === "turn/start").map(frame => (frame.params!.input as { text: string }[])[0]!.text);
      expect(armed).toBe(1);
      expect(crossed).toBe(true);
      if (expired) {
        expect(result).toBeInstanceOf(Error);
        expect(result.message).toBe("Codex Cloud operation timed out");
        expect(result instanceof CloudSubmissionNotStartedError).toBe(false);
        expect(sent).toHaveLength(1);
        expect(acknowledged).toBe(0);
      } else {
        expect(result.taskId).toBe(thread.id);
        expect(sent.every(text => Buffer.byteLength(text) <= 32000)).toBe(true);
        expect(sent.map(text => text.slice(text.indexOf("\n\n") + 2)).join("")).toBe(prompt);
        expect(acknowledged).toBe(started - 1);
      }
      expect(f.sockets.every(socket => socket.readyState === 3)).toBe(true);
      deadlineReport("done");
    } finally { timer.mockRestore(); acknowledgement.close(); }
  }, 180_000);
}

const offlineMessage = "environment registry connect returned 409 Conflict: environment_offline: Environment is not connected.";

test("deferred registry connect waits on the same environment before one work turn", async () => {
  let waits = 0, commands = 0, identities = 0;
  const f = fixture({ waitForEnvironment: async () => { waits++; }, uuid: () => `command-${++identities}` });
  f.respond((frame, socket) => {
    if (frame.method === "command/exec" && ++commands <= 10) {
      socket.receive({ id: frame.id, error: { code: -32602, message: offlineMessage } });
      return;
    }
    return f.original(frame, socket);
  });
  const result = await f.client.submit(f.input);
  expect(result.taskId).toBe(thread.id);
  expect(waits).toBe(10); expect(identities).toBe(1);
  expect(f.frames.filter(frame => frame.method === "thread/start")).toHaveLength(1);
  const execs = f.frames.filter(frame => frame.method === "command/exec");
  expect(execs).toHaveLength(11);
  for (const frame of execs) expect(frame.params).toEqual(execs[0]!.params);
  expect(f.frames.filter(frame => frame.method === "turn/start")).toHaveLength(1);
  expect(f.frames.at(-1)?.method).toBe("turn/start");
});

test("a container that answers after more than 40 refusals gets exactly one work turn", async () => {
  let waits = 0, commands = 0;
  const f = fixture({ waitForEnvironment: async () => { waits++; } });
  f.respond((frame, socket) => {
    if (frame.method === "command/exec" && ++commands < 100) {
      socket.receive({ id: frame.id, error: { code: -32602, message: offlineMessage } });
      return;
    }
    return f.original(frame, socket);
  });
  const result = await f.client.submit(f.input);
  expect(result.taskId).toBe(thread.id);
  expect(waits).toBe(99);
  expect(f.frames.filter(frame => frame.method === "command/exec")).toHaveLength(100);
  expect(f.frames.filter(frame => frame.method === "thread/start")).toHaveLength(1);
  expect(f.frames.filter(frame => frame.method === "turn/start")).toHaveLength(1);
});

// Written out, so the test does not inherit a wrong constant from the client.
const TWENTY_MINUTES = 1_200_000;

/** A frozen clock the test moves, and the bound's own timer, fired by hand. */
function connectClock() {
  let elapsed = 0, fire: (() => void) | undefined;
  const real = globalThis.setTimeout;
  const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms === TWENTY_MINUTES) fire = run;
    return real(run, ms, ...rest);
  }) as typeof setTimeout);
  return { advance: (ms: number) => { elapsed += ms; }, expire: () => { elapsed = TWENTY_MINUTES; fire?.(); },
    restore: () => { clock.mockRestore(); timer.mockRestore(); } };
}

test.each(["sleep", "reply", "late success"] as const)("the connect wait ends at twenty minutes across a %s", async seam => {
  const clock = connectClock();
  try {
    let commands = 0;
    const f = fixture({ waitForEnvironment: async () => { if (seam === "sleep") clock.advance(TWENTY_MINUTES + 2_000); } });
    f.respond((frame, socket) => {
      if (frame.method !== "command/exec") return f.original(frame, socket);
      if (++commands === 1) {
        clock.advance(TWENTY_MINUTES - 1_000);
        socket.receive({ id: frame.id, error: { code: -32602, message: offlineMessage } });
        return;
      }
      if (seam === "reply") { queueMicrotask(clock.expire); return; }
      if (seam === "late success") clock.advance(2_000);
      return f.original(frame, socket);
    });
    const error = await f.client.submit(f.input).catch(error => error);
    expect(error).toBeInstanceOf(CloudSubmissionNotStartedError);
    // Only a last answer of "offline" proves the container never connected.
    expect(error.environmentFailure).toBe(seam === "sleep" ? "environment_offline" : undefined);
    if (seam !== "sleep") expect(error.category).toBe("unavailable");
    expect(commands).toBe(seam === "sleep" ? 1 : 2);
    expect(f.frames.some(frame => frame.method === "turn/start")).toBe(false);
    expect(f.sockets.every(socket => socket.readyState === 3)).toBe(true);
  } finally { clock.restore(); }
});

test.each([
  ["superseded", "sleep"], ["superseded", "reply"], ["cancelled", "sleep"], ["cancelled", "reply"],
] as const)("a %s lane ends a connect wait held on a %s", async (loss, seam) => {
  let commands = 0;
  const lose = () => { if (loss === "superseded") f.supersede(); else f.abort.abort(); };
  const f = fixture({ waitForEnvironment: () => {
    if (seam !== "sleep") return Promise.resolve();
    queueMicrotask(lose);
    return new Promise<void>(() => {});
  } });
  f.respond((frame, socket) => {
    if (frame.method !== "command/exec") return f.original(frame, socket);
    if (++commands === 1) { socket.receive({ id: frame.id, error: { code: -32602, message: offlineMessage } }); return; }
    queueMicrotask(lose);
  });
  const error = await f.client.submit(f.input).catch(error => error);
  expect(error).toBeInstanceOf(CloudSubmissionNotStartedError);
  expect(error.environmentFailure).toBeUndefined();
  expect(commands).toBe(seam === "sleep" ? 1 : 2);
  expect(f.frames.some(frame => frame.method === "turn/start")).toBe(false);
  expect(f.sockets.every(socket => socket.readyState === 3)).toBe(true);
}, 4_000);

test.each(["resumes", "is superseded while queued"] as const)("four starting containers leave the settlement slots free, and a lane that %s gives its slot back", async outcome => {
  const { startPipelineControllerJob, settlePipelineControllerJobs, PIPELINE_CONTROLLER_MAX_JOBS } = await import("./controllerJobs");
  const gate = () => { let open!: () => void; const held = new Promise<void>(resolve => { open = resolve; }); return { held, open }; };
  const starting = gate(), peers = gate();
  let waiting = 0;
  const lanes = Array.from({ length: PIPELINE_CONTROLLER_MAX_JOBS }, (_, n) => {
    let connected = false;
    const f = fixture({ waitForEnvironment: async () => { waiting++; await starting.held; connected = true; } });
    f.respond((frame, socket) => {
      if (frame.method === "command/exec" && !connected) { socket.receive({ id: frame.id, error: { code: -32602, message: offlineMessage } }); return; }
      return f.original(frame, socket);
    });
    let result: unknown;
    expect(startPipelineControllerJob(`cloud-connect-${outcome}-${n}`, async waitOutsideCapacity => {
      result = await f.client.submit({ ...f.input, waitOutsideCapacity }).catch(error => error);
    }, async () => "unchanged")).toBe(true);
    return { f, result: () => result };
  });
  const until = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 5)); expect(done()).toBe(true); };
  const start = (id: string) => startPipelineControllerJob(id, () => peers.held, async () => "unchanged");
  try {
    await until(() => waiting === PIPELINE_CONTROLLER_MAX_JOBS);
    await new Promise(resolve => setTimeout(resolve, 5));
    for (let n = 0; n < PIPELINE_CONTROLLER_MAX_JOBS; n++) expect(start(`peer-${outcome}-${n}`)).toBe(true);
    starting.open();
    await new Promise(resolve => setTimeout(resolve, 20));
    // Every slot is taken by a peer: no turn starts until one is free again.
    expect(lanes.some(lane => lane.f.frames.some(frame => frame.method === "turn/start"))).toBe(false);
    if (outcome === "resumes") peers.open();
    else for (const lane of lanes) lane.f.supersede();
    await until(() => lanes.every(lane => lane.result() !== undefined));
    for (const lane of lanes) expect(lane.f.frames.filter(frame => frame.method === "turn/start")).toHaveLength(outcome === "resumes" ? 1 : 0);
  } finally { starting.open(); peers.open(); await settlePipelineControllerJobs(); }
  // Nothing leaked: the whole pool is free again.
  const after = gate();
  for (let n = 0; n < PIPELINE_CONTROLLER_MAX_JOBS; n++) expect(startPipelineControllerJob(`after-${outcome}-${n}`, () => after.held, async () => "unchanged")).toBe(true);
  after.open(); await settlePipelineControllerJobs();
}, 8_000);

test("a job that gives up its outside wait stops queueing for a slot, and one that ended takes none back", async () => {
  const { startPipelineControllerJob, settlePipelineControllerJobs, PIPELINE_CONTROLLER_MAX_JOBS } = await import("./controllerJobs");
  const gate = () => { let open!: () => void; const held = new Promise<void>(resolve => { open = resolve; }); return { held, open }; };
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
  const wait = gate(), peers = gate(), left = gate(), after = gate(), waiting = gate(), leftEnded = gate(), abort = new AbortController();
  let resumed = false;
  try {
    expect(startPipelineControllerJob("outside-abandoned", async outside => {
      const held = outside(wait.held, abort.signal); waiting.open(); await held; resumed = true;
    }, async () => "unchanged")).toBe(true);
    await waiting.held;
    for (let n = 0; n < PIPELINE_CONTROLLER_MAX_JOBS; n++) expect(startPipelineControllerJob(`outside-peer-${n}`, () => peers.held, async () => "unchanged")).toBe(true);
    wait.open(); await settle();
    expect(resumed).toBe(false);
    abort.abort(); await settle();
    expect(resumed).toBe(true);
    peers.open(); await settlePipelineControllerJobs();

    // This job ends while its outside wait is still running.
    expect(startPipelineControllerJob("outside-left", async outside => { void outside(left.held).finally(leftEnded.open); }, async () => "unchanged")).toBe(true);
    await settlePipelineControllerJobs();
    left.open(); await settle(); await leftEnded.held;
    for (let n = 0; n < PIPELINE_CONTROLLER_MAX_JOBS; n++) expect(startPipelineControllerJob(`outside-after-${n}`, () => after.held, async () => "unchanged")).toBe(true);
  } finally { wait.open(); peers.open(); left.open(); after.open(); abort.abort(); await settlePipelineControllerJobs(); }
}, 8_000);

test("cancellation ends a connect wait at once, without the periodic authority check", async () => {
  const real = globalThis.setInterval;
  const interval = spyOn(globalThis, "setInterval").mockImplementation(((run: () => void, ms?: number, ...rest: unknown[]) =>
    real(ms === 1_000 ? () => {} : run, ms, ...rest)) as typeof setInterval);
  try {
    const f = fixture({ waitForEnvironment: () => { queueMicrotask(() => f.abort.abort()); return new Promise<void>(() => {}); } });
    f.respond((frame, socket) => {
      if (frame.method !== "command/exec") return f.original(frame, socket);
      socket.receive({ id: frame.id, error: { code: -32602, message: offlineMessage } });
    });
    const error = await f.client.submit(f.input).catch(error => error);
    expect(error).toBeInstanceOf(CloudSubmissionNotStartedError);
    expect(f.frames.filter(frame => frame.method === "command/exec")).toHaveLength(1);
    expect(f.frames.some(frame => frame.method === "turn/start")).toBe(false);
  } finally { interval.mockRestore(); }
}, 4_000);

test.each(["exhausted", "cancelled", "superseded"] as const)("deferred registry connect %s never starts a turn", async outcome => {
  let waits = 0;
  const f = fixture({ waitForEnvironment: async signal => {
    waits++;
    if (outcome === "cancelled") f.abort.abort();
    if (outcome === "superseded") f.supersede();
    if (outcome === "cancelled") expect(signal.aborted).toBe(true);
  } });
  f.respond((frame, socket) => {
    if (frame.method === "command/exec") { socket.receive({ id: frame.id, error: { code: -32602, message: offlineMessage } }); return; }
    return f.original(frame, socket);
  });
  const error = await f.client.submit(f.input).catch(error => error);
  expect(error).toBeInstanceOf(CloudSubmissionNotStartedError);
  expect(error.environmentFailure).toBe(outcome === "exhausted" ? "environment_offline" : undefined);
  expect(waits).toBe(outcome === "exhausted" ? CLOUD_CONNECT_MAX_WAITS : 1);
  expect(f.frames.filter(frame => frame.method === "command/exec")).toHaveLength(outcome === "exhausted" ? CLOUD_CONNECT_MAX_WAITS + 1 : 1);
  expect(f.frames.some(frame => frame.method === "turn/start")).toBe(false);
  expect(f.sockets.every(socket => socket.readyState === 3)).toBe(true);
});

test.each([
  { code: -32602, message: "environment registry connect returned 409 Conflict" },
  { code: -32602, message: "environment registry connect returned 409 Conflict: principal_mismatch" },
  { code: -32603, message: offlineMessage },
  { code: -32602, message: offlineMessage, data: { code: "unauthorized" } },
  { code: -32602, message: offlineMessage, data: { codexErrorInfo: "usageLimitExceeded" } },
])("an unproven registry refusal is never retried: $code $message", async error => {
  let waits = 0;
  const f = fixture({ waitForEnvironment: async () => { waits++; } });
  f.respond((frame, socket) => {
    if (frame.method === "command/exec") { socket.receive({ id: frame.id, error }); return; }
    return f.original(frame, socket);
  });
  await expect(f.client.submit(f.input)).rejects.toBeInstanceOf(CloudSubmissionNotStartedError);
  expect(waits).toBe(0);
  expect(f.frames.filter(frame => frame.method === "command/exec")).toHaveLength(1);
  expect(f.frames.some(frame => frame.method === "turn/start")).toBe(false);
});

test("a known offline cause with private diagnostic detail retries without publishing that detail", async () => {
  const f = fixture({ waitForEnvironment: async () => {} });
  f.respond((frame, socket) => {
    if (frame.method === "command/exec") {
      socket.receive({ id: frame.id, error: { code: -32602, message: offlineMessage + ' {"headers":{"route":"private-header"},"body":"private-body"}' } }); return;
    }
    return f.original(frame, socket);
  });
  const error = await f.client.submit(f.input).catch(error => error);
  expect(error.environmentFailure).toBe("environment_offline");
  expect(error.message).not.toContain("private-header"); expect(error.message).not.toContain("private-body");
  expect(f.frames.filter(frame => frame.method === "command/exec")).toHaveLength(CLOUD_CONNECT_MAX_WAITS + 1);
  expect(f.frames.some(frame => frame.method === "turn/start")).toBe(false);
});

for (const selectedModel of ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra"]) {
  test(`Cloud stage submits and observes the pinned ${selectedModel}`, async () => {
    const f = fixture();
    const selectedTurn = { ...turn, model: selectedModel };
    f.respond((frame, socket) => {
      if (frame.method === "thread/start" || frame.method === "thread/read") return { model: selectedModel, thread };
      if (frame.method === "turn/start") return { turn: selectedTurn };
      if (frame.method === "thread/turns/list") return { data: [selectedTurn], nextCursor: null };
      return f.original(frame, socket);
    });
    for (const effort of [null, "low", "medium", "high", "xhigh", "max", "ultra"]) expect(f.client.supportsModel(selectedModel, effort)).toBe(true);
    expect(f.client.supportsModel(selectedModel, "unknown")).toBe(false);
    const submitted = await f.client.submit({ ...f.input, model: selectedModel, reasoningEffort: "max" });
    expect(submitted.thread?.hosted?.model).toBe(selectedModel);
    const access = { ...f.access, thread: submitted.thread };
    expect(await f.client.poll(access)).toEqual({ state: "completed", model: selectedModel });
    expect((await f.client.readFinalMessage(access)).model).toBe(selectedModel);
    expect(f.frames.find(frame => frame.method === "thread/start")?.params).toMatchObject({ model: selectedModel, allowProviderModelFallback: false, config: { model_reasoning_effort: "max" } });
    expect(f.frames.find(frame => frame.method === "turn/start")?.params).toMatchObject({ model: selectedModel, allowProviderModelFallback: false });
    // A different admitted model is still a reroute from this receipt.
    f.respond((frame, socket) => frame.method === "thread/read" ? { model, thread } : f.original(frame, socket));
    await expect(f.client.poll(access)).rejects.toThrow("resolved model mismatch");
  });
}

// #4797: a finished turn stays readable through the account after its hosted
// container is gone; only commands sent to the container are refused.
function offlineContainer(f: ReturnType<typeof fixture>) {
  f.respond((frame, socket) => {
    if (frame.method === "command/exec") { socket.receive({ id: frame.id, error: { code: -32602, message: offlineMessage } }); return; }
    return f.original(frame, socket);
  });
}

test("a final message is read from the thread record when the hosted container is offline", async () => {
  const f = fixture();
  offlineContainer(f);
  expect(await f.client.readFinalMessage(f.access)).toEqual({ message: 'Verdict: pass\n```json\n{"status":"pass","findings":[]}\n```', model });
  expect(f.frames.filter(frame => frame.method === "command/exec")).toHaveLength(1);
});

test.each([
  { code: -32602, message: "environment registry connect returned 409 Conflict" },
  { code: -32603, message: offlineMessage },
])("an unproven container refusal still refuses the final message: $message", async error => {
  const f = fixture();
  f.respond((frame, socket) => {
    if (frame.method === "command/exec") { socket.receive({ id: frame.id, error }); return; }
    return f.original(frame, socket);
  });
  await expect(f.client.readFinalMessage(f.access)).rejects.toThrow("Codex Cloud");
});

test("a moved head still refuses the final message while the container is reachable", async () => {
  const f = fixture();
  f.respond((frame, socket) => frame.method === "command/exec" ? { exitCode: 0, stdout: "b".repeat(40) + "\n", stderr: "" } : f.original(frame, socket));
  await expect(f.client.readFinalMessage(f.access)).rejects.toThrow("reviewed head changed");
});

test.each(["failed", "interrupted"])("the diff of a %s turn is still exported from its live container", async status => {
  const f = fixture(), patch = Buffer.from("diff --git a/a b/a\n");
  exportedPatch(f, patch);
  const answer = f.current();
  f.respond((frame, socket) => frame.method === "thread/turns/list"
    ? { data: [{ ...turn, status, error: { message: "Provider failure" } }], nextCursor: null } : answer(frame, socket));
  expect(await f.client.readDiff(f.access)).toBe(patch.toString());
});

/* ── The conversation window's read ── */

/** Who the fixture's native sign-in names; an attempt records it when it is submitted. */
const submitter = { environmentPrincipal: hostedCloudPrincipal({ token: "fixture-auth", account: "fixture-routing" }) };

const transcriptItems = (turnId: string, count: number) => Array.from({ length: count }, (_, index) => ({ turnId, startedAtMs: 1_000 * (index + 1), completedAtMs: 1_000 * (index + 1) + 500, item: { type: "agentMessage", id: `item-${index + 1}`, text: `step ${index + 1}` } }));
function transcriptThread(f: ReturnType<typeof fixture>, turns: { id: string; status?: string; items: ReturnType<typeof transcriptItems> }[]) {
  f.respond((frame, socket) => {
    const params = frame.params ?? {};
    if (frame.method === "thread/turns/list") return { data: [...turns].reverse().map(({ id, status }) => ({ id, model, status: status ?? "completed" })), nextCursor: null };
    if (frame.method !== "thread/items/list") return f.original(frame, socket);
    const all = [...turns.find(turn => turn.id === params.turnId)!.items].reverse(), from = Number(params.cursor ?? 0), limit = Number(params.limit);
    return { data: all.slice(from, from + limit), nextCursor: from + limit < all.length ? String(from + limit) : null };
  });
}

test.each(["inProgress", "completed", "failed"])("a transcript of a turn that is %s reads back through every turn to the start, with reads only", async status => {
  const f = fixture();
  transcriptThread(f, [{ id: "turn-part-1", items: transcriptItems("turn-part-1", 2) }, { id: turn.id, status, items: transcriptItems(turn.id, 5) }]);
  const seen: string[] = [];
  let before: string | null = null;
  do {
    const page = await f.client.readTranscript!({ ...f.access, ...submitter, before, limit: 3 });
    seen.push(...page.entries.map(entry => entry.id)); before = page.before;
  } while (before);
  expect(seen).toEqual([5, 4, 3, 2, 1].map(n => `${turn.id}:item-${n}`).concat(["turn-part-1:item-2", "turn-part-1:item-1"]));
  const methods = new Set(f.frames.filter(frame => frame.method).map(frame => frame.method!));
  expect([...methods].sort()).toEqual(["initialize", "initialized", "thread/items/list", "thread/read", "thread/turns/list"]);
  expect([...methods].some(method => method === "thread/resume" || method.startsWith("turn/") || method === "command/exec")).toBe(false);
  expect(f.sockets.every(socket => socket.readyState === 3)).toBe(true);
});

test("a transcript entry carries the item's own times, and a page never asks for more than 100", async () => {
  const f = fixture();
  transcriptThread(f, [{ id: turn.id, items: transcriptItems(turn.id, 1) }]);
  const page = await f.client.readTranscript!({ ...f.access, ...submitter, before: null, limit: 500 });
  expect(page.entries).toEqual([{ id: `${turn.id}:item-1`, at: "1970-01-01T00:00:01.000Z", endedAt: "1970-01-01T00:00:01.500Z", payload: { type: "agentMessage", id: "item-1", text: "step 1" } }]);
  expect(page.who).toBe(submitter.environmentPrincipal);
  expect(f.frames.find(frame => frame.method === "thread/items/list")!.params).toMatchObject({ limit: 100, sortDirection: "desc", turnId: turn.id });
  expect(page.scrub("fixture-auth fixture-routing kept")).toBe("[redacted] [redacted] kept");
});

test("a running turn that lists nothing answers an empty page", async () => {
  const f = fixture();
  transcriptThread(f, [{ id: turn.id, status: "inProgress", items: [] }]);
  expect(await f.client.readTranscript!({ ...f.access, ...submitter, before: null, limit: 100 })).toMatchObject({ entries: [], before: null });
});

test("a transcript under another sign-in is refused before the thread is read", async () => {
  const f = fixture();
  await expect(f.client.readTranscript!({ ...f.access, environmentPrincipal: "f".repeat(64), before: null, limit: 10 })).rejects.toBeInstanceOf(HostedLoginChanged);
  expect(f.frames.some(frame => frame.method?.startsWith("thread/"))).toBe(false);
  await f.client.readTranscript!({ ...f.access, ...submitter, before: null, limit: 10 });
});

test.each(["", "x", "[]", '["../other",null]', '["turn-fixture",""]', '["turn-fixture",7]'])("a transcript position the client did not write is refused: %s", async before => {
  const f = fixture();
  if (!before) return void expect((await f.client.readTranscript!({ ...f.access, ...submitter, before: null, limit: 10 })).before).toBeNull();
  await expect(f.client.readTranscript!({ ...f.access, ...submitter, before, limit: 10 })).rejects.toThrow("transcript position invalid");
  expect(f.frames.some(frame => frame.method === "thread/items/list")).toBe(false);
});

test.each([[{ "retry-after": "30" }, 30_000], [{}, null]] as const)("a refused handshake keeps its 429 wait for the window and its category for the engine: %o", async (headers, wait) => {
  const f = fixture({ socket: () => {
    const socket = Object.assign(new EventEmitter(), { readyState: 0, send() {}, terminate() { socket.emit("close"); } });
    queueMicrotask(() => socket.emit("unexpected-response", {}, { statusCode: 429, headers, resume() {} }));
    return socket as unknown as WebSocket;
  } });
  const error = await f.client.readTranscript!({ ...f.access, ...submitter, before: null, limit: 10 }).catch(error => error);
  expect(error).toBeInstanceOf(HostedRateLimit);
  expect(error.retryAfterMs).toBe(wait);
  const polled = await f.client.poll(f.access).catch(error => error);
  expect({ message: polled.message, category: polled.category }).toEqual({ message: "Codex Cloud handshake refused", category: "account-limit" });
});

test("a frame over the socket's byte limit is told apart from a lost socket, and both stay unavailable", async () => {
  for (const [code, expected] of [["WS_ERR_UNSUPPORTED_MESSAGE_LENGTH", true], ["ECONNRESET", false]] as const) {
    const f = fixture();
    f.respond((frame, socket) => {
      if (frame.method !== "thread/items/list") return f.original(frame, socket);
      socket.emit("error", Object.assign(new Error("fixture"), { code }));
      return undefined;
    });
    const error = await f.client.readTranscript!({ ...f.access, ...submitter, before: null, limit: 10 }).catch(error => error);
    expect({ large: error instanceof HostedReplyTooLarge, category: error.category }).toEqual({ large: expected, category: "unavailable" });
  }
});

test("an item-list throttle rests both transcript windows for its delay, or a minute", async () => {
  for (const [error, wait] of [
    [{ code: 429, message: "slow down", data: { retryAfterMs: 45_000 } }, 45_000],
    [{ code: -32000, message: "slow down", data: { codexErrorInfo: "rateLimitExceeded", retry_after: 90 } }, 90_000],
    [{ code: -32000, message: "slow down", data: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } } }, 60_000],
    [{ code: -32000, message: "slow down", data: { code: "rateLimitExceeded" } }, 60_000],
  ] as const) {
    const f = fixture();
    f.respond((frame, socket) => {
      if (frame.method !== "thread/items/list") return f.original(frame, socket);
      socket.receive({ id: frame.id, error } as never);
      return undefined;
    });
    let clock = 1_000_000;
    const lane = { id: "lane-1", project: "p", stages: [{ id: "review", kind: "run", runtime: "codex-cloud", effectiveRole: { model } }], closedAt: null, runs: [{ stageId: "review", attempts: [{ n: 1, state: "running", startedAt: "2026-11-01T00:00:00.000Z",
      completedAt: null, effectiveRole: { model }, definition: { runtime: "codex-cloud" }, cloud: { phase: "polling", taskId: f.access.taskId, thread: f.access.thread, environmentId: f.access.environmentId, branch: f.access.branch, headSha, ...submitter } }] }] } as unknown as Pipeline;
    const read = createCloudTranscriptReader({ pipeline: () => lane, client: () => f.client, account: () => f.access.account, now: () => clock });
    const window = (limit: number) => read({ pipelineId: "lane-1", stageId: "review", attempt: 1, before: null, limit, signal: new AbortController().signal }).catch(error => error);
    expect(await window(100)).toMatchObject({ code: "rate_limited", retryAfterMs: wait });
    const asked = () => f.frames.filter(frame => frame.method === "thread/items/list").length;
    clock += wait - 1;
    expect(await window(30)).toMatchObject({ code: "rate_limited", retryAfterMs: 1 });
    expect([asked(), f.sockets.length]).toEqual([1, 1]);
    clock += 1;
    await window(30);
    expect(asked()).toBe(2);
  }
});

test("a throttled RPC reads to the engine as it did, and a spent quota is no throttle", async () => {
  const f = fixture();
  let info = "rateLimitExceeded";
  f.respond((frame, socket) => {
    if (frame.method !== "thread/turns/list") return f.original(frame, socket);
    socket.receive({ id: frame.id, error: { code: -32000, message: "slow down", data: { codexErrorInfo: info } } } as never);
    return undefined;
  });
  const polled = await f.client.poll(f.access).catch(error => error);
  expect(polled).toBeInstanceOf(HostedRpcRefusal);
  expect({ category: polled.category, refusal: polled.refusal }).toEqual({ category: "account-limit", refusal: "account-limit" });
  const watched = await f.client.readTranscript!({ ...f.access, ...submitter, before: null, limit: 10 }).catch(error => error);
  expect(watched).toBeInstanceOf(HostedRateLimit);
  expect({ message: watched.message, category: watched.category }).toEqual({ message: polled.message, category: polled.category });
  info = "usageLimitExceeded";
  expect(await f.client.readTranscript!({ ...f.access, ...submitter, before: null, limit: 10 }).catch(error => error)).toBeInstanceOf(HostedRpcRefusal);
});

test("a whole session is read back on one connection, 100 items to a page and turn after turn, up to the steps asked for", async () => {
  const f = fixture();
  transcriptThread(f, [{ id: "turn-part-1", items: transcriptItems("turn-part-1", 2) }, { id: turn.id, items: transcriptItems(turn.id, 720) }]);
  const asked = () => f.frames.filter(frame => frame.method === "thread/items/list").map(frame => frame.params!.limit);
  const first = await f.client.readTranscript!({ ...f.access, ...submitter, before: null, limit: 450 });
  expect({ entries: first.entries.length, asked: asked(), sockets: f.sockets.length }).toEqual({ entries: 450, asked: [100, 100, 100, 100, 50], sockets: 1 });
  f.frames.length = 0;
  const rest = await f.client.readTranscript!({ ...f.access, ...submitter, before: first.before, limit: 500 });
  expect({ entries: rest.entries.length, last: rest.entries.at(-1)!.id, before: rest.before, asked: asked(), sockets: f.sockets.length }).toEqual({ entries: 272, last: "turn-part-1:item-1", before: null, asked: [100, 100, 100, 100], sockets: 2 });
});

test("an attempt with no record of its sign-in is refused before anything is asked", async () => {
  const f = fixture();
  await expect(f.client.readTranscript!({ ...f.access, before: null, limit: 10 })).rejects.toBeInstanceOf(HostedSubmitterUnknown);
  expect([f.authCalls(), f.sockets.length]).toEqual([0, 0]);
});

test("whom the native sign-in names is asked once for an unchanged file, and an answer that did not come is no answer", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-sign-in-")), file = path.join(home, "auth.json"), here = { account: { ...account, home }, signal: new AbortController().signal };
  try {
    let asked = 0, answer = async () => ({ token: "fixture-auth", account: "fixture-routing" });
    const { client } = fixture({ authenticate: () => { asked++; return answer(); } }), signedIn = () => client.signedIn!(here);
    expect(await signedIn()).toEqual({ state: "nobody" });
    expect(asked).toBe(0);
    fs.writeFileSync(file, "one");
    for (let times = 0; times < 2; times++) expect(await signedIn()).toEqual({ state: "somebody", who: submitter.environmentPrincipal });
    expect(asked).toBe(1);
    // Offline, an unchanged file reuses the last answer and a changed one has none.
    answer = async () => { throw new Error("Codex Cloud native authentication stopped"); };
    expect(await signedIn()).toEqual({ state: "somebody", who: submitter.environmentPrincipal });
    fs.writeFileSync(file, "another");
    expect(await signedIn()).toEqual({ state: "unknown" });
    answer = async () => { throw new CodexSignedOutError(); };
    expect(await signedIn()).toEqual({ state: "nobody" });
    answer = async () => { throw new Error("Codex Cloud requires an existing ChatGPT sign-in"); };
    expect(await signedIn()).toEqual({ state: "somebody", who: null });
    // A read under either is told apart from a provider that did not answer.
    expect(await client.readTranscript!({ ...fixture().access, ...submitter, before: null, limit: 1 }).catch(error => error)).toBeInstanceOf(HostedSignedOut);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

/** A native CLI as far as its sign-in goes: like the real one it names nobody under a provider that needs no OpenAI sign-in. */
function nativeCli(folder: string): string {
  const file = path.join(folder, "codex");
  fs.writeFileSync(file, `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path"), home = process.env.CODEX_HOME;
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const custom = fs.readFileSync(path.join(home, "config.toml"), "utf8").includes("model_provider");
  let token = null;
  try { token = JSON.parse(fs.readFileSync(path.join(home, "auth.json"), "utf8")).token ?? null; } catch {}
  const result = method !== "getAuthStatus" ? {} : custom ? { authMethod: null, authToken: null, requiresOpenaiAuth: false }
    : { authMethod: token ? "chatgpt" : null, authToken: token, requiresOpenaiAuth: true };
  process.stdout.write(JSON.stringify({ id, result }) + "\\n");
}).on("close", () => process.exit(0));
`, { mode: 0o755 });
  return file;
}
const named = (subject: string) => ["h", Buffer.from(JSON.stringify({ sub: subject, "https://api.openai.com/auth": { chatgpt_account_id: "fixture-routing" } })).toString("base64url"), "s"].join(".");

test("a provider that needs no OpenAI sign-in leaves it unknown who is signed in, and never answers that nobody is", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-native-")), config = path.join(home, "config.toml"), auth = path.join(home, "auth.json");
  const env = { ...account.env, LLV_CODEX_BINARY: nativeCli(home) }, here = { account: { ...account, home, env }, signal: new AbortController().signal };
  const client = () => fixture({ authenticate: hostedCloudDependencies.authenticate }).client, who = (subject: string) => hostedCloudPrincipal({ token: named(subject), account: "fixture-routing" });
  try {
    fs.writeFileSync(config, ""); fs.writeFileSync(auth, JSON.stringify({ token: named("person-b") }));
    expect(await client().signedIn!(here)).toEqual({ state: "somebody", who: who("person-b") });
    fs.writeFileSync(config, 'model_provider = "other"\n');
    expect(await client().signedIn!(here)).toEqual({ state: "unknown" });
    expect(await hostedCloudDependencies.authenticate(here.account, here.signal).catch(error => error)).toBeInstanceOf(CodexSignInUnnamedError);
    // A file without a sign-in is nobody only where native auth would need one.
    fs.writeFileSync(auth, "{}");
    expect(await client().signedIn!(here)).toEqual({ state: "unknown" });
    fs.writeFileSync(config, "");
    expect(await client().signedIn!(here)).toEqual({ state: "nobody" });
    // A sign-in kept outside the file is asked for: neither its absence nor its age says who it is.
    fs.rmSync(auth);
    expect(await client().signedIn!(here)).toEqual({ state: "nobody" });
    fs.writeFileSync(config, 'cli_auth_credentials_store = "keyring"\n');
    const outside = fixture({ authenticate: async () => ({ token: named("person-b"), account: "fixture-routing" }) }).client;
    expect(await outside.signedIn!(here)).toEqual({ state: "somebody", who: who("person-b") });
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}, 30_000);

test("the last confirmed sign-in outlives the client for its unchanged file, whichever call confirmed it, and a damaged memory asks again", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-memory-")), auth = path.join(home, "auth.json"), memory = path.join(home, "state", "sign-ins.json");
  const here = { account: { ...account, home }, signal: new AbortController().signal }, known = { state: "somebody", who: submitter.environmentPrincipal } as const;
  let asked = 0, silent = false, during = () => {};
  const next = (owns = true) => { const f = fixture({ authenticate: async () => { asked++; during(); if (silent) throw new Error("Codex Cloud native authentication stopped"); return { token: "fixture-auth", account: "fixture-routing" }; }, signIns: signInMemory(() => memory, () => owns) }); return f; };
  try {
    fs.writeFileSync(auth, "one");
    // A Viewer that does not own traffic writes nothing.
    await next(false).client.signedIn!(here);
    expect(fs.existsSync(memory)).toBe(false);
    // An ordinary read of the conversation confirms it as well.
    const reading = next(); transcriptThread(reading, [{ id: turn.id, items: transcriptItems(turn.id, 1) }]);
    await reading.client.readTranscript!({ ...reading.access, ...submitter, account: here.account, before: null, limit: 1 });
    silent = true; asked = 0;
    expect([await next().client.signedIn!(here), asked]).toEqual([known, 0]);
    // Another file, a file replaced while it was read, and a memory that cannot be read are all asked about.
    fs.writeFileSync(auth, "other");
    expect(await next().client.signedIn!(here)).toEqual({ state: "unknown" });
    silent = false; during = () => fs.writeFileSync(auth, "renewed-meanwhile");
    await next().client.signedIn!(here);
    during = () => {}; silent = true;
    expect(await next().client.signedIn!(here)).toEqual({ state: "unknown" });
    silent = false; await next().client.signedIn!(here); silent = true;
    expect(await next().client.signedIn!(here)).toEqual(known);
    // A client that remembers an older file takes the newer answer another one wrote.
    const older = next();
    await older.client.signedIn!(here);
    fs.writeFileSync(auth, "renewed-elsewhere");
    silent = false; await next().client.signedIn!(here); silent = true;
    expect(await older.client.signedIn!(here)).toEqual(known);
    for (const damaged of ["{", "null", '{"v":2,"homes":{}}', JSON.stringify({ v: 1, homes: { x: { version: 1, who: "y" } } })]) {
      fs.writeFileSync(memory, damaged);
      expect(await next().client.signedIn!(here)).toEqual({ state: "unknown" });
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
