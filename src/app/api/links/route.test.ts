import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { NextRequest } from "next/server";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { claimInstall } from "@/lib/team/members";
import { readPeers, writePeers } from "@/lib/links/state";
import { MEMBER_COOKIE, mintSession } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { proxy } from "@/proxy";
import { POST as selfCheckRoute } from "@/app/api/peer/v1/self-check/route";

import { GET, PATCH, POST } from "./route";

const names = ["LLV_STATE_DIR", "XDG_CONFIG_HOME", "LLV_TOKEN", "LLV_PUBLIC_HOST", "HOSTNAME"] as const;
const prior = Object.fromEntries(names.map((name) => [name, process.env[name]]));
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-links-api-"));
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  process.env.LLV_STATE_DIR = path.join(root, "state");
  resetTeamStoreForTests();
  delete process.env.LLV_TOKEN;
  delete process.env.LLV_PUBLIC_HOST;
  delete process.env.HOSTNAME;
});
afterEach(() => {
  resetTeamStoreForTests();
  for (const name of names) {
    if (prior[name] === undefined) delete process.env[name]; else process.env[name] = prior[name];
  }
  fs.rmSync(root, { recursive: true, force: true });
});

const request = (body: object) => new NextRequest("http://localhost/api/links", {
  method: "POST", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify(body),
});

async function answerSelfCheck(incoming: http.IncomingMessage, outgoing: http.ServerResponse): Promise<void> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) if (typeof value === "string") headers.set(name, value);
  const reply = selfCheckRoute(new NextRequest(`http://localhost${incoming.url}`, { method: "POST", headers }));
  outgoing.writeHead(reply.status, Object.fromEntries(reply.headers));
  outgoing.end(Buffer.from(await reply.arrayBuffer()));
}

test("the settings route refuses a network address until its key is on", async () => {
  const before = await GET(new NextRequest("http://localhost/api/links", { headers: { host: "localhost" } }));
  expect(await before.json()).toMatchObject({ keyOn: false, state: "needs-access-key" });
  expect(fs.existsSync(path.join(root, "state/links/self.json"))).toBe(false);
  const refused = await POST(request({ action: "save", publicUrl: "http://169.254.0.123:8898" }));
  expect(refused.status).toBe(409);
  expect((await refused.json()).error).toBe("needs-access-key");
  const enabled = await POST(request({ action: "key" }));
  expect(enabled.status).toBe(200);
  expect(enabled.cookies.get("llv_auth")?.value).toBe(process.env.LLV_TOKEN);
  expect(JSON.stringify(await enabled.json())).not.toContain(process.env.LLV_TOKEN!);
  const checked = await POST(request({ action: "check" }));
  expect(await checked.json()).toMatchObject({ keyOn: true, state: null });
  const httpPublic = await POST(request({ action: "save", publicUrl: "http://203.0.113.10" }));
  expect((await httpPublic.json()).error).toBe("http-public");
});

test("an authenticated configured public origin saves its Host pin through Settings", async () => {
  process.env.LLV_TOKEN = "test-access-key";
  const publicHost = "board.example.test";
  const settings = (method: "GET" | "POST", body?: object, headers: Record<string, string> = {}) =>
    new NextRequest(`https://${publicHost}/api/links`, {
      method, headers: { host: publicHost, cookie: "llv_auth=test-access-key", origin: `https://${publicHost}`, ...headers,
        ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  expect(rejectCrossOrigin(settings("GET"))?.status).toBe(403);
  expect((await GET(settings("GET"))).status).toBe(403);
  expect(proxy(settings("GET")).status).toBe(403);
  process.env.HOSTNAME = publicHost;
  const initial = await GET(settings("GET"));
  expect(initial.status).toBe(200);
  expect(await initial.json()).toMatchObject({ self: null, keyOn: true });
  expect(proxy(settings("GET", undefined, { cookie: "" })).status).toBe(403);
  expect((await POST(settings("POST", { action: "save", publicUrl: "https://board.example.test" },
    { origin: "https://other.example.test" }))).status).toBe(403);
  const saved = await POST(settings("POST", { action: "save", publicUrl: "https://board.example.test" }));
  expect(saved.status).toBe(200);
  expect((await saved.json()).self.publicUrl).toBe("https://board.example.test");
  expect(rejectCrossOrigin(settings("GET"))).toBeNull();
  expect((await GET(settings("GET", undefined, { host: "other.example.test" }))).status).toBe(403);
});

test("a team owner can bootstrap a configured public Host with a member session", async () => {
  process.env.LLV_TOKEN = "test-access-key";
  const owner = claimInstall(teamStore(), "Owner", { surface: "desktop", browser: "chrome" });
  const publicHost = "board.example.test";
  const settings = (method: "GET" | "POST", body?: object, cookie = owner.cookie) =>
    new NextRequest(`https://${publicHost}/api/links`, {
      method, headers: { host: publicHost, origin: `https://${publicHost}`, cookie: `${MEMBER_COOKIE}=${cookie}`,
        ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  expect(proxy(settings("GET")).status).toBe(403);
  expect((await GET(settings("GET"))).status).toBe(403);
  process.env.HOSTNAME = publicHost;
  expect(proxy(settings("GET")).headers.get("x-middleware-next")).toBe("1");
  expect(rejectCrossOrigin(settings("GET"))).toBeNull();
  expect((await GET(settings("GET"))).status).toBe(200);
  expect(proxy(settings("GET", undefined, "invalid")).status).toBe(401);
  const saved = await POST(settings("POST", { action: "save", publicUrl: `https://${publicHost}` }));
  expect(saved.status).toBe(200);
  expect((await saved.json()).self.publicUrl).toBe(`https://${publicHost}`);
});

test("an older Save cannot overwrite a newer Save that clears the address", async () => {
  process.env.LLV_TOKEN = "test-access-key";
  let arrived!: () => void;
  let release!: () => void;
  const arrival = new Promise<void>((resolve) => { arrived = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const server = http.createServer((incoming, response) => {
    arrived();
    void gate.then(() => answerSelfCheck(incoming, response));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const bound = server.address();
  if (!bound || typeof bound === "string") throw new Error("missing test port");
  try {
    const older = POST(request({ action: "save", publicUrl: `http://127.0.0.1:${bound.port}`, label: "older" }));
    await arrival;
    const newer = await POST(request({ action: "save", publicUrl: "", label: "newer" }));
    expect((await newer.json()).self).toMatchObject({ publicUrl: null, label: "newer", check: null });
    release();
    const olderReply = await older;
    expect(olderReply.status).toBe(409);
    expect((await olderReply.json()).error).toBe("save-conflict");
    const current = await GET(new NextRequest("http://localhost/api/links", { headers: { host: "localhost" } }));
    expect((await current.json()).self).toMatchObject({ publicUrl: null, label: "newer", check: null });
    expect(process.env.LLV_PUBLIC_HOST).toBe("");
  } finally { release(); await new Promise<void>((resolve) => server.close(() => resolve())); }
}, 10_000);

test("a newer Save reports a conflict when an older Save finishes first", async () => {
  process.env.LLV_TOKEN = "test-access-key";
  const heldServer = async () => {
    let arrived!: () => void;
    let release!: () => void;
    const arrival = new Promise<void>((resolve) => { arrived = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let first = true;
    const server = http.createServer((incoming, response) => {
      if (first) { first = false; arrived(); void gate.then(() => answerSelfCheck(incoming, response)); }
      else void answerSelfCheck(incoming, response);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const bound = server.address();
    if (!bound || typeof bound === "string") throw new Error("missing test port");
    return { server, port: bound.port, arrival, release };
  };
  const a = await heldServer();
  const b = await heldServer();
  try {
    const olderUrl = `http://127.0.0.1:${a.port}`;
    const newerUrl = `http://127.0.0.1:${b.port}`;
    const older = POST(request({ action: "save", publicUrl: olderUrl, label: "older" }));
    await a.arrival;
    const newer = POST(request({ action: "save", publicUrl: newerUrl, label: "newer" }));
    await b.arrival;
    a.release();
    const olderReply = await older;
    expect(olderReply.status).toBe(200);
    expect((await olderReply.json()).self).toMatchObject({ publicUrl: olderUrl, label: "older" });
    b.release();
    const newerReply = await newer;
    expect(newerReply.status).toBe(409);
    expect((await newerReply.json()).error).toBe("save-conflict");
    const current = await GET(new NextRequest("http://localhost/api/links", { headers: { host: "localhost" } }));
    expect((await current.json()).self).toMatchObject({ publicUrl: olderUrl, label: "older" });
    expect(process.env.LLV_PUBLIC_HOST).toBe("127.0.0.1");
    const retried = await POST(request({ action: "save", publicUrl: newerUrl, label: "newer" }));
    expect(retried.status).toBe(200);
    expect((await retried.json()).self).toMatchObject({ publicUrl: newerUrl, label: "newer" });
  } finally {
    a.release(); b.release();
    await Promise.all([a.server, b.server].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  }
}, 10_000);

test("Save and Check finish when the self-check response closes after its headers", async () => {
  process.env.LLV_TOKEN = "test-access-key";
  const server = http.createServer((_incoming, response) => {
    response.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
    response.write('{"host":"127.0.0.1",');
    setImmediate(() => response.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const bound = server.address();
  if (!bound || typeof bound === "string") throw new Error("missing test port");
  const withinFourSeconds = async <T>(operation: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([operation, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("settings route stayed pending")), 4000);
      })]);
    } finally { clearTimeout(timer); }
  };
  try {
    const saved = await withinFourSeconds(POST(request({ action: "save", publicUrl: `http://127.0.0.1:${bound.port}` })));
    expect(saved.status).toBe(200);
    expect((await saved.json()).self.check.code).toBe("unverified");
    const checked = await withinFourSeconds(POST(request({ action: "check" })));
    expect(checked.status).toBe(200);
    expect((await checked.json()).check.code).toBe("unverified");
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
}, 10_000);

test("the settings route does not report ok when reach omits or mistypes vouched", async () => {
  process.env.LLV_TOKEN = "test-access-key";
  let vouched: unknown;
  const server = http.createServer((incoming, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ host: incoming.headers.host, ...(vouched === undefined ? {} : { vouched }) }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const bound = server.address();
  if (!bound || typeof bound === "string") throw new Error("missing test port");
  try {
    for (vouched of [undefined, "false"]) {
      const saved = await POST(request({ action: "save", publicUrl: `http://127.0.0.1:${bound.port}` }));
      expect(saved.status).toBe(200);
      expect((await saved.json()).self.check.code).toBe("unverified");
    }
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test("only a browser owner can change a link permission, including after the body arrives", async () => {
  const store = teamStore(), device = { surface: "desktop", browser: "chrome" } as const;
  const owner = claimInstall(store, "Owner", device);
  const member = { ...owner.member, id: "fixture-member", name: "Member", role: "member" as const };
  store.insertMember(member);
  const guest = mintSession(store, member.id, "invite", device);
  writePeers({ v: 1, peers: [{ id: "link", label: "Other", install: "fixture", grantId: "grant", token: "fixture",
    url: "https://peer.example.test", store: "other", state: "active", error: null, lastCall: null }] });
  const patch = (cookie: string, legatus: boolean) => new NextRequest("http://localhost/api/links", {
    method: "PATCH", headers: { host: "localhost", cookie: `${MEMBER_COOKIE}=${cookie}`, "content-type": "application/json" },
    body: JSON.stringify({ side: "peer", id: "link", legatus }),
  });
  expect((await PATCH(patch(guest.value, true))).status).toBe(403);
  expect(readPeers().peers[0]!.legatus).toBeUndefined();
  expect((await PATCH(patch(owner.cookie, true))).status).toBe(200);
  const late = PATCH(patch(owner.cookie, false));
  store.revokeSession(owner.session.id, owner.session.createdAt);
  expect((await late).status).toBe(403);
  expect(readPeers().peers[0]!.legatus).toBe(true);
});
