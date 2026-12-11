import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { request as httpRequest } from "node:http";
import { createServer as createTcpServer, connect, type Server as TcpServer, type Socket } from "node:net";
import { NextRequest } from "next/server";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { discovery, grant, jwks, label, modelsUrl, now, planFixture, synth, until } from "@/lib/chatgptPlan/plan.fixture";
import { PlanSession } from "@/lib/chatgptPlan/session";
import { claimInstall, createInvite, redeemJoin } from "@/lib/team/members";
import { MEMBER_COOKIE } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { DELETE, GET, POST } from "./route";

const globals = globalThis as typeof globalThis & { __delegatusChatGPTPlan?: PlanSession };
const origin = "http://127.0.0.1:8898";
let f: ReturnType<typeof planFixture>;
const staging = process.env.LLV_STAGING;
const formerState = process.env.LLV_STATE_DIR;
const formerClient = process.env.LLV_CHATGPT_PLAN_CLIENT_ID;
let nonce: string | undefined;
const raw = (method: string, body?: unknown, headers: Record<string, string> = {}, cookie?: string) =>
  new NextRequest(`${origin}/api/chatgpt-plan`, { method, headers: { host: new URL(origin).host, origin,
    "content-type": "application/json", cookie: cookie ?? `llv_operator=${soloBrowserSession()}`, ...headers },
  body: body === undefined ? undefined : JSON.stringify(body) });

beforeEach(() => {
  delete process.env.LLV_STAGING;
  process.env.LLV_CHATGPT_PLAN_CLIENT_ID = "dynamic_agent_client";
  f = planFixture(url => {
    if (url === discovery.jwks_uri) return jwks();
    if (url === discovery.token_endpoint) return Response.json(grant(nonce));
    if (url === modelsUrl) return Response.json({ models: [] });
    if (url === discovery.revocation_endpoint) return new Response(null, { status: 200 });
    throw new Error("Unexpected fixture route");
  });
  globals.__delegatusChatGPTPlan = new PlanSession(f.store, f.oidc, () => now);
  process.env.LLV_STATE_DIR = f.root;
  resetTeamStoreForTests();
});

afterEach(() => {
  globals.__delegatusChatGPTPlan?.oauth.cancel();
  delete globals.__delegatusChatGPTPlan;
  if (staging === undefined) delete process.env.LLV_STAGING; else process.env.LLV_STAGING = staging;
  if (formerState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = formerState;
  if (formerClient === undefined) delete process.env.LLV_CHATGPT_PLAN_CLIENT_ID; else process.env.LLV_CHATGPT_PLAN_CLIENT_ID = formerClient;
  resetTeamStoreForTests();
  f.dispose();
});

const signIn = async (headers: Record<string, string> = {}) => {
  const start = await POST(raw("POST", { action: "sign-in" }, headers));
  expect(start.status).toBe(200);
  const authorize = new URL((await start.json()).authorizeUrl).searchParams;
  nonce = authorize.get("nonce")!;
  return authorize;
};
/** The address a browser shows after OpenAI redirects it to the attempt's loopback callback. */
const pageAddress = (authorize: URLSearchParams, overrides: Record<string, string | null> = {}) => {
  const target = new URL(authorize.get("redirect_uri")!);
  target.search = new URLSearchParams({ code: synth("code"), state: authorize.get("state")!, client_id: "issued-fixture" }).toString();
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) target.searchParams.delete(key); else target.searchParams.set(key, value);
  }
  return target.href;
};
const paste = (address: unknown, headers: Record<string, string> = {}, cookie?: string) =>
  POST(raw("POST", { action: "paste", address }, headers, cookie));
const exchanges = () => f.requests.filter(entry => entry.url === discovery.token_endpoint);
const status = async (headers: Record<string, string> = {}) => (await GET(raw("GET", undefined, headers))).json();

test("with no setting the row offers sign-in with OpenAI's open-source registration entry point", async () => {
  delete process.env.LLV_CHATGPT_PLAN_CLIENT_ID;
  const read = await GET(raw("GET"));
  expect(read.headers.get("cache-control")).toBe("no-store");
  expect(await read.json()).toMatchObject({ state: "not_connected" });
  const authorize = await signIn();
  expect(authorize.get("client_id")).toBe("dynamic_agent_client");
  expect(authorize.get("agent_name_hint")).toBe("Delegatus");
  expect(authorize.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*\/auth\/callback$/);
  expect(await status()).toMatchObject({ state: "connecting", awaitingCallback: true });
});

test("an issued client ID in the setting overrides the entry point", async () => {
  process.env.LLV_CHATGPT_PLAN_CLIENT_ID = "issued-fixture";
  const authorize = await signIn();
  expect(authorize.get("client_id")).toBe("issued-fixture");
  expect(authorize.has("agent_name_hint")).toBe(false);
});

test("off turns the feature off and staging stays closed", async () => {
  process.env.LLV_CHATGPT_PLAN_CLIENT_ID = "off";
  expect(await status()).toEqual({ state: "off" });
  for (const action of ["sign-in", "acknowledge", "replace-registration"] as const) {
    expect((await POST(raw("POST", { action }))).status).toBe(409);
  }
  expect((await paste("http://127.0.0.1:1/auth/callback?state=x&code=y")).status).toBe(409);
  expect((await DELETE(raw("DELETE"))).status).toBe(409);
  f.seed();
  const saved = await f.store.credentials();
  expect((await DELETE(raw("DELETE"))).status).toBe(409);
  expect(await f.store.credentials()).toEqual(saved);
  expect(await f.store.read("host")).toBeUndefined();
  expect(f.requests).toHaveLength(0);

  delete process.env.LLV_CHATGPT_PLAN_CLIENT_ID;
  process.env.LLV_STAGING = "1";
  expect(await status()).toEqual({ state: "off_staging" });
  expect((await POST(raw("POST", { action: "sign-in" }))).status).toBe(409);
  expect((await DELETE(raw("DELETE"))).status).toBe(409);
  expect(f.requests).toHaveLength(0);
});

test("cancel reports an unconfirmed OAuth exchange outcome", async () => {
  const session = globals.__delegatusChatGPTPlan!;
  const cancel = spyOn(session.oauth, "cancel").mockResolvedValue(false);
  const response = await POST(raw("POST", { action: "cancel" }));
  expect(await response.json()).toEqual({ ok: true, revocationConfirmed: false });
  cancel.mockRestore();
});

test("a browser on another computer signs in and finishes from the pasted address", async () => {
  const saved = process.env.LLV_TS_HOST;
  const host = "viewer.example";
  process.env.LLV_TS_HOST = host;
  const logs = spyOn(console, "info").mockImplementation(() => {});
  try {
    const remote = { host, origin: `https://${host}` };
    expect(await status(remote)).toMatchObject({ state: "not_connected" });
    const authorize = await signIn(remote);
    expect(await status(remote)).toMatchObject({ state: "connecting", awaitingCallback: true });
    const address = pageAddress(authorize);
    const answer = await paste(address, remote);
    expect(answer.status).toBe(200);
    const text = await answer.text();
    expect(JSON.parse(text)).toEqual({ ok: true });
    expect(await status(remote)).toMatchObject({ state: "connected", account: { email: label } });
    expect(exchanges()).toHaveLength(1);
    const form = exchanges()[0].init?.body as URLSearchParams;
    expect(form.get("redirect_uri")).toBe(authorize.get("redirect_uri"));
    expect(form.get("code")).toBe(synth("code"));
    expect(form.get("client_id")).toBe("issued-fixture");
    // The page reached on the other computer cannot be used twice.
    expect(await (await paste(address, remote)).json()).toEqual({ reason: "paste_no_attempt" });
    expect(exchanges()).toHaveLength(1);
    const output = JSON.stringify([text, logs.mock.calls]);
    for (const secret of [address, synth("code"), authorize.get("state")!, synth("access"), synth("refresh")]) expect(output).not.toContain(secret);
    expect(JSON.stringify(await f.store.credentials())).not.toContain(synth("code"));
  } finally {
    logs.mockRestore();
    if (saved === undefined) delete process.env.LLV_TS_HOST; else process.env.LLV_TS_HOST = saved;
  }
});

test("a Host rewritten to 127.0.0.1 still gets the paste field, and the loopback callback still works", async () => {
  // A reverse proxy can send a remote browser's request with a loopback Host.
  const authorize = await signIn({ host: "127.0.0.1:8898" });
  expect(await status({ host: "127.0.0.1:8898" })).toMatchObject({ state: "connecting", awaitingCallback: true });
  expect((await fetch(pageAddress(authorize))).status).toBe(200);
  await until(() => globals.__delegatusChatGPTPlan?.oauth.pending === false);
  expect(await status()).toMatchObject({ state: "connected" });
  expect(await status()).not.toHaveProperty("awaitingCallback");
});

/**
 * `ssh -N -L <port>:127.0.0.1:<port> <server>` as the person's computer runs it:
 * a local listener whose bytes reach the attempt's listener unchanged. The
 * forwarder takes port 0 here because the real port is busy on this machine;
 * the browser still sends the redirect's own Host, as it would through SSH.
 */
async function sshStyleTunnel(remotePort: number) {
  const sockets = new Set<Socket>();
  const server: TcpServer = createTcpServer(local => {
    const remote = connect({ host: "127.0.0.1", port: remotePort });
    for (const socket of [local, remote]) { sockets.add(socket); socket.on("error", () => { local.destroy(); remote.destroy(); }); }
    local.pipe(remote).pipe(local);
  });
  await new Promise<void>(resolve => server.listen({ host: "127.0.0.1", port: 0 }, resolve));
  const port = (server.address() as { port: number }).port;
  /** The browser's request for the page OpenAI redirected it to, sent into the tunnel. */
  const open = (address: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const target = new URL(address);
    const req = httpRequest({ host: "127.0.0.1", port, path: target.pathname + target.search, headers: { host: target.host } }, res => {
      let body = "";
      res.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject).end();
  });
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };
  return { open, close };
}

test("a remote browser's SSH tunnel to the current attempt's port finishes sign-in; an earlier attempt's port does not", async () => {
  const saved = process.env.LLV_TS_HOST;
  const host = "viewer.example";
  process.env.LLV_TS_HOST = host;
  const remote = { host, origin: `https://${host}` };
  const logs = spyOn(console, "info").mockImplementation(() => {});
  const tunnels: Array<Awaited<ReturnType<typeof sshStyleTunnel>>> = [];
  const held = createTcpServer(socket => socket.destroy());
  try {
    const first = await POST(raw("POST", { action: "sign-in" }, remote));
    const firstBody = await first.json() as { authorizeUrl: string; callbackPort: number };
    const firstAuthorize = new URL(firstBody.authorizeUrl).searchParams;
    // The answer that starts the attempt already names its port, before any tab opens.
    expect(firstBody.callbackPort).toBe(Number(new URL(firstAuthorize.get("redirect_uri")!).port));
    expect(await status(remote)).toMatchObject({ state: "connecting", awaitingCallback: true, callbackPort: firstBody.callbackPort });
    expect((await POST(raw("POST", { action: "cancel" }, remote))).status).toBe(200);
    // The cancelled attempt's listener is gone: a tunnel to its port reaches nothing.
    const stale = await sshStyleTunnel(firstBody.callbackPort);
    tunnels.push(stale);
    await expect(stale.open(pageAddress(firstAuthorize))).rejects.toThrow();
    // Held by someone else meanwhile, so the next attempt cannot be given the same port.
    await new Promise<void>((resolve, reject) => { held.once("error", reject).listen({ host: "127.0.0.1", port: firstBody.callbackPort }, resolve); });

    const authorize = await signIn(remote);
    const port = Number(new URL(authorize.get("redirect_uri")!).port);
    const current = await status(remote);
    expect(current).toMatchObject({ state: "connecting", callbackPort: port });
    expect(port).not.toBe(firstBody.callbackPort);
    const tunnel = await sshStyleTunnel(current.callbackPort);
    tunnels.push(tunnel);
    // The earlier attempt's page, carried to the current port, is refused and sends nothing.
    const foreign = new URL(pageAddress(firstAuthorize));
    foreign.port = String(port);
    expect((await tunnel.open(foreign.href)).status).toBe(400);
    expect(exchanges()).toHaveLength(0);
    expect(await status(remote)).toMatchObject({ state: "connecting", awaitingCallback: true });

    const reached = await tunnel.open(pageAddress(authorize));
    expect(reached).toEqual({ status: 200, body: "Return to Delegatus. You can close this tab." });
    await until(() => globals.__delegatusChatGPTPlan?.oauth.pending === false);
    expect(await status(remote)).toMatchObject({ state: "connected", account: { email: label } });
    expect(await status(remote)).not.toHaveProperty("callbackPort");
    expect(exchanges()).toHaveLength(1);
    expect((exchanges()[0].init?.body as URLSearchParams).get("redirect_uri")).toBe(authorize.get("redirect_uri"));
    // Nothing logged carries the callback's parameters.
    const output = JSON.stringify(logs.mock.calls);
    for (const secret of [synth("code"), authorize.get("state")!, firstAuthorize.get("state")!]) expect(output).not.toContain(secret);
  } finally {
    for (const tunnel of tunnels) await tunnel.close();
    if (held.listening) await new Promise<void>(resolve => held.close(() => resolve()));
    logs.mockRestore();
    if (saved === undefined) delete process.env.LLV_TS_HOST; else process.env.LLV_TS_HOST = saved;
  }
});

test("wrong, foreign and cut addresses are refused in words and leave the attempt pending", async () => {
  const authorize = await signIn();
  const redirect = new URL(authorize.get("redirect_uri")!);
  const otherPort = new URL(pageAddress(authorize));
  otherPort.port = String(Number(redirect.port) === 65_535 ? 1 : Number(redirect.port) + 1);
  const wrongPath = new URL(pageAddress(authorize));
  wrongPath.pathname = "/callback";
  const doubled = new URL(pageAddress(authorize));
  doubled.searchParams.append("state", authorize.get("state")!);
  const cases: Array<[unknown, string]> = [
    ["not an address", "paste_invalid"],
    [42, "paste_invalid"],
    ["x".repeat(5_000), "paste_invalid"],
    [pageAddress(authorize).replace("http://127.0.0.1", "http://localhost"), "paste_invalid"],
    [pageAddress(authorize).replace("http://", "https://"), "paste_invalid"],
    [pageAddress(authorize).replace("http://", "http://user@"), "paste_invalid"],
    [pageAddress(authorize).replace("/auth/callback", "/auth/x/../callback"), "paste_invalid"],
    [wrongPath.href, "paste_invalid"],
    [otherPort.href, "paste_other_attempt"],
    [pageAddress(authorize, { state: "another-attempt" }), "paste_other_attempt"],
    [doubled.href, "paste_other_attempt"],
    [pageAddress(authorize, { state: null }), "paste_incomplete"],
    [pageAddress(authorize, { code: null }), "paste_incomplete"],
    [pageAddress(authorize, { client_id: null }), "paste_incomplete"],
  ];
  for (const [address, reason] of cases) {
    const answer = await paste(address);
    expect([address, answer.status, await answer.json()]).toEqual([address, 400, { reason }]);
  }
  expect((await POST(raw("POST", { action: "paste" }))).status).toBe(400);
  expect((await POST(raw("POST", { action: "cancel", address: pageAddress(authorize) }))).status).toBe(400);
  expect(exchanges()).toHaveLength(0);
  expect(await status()).toMatchObject({ state: "connecting", awaitingCallback: true });
  // Copied without its scheme, the right address still finishes the same attempt.
  expect((await paste(pageAddress(authorize).replace("http://", ""))).status).toBe(200);
  expect(await status()).toMatchObject({ state: "connected" });
  expect(exchanges()).toHaveLength(1);
});

test("a declined sign-in pasted back ends the attempt without an exchange", async () => {
  const authorize = await signIn();
  expect((await paste(pageAddress(authorize, { error: "access_denied", code: null, client_id: null }))).status).toBe(200);
  expect(await status()).toMatchObject({ state: "not_connected", reason: "declined" });
  expect(exchanges()).toHaveLength(0);
});

test("an address pasted after the attempt expired is refused and sends nothing", async () => {
  let clock = now;
  globals.__delegatusChatGPTPlan = new PlanSession(f.store, f.oidc, () => clock);
  const authorize = await signIn();
  clock += 10 * 60_000;
  expect(await (await paste(pageAddress(authorize))).json()).toEqual({ reason: "paste_no_attempt" });
  expect(await status()).toMatchObject({ state: "not_connected", reason: "expired" });
  expect(exchanges()).toHaveLength(0);
  await expect(fetch(pageAddress(authorize))).rejects.toThrow();
});

test("a member and an agent cannot paste an address, and the owner's attempt keeps waiting", async () => {
  const store = teamStore();
  const owner = claimInstall(store, "Owner fixture", { surface: "desktop", browser: "chrome" });
  const member = redeemJoin(store, createInvite(store, owner.member, null).code, "Member fixture", { surface: "phone", browser: "safari" });
  const start = await POST(raw("POST", { action: "sign-in" }, {}, `${MEMBER_COOKIE}=${owner.cookie}`));
  expect(start.status).toBe(200);
  const authorize = new URL((await start.json()).authorizeUrl).searchParams;
  nonce = authorize.get("nonce")!;
  const address = pageAddress(authorize);
  const agent = { "x-llv-spawn-capability": "a".repeat(43) };
  expect((await paste(address, agent, `${MEMBER_COOKIE}=${owner.cookie}`)).status).toBe(403);
  expect((await paste(address, {}, `${MEMBER_COOKIE}=${member.cookie}`)).status).toBe(403);
  expect(exchanges()).toHaveLength(0);
  expect(globals.__delegatusChatGPTPlan!.oauth.awaitingCallback).toBe(true);
  expect((await paste(address, {}, `${MEMBER_COOKIE}=${owner.cookie}`)).status).toBe(200);
  expect(exchanges()).toHaveLength(1);
});

test("the owner's status names the page of the attempt that waits, and no one else's answer does", async () => {
  const store = teamStore();
  const owner = claimInstall(store, "Owner fixture", { surface: "desktop", browser: "chrome" });
  const member = redeemJoin(store, createInvite(store, owner.member, null).code, "Member fixture", { surface: "phone", browser: "safari" });
  const asOwner = `${MEMBER_COOKIE}=${owner.cookie}`;
  const asMember = `${MEMBER_COOKIE}=${member.cookie}`;
  const read = async (cookie: string) => (await GET(raw("GET", undefined, {}, cookie))).json();
  const start = async () => (await (await POST(raw("POST", { action: "sign-in" }, {}, asOwner))).json()) as { authorizeUrl: string; callbackPort: number };

  const first = await start();
  expect(await read(asOwner)).toMatchObject({ awaitingCallback: true, callbackPort: first.callbackPort, pendingAuthorizeUrl: first.authorizeUrl });
  expect(await read(asMember)).toEqual({ state: "connecting" });
  expect((await POST(raw("POST", { action: "cancel" }, {}, asOwner))).status).toBe(200);
  expect(await read(asOwner)).not.toHaveProperty("pendingAuthorizeUrl");

  const second = await start();
  expect(second.authorizeUrl).not.toBe(first.authorizeUrl);
  expect(await read(asOwner)).toMatchObject({ pendingAuthorizeUrl: second.authorizeUrl });
  const authorize = new URL(second.authorizeUrl).searchParams;
  nonce = authorize.get("nonce")!;
  expect((await paste(pageAddress(authorize), {}, asOwner)).status).toBe(200);
  const finished = await read(asOwner);
  expect(finished).toMatchObject({ state: "connected" });
  expect(finished).not.toHaveProperty("pendingAuthorizeUrl");
});

test("after succession the new generation refuses the old attempt's address and finishes its own", async () => {
  const before = globals.__delegatusChatGPTPlan!;
  const old = await signIn();
  // The demoted generation's attempt lives only in its memory.
  globals.__delegatusChatGPTPlan = new PlanSession(f.store, f.oidc, () => now);
  try {
    expect(await status()).toMatchObject({ state: "not_connected" });
    expect(await (await paste(pageAddress(old))).json()).toEqual({ reason: "paste_no_attempt" });
    const fresh = await signIn();
    expect(await (await paste(pageAddress(old))).json()).toEqual({ reason: "paste_other_attempt" });
    expect(exchanges()).toHaveLength(0);
    expect((await paste(pageAddress(fresh))).status).toBe(200);
    expect(await status()).toMatchObject({ state: "connected" });
    expect(exchanges()).toHaveLength(1);
    const connected = await f.store.credentials();
    // The old generation's own listener can no longer replace the connection.
    nonce = old.get("nonce")!;
    expect((await fetch(pageAddress(old))).status).toBe(200);
    await until(() => !before.oauth.pending);
    expect(before.oauth.reason).toBe("busy");
    expect(await f.store.credentials()).toEqual(connected);
  } finally { await before.oauth.cancel(); }
});

test("agent and member controls are refused and a member sees only a state", async () => {
  f.seed();
  const agent = { "x-llv-spawn-capability": "a".repeat(43) };
  expect((await GET(raw("GET", undefined, agent))).status).toBe(403);
  expect((await POST(raw("POST", { action: "cancel" }, agent))).status).toBe(403);
  expect((await DELETE(raw("DELETE", undefined, agent))).status).toBe(403);
  const store = teamStore();
  const owner = claimInstall(store, "Owner fixture", { surface: "desktop", browser: "chrome" });
  const member = redeemJoin(store, createInvite(store, owner.member, null).code, "Member fixture", { surface: "phone", browser: "safari" });
  const cookie = `${MEMBER_COOKIE}=${member.cookie}`;
  expect(await (await GET(raw("GET", undefined, {}, cookie))).json()).toEqual({ state: "connected" });
  for (const action of ["sign-in", "enable-plan", "cancel", "acknowledge"]) {
    expect((await POST(raw("POST", { action }, {}, cookie))).status).toBe(403);
  }
  expect((await DELETE(raw("DELETE", undefined, {}, cookie))).status).toBe(403);
  expect(f.requests).toHaveLength(0);
});

test("authorized flow answers from an allowlist and keeps all credentials out of console output", async () => {
  const logs = spyOn(console, "info").mockImplementation(() => {});
  try {
    const results = [];
    const start = await POST(raw("POST", { action: "sign-in" }));
    expect(start.status).toBe(200);
    const signed = await start.text();
    results.push(signed);
    const authorize = new URL(JSON.parse(signed).authorizeUrl);
    nonce = authorize.searchParams.get("nonce")!;
    const target = new URL(authorize.searchParams.get("redirect_uri")!);
    target.search = new URLSearchParams({ state: authorize.searchParams.get("state")!, code: synth("code"), client_id: "issued-fixture" }).toString();
    let resumeRead!: () => void;
    let beganRead = false, captured = false;
    const held = new Promise<void>(resolve => { resumeRead = resolve; });
    const read = f.store.credentials.bind(f.store);
    const probe = spyOn(f.store, "credentials").mockImplementation(async () => {
      if (beganRead) return read();
      beganRead = true;
      const snapshot = await read();
      captured = true;
      await held;
      return snapshot;
    });
    const pending = GET(raw("GET"));
    try {
      await until(() => captured);
      results.push(await (await fetch(target)).text());
      await until(() => globals.__delegatusChatGPTPlan?.oauth.pending === false);
      resumeRead();
      expect(await (await pending).json()).toMatchObject({ state: "connecting" });
    } finally {
      resumeRead();
      probe.mockRestore();
    }
    const status = await (await GET(raw("GET"))).text();
    results.push(status);
    expect(JSON.parse(status)).toMatchObject({ state: "connected", account: { email: label }, planModels: { voiceBackend: false } });
    const form = f.requests.find(entry => entry.url === discovery.token_endpoint)?.init?.body as URLSearchParams;
    results.push(await (await DELETE(raw("DELETE"))).text());
    const joined = JSON.stringify([results, logs.mock.calls]);
    for (const sensitive of [synth("access"), synth("refresh"), synth("code"), grant(nonce).id_token, form.get("code_verifier")!]) {
      expect(joined).not.toContain(sensitive);
    }
  } finally { logs.mockRestore(); }
});
