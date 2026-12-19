import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

import { backgroundPublicOrigin, selfFile } from "./links/self";
import { prototypeTelegramLink } from "./prototypeReview/telegramPost";
import type { PrototypeReviewRound } from "./prototypeReview/types";
import { configuredPublicOrigin, publicOriginForRequest } from "./publicOrigin";
import { rejectCrossOrigin, rejectForeignHost } from "./sameOrigin";
import { relyingParty, requestOrigin, shareableLink } from "./team/http";
import { requestIsHttps } from "./team/sessions";
import { admitsMcpHttpAccess, MCP_HTTP_ACCESS_HEADER, mcpHttpAccessToken } from "./mcp/httpAccess";

const saved = { ...process.env };
afterEach(() => {
  for (const key of ["LLV_TOKEN", "DELEGATUS_PUBLIC_ORIGIN", "LLV_PUBLIC_ORIGIN", "LLV_PUBLIC_HOST", "LLV_TS_HOST", "LLV_TS_URL", "HOSTNAME", "LLV_DOCKER_NSENTER_SHIMS"]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

function configure(origin = "https://viewer.example.net:8443") {
  delete process.env.DELEGATUS_PUBLIC_ORIGIN;
  process.env.LLV_TOKEN = "test-access-key";
  process.env.LLV_PUBLIC_ORIGIN = origin;
  delete process.env.LLV_PUBLIC_HOST;
  delete process.env.LLV_TS_HOST;
  delete process.env.LLV_TS_URL;
  process.env.HOSTNAME = "127.0.0.1";
}

function incoming(host = "viewer.example.net:8443", origin = "https://viewer.example.net:8443", extra: Record<string, string> = {}) {
  return new NextRequest("http://127.0.0.1/api/team/session/passkey", { method: "POST", headers: {
    host, origin, "sec-fetch-site": "same-origin", ...extra,
  } });
}

test("a public origin requires an explicit named HTTPS origin and an enabled access key", () => {
  configure();
  expect(configuredPublicOrigin()?.origin).toBe("https://viewer.example.net:8443");
  const credentialOrigin = new URL("https://viewer.example.net");
  credentialOrigin.username = "user";
  for (const value of ["http://viewer.example.net", "https://127.0.0.1", "https://[::1]", "https://localhost",
    "https://device.localhost", "https://*.example.net", credentialOrigin.href, "https://viewer.example.net/path",
    "https://viewer.example.net?query=1", "https://viewer.example.net#fragment", "invalid", ""]) {
    configure(value);
    expect(configuredPublicOrigin(), value).toBeNull();
    expect(rejectForeignHost(incoming()), value).not.toBeNull();
  }
  configure();
  delete process.env.LLV_TOKEN;
  expect(configuredPublicOrigin()).toBeNull();
  expect(rejectForeignHost(incoming())).not.toBeNull();
});

test("the configured authority pins public links, RP, secure cookies and the complete browser origin", () => {
  configure();
  const request = incoming(undefined, undefined, { "x-forwarded-proto": "http", "x-forwarded-host": "evil.example.net" });
  expect(rejectForeignHost(request)).toBeNull();
  expect(rejectCrossOrigin(request)).toBeNull();
  expect(publicOriginForRequest(request)?.origin).toBe("https://viewer.example.net:8443");
  expect(relyingParty(request)).toEqual({ rpId: "viewer.example.net", origin: "https://viewer.example.net:8443" });
  expect(requestIsHttps(request)).toBeTrue();
  expect(requestOrigin(request)).toBe("https://viewer.example.net:8443");
  expect(shareableLink(request, "/join/code")).toBe("https://viewer.example.net:8443/join/code");
  for (const origin of ["http://viewer.example.net:8443", "https://viewer.example.net", "https://viewer.example.net:9443",
    "https://evil.example.net", "https://localhost", "null"]) {
    expect(rejectCrossOrigin(incoming(undefined, origin)), origin).not.toBeNull();
  }
  expect(rejectCrossOrigin(incoming("localhost", "https://viewer.example.net:8443"))).not.toBeNull();
  expect(rejectCrossOrigin(incoming(undefined, undefined, { "sec-fetch-site": "cross-site" }))).not.toBeNull();
});

test("Host and forwarded forgeries cannot configure a relying party or make the public origin loopback", () => {
  configure();
  for (const host of ["evil.example.net", "viewer.example.net:9443", "viewer.example.net", "viewer.example.net:0",
    "viewer.example.net:65536", ["viewer.example.net", "evil.example.net"].join("@"), "viewer.example.net, localhost"]) {
    const request = incoming(host, `https://${host}`, {
      "x-forwarded-host": "viewer.example.net:8443", "x-forwarded-proto": "https",
      forwarded: 'for=127.0.0.1;host="viewer.example.net:8443";proto=https', "x-real-ip": "127.0.0.1",
    });
    expect(rejectForeignHost(request), host).not.toBeNull();
    expect(rejectCrossOrigin(request), host).not.toBeNull();
    expect(relyingParty(request), host).toBeNull();
  }
  const loopback = incoming("127.0.0.1", "http://127.0.0.1", {
    "x-forwarded-host": "viewer.example.net:8443", "x-forwarded-proto": "https",
  });
  expect(publicOriginForRequest(loopback)).toBeNull();
  expect(relyingParty(loopback)).toBeNull();
  expect(rejectCrossOrigin(loopback)).toBeNull();
});

test("the configured public address cannot claim MCP loopback trust even with a local credential", () => {
  configure();
  const access = mcpHttpAccessToken()!;
  const request = (headers: Record<string, string>) => new NextRequest("http://127.0.0.1/api/mcp", {
    method: "POST", headers: { [MCP_HTTP_ACCESS_HEADER]: access, ...headers },
  });
  expect(admitsMcpHttpAccess(request({ host: "127.0.0.1", origin: "http://127.0.0.1" }))).toBeTrue();
  expect(admitsMcpHttpAccess(request({ host: "viewer.example.net:8443", origin: "https://viewer.example.net:8443",
    "x-forwarded-host": "127.0.0.1", "x-forwarded-for": "127.0.0.1", "x-forwarded-proto": "http" }))).toBeFalse();
  expect(admitsMcpHttpAccess(request({ host: "viewer.example.net:8443", origin: "http://127.0.0.1" }))).toBeFalse();
  expect(admitsMcpHttpAccess(request({ host: "127.0.0.1", origin: "https://viewer.example.net:8443" }))).toBeFalse();
});

test("DELEGATUS_PUBLIC_ORIGIN names the public origin, wins over the legacy LLV_PUBLIC_ORIGIN, and needs the access key", () => {
  configure();
  delete process.env.LLV_PUBLIC_ORIGIN;
  process.env.DELEGATUS_PUBLIC_ORIGIN = "https://board.example.net";
  expect(configuredPublicOrigin()?.href).toBe("https://board.example.net/");
  expect(publicOriginForRequest(incoming("board.example.net"))?.href).toBe("https://board.example.net/");
  /* The legacy name alone keeps working. */
  delete process.env.DELEGATUS_PUBLIC_ORIGIN;
  process.env.LLV_PUBLIC_ORIGIN = "https://viewer.example.net:8443";
  expect(configuredPublicOrigin()?.href).toBe("https://viewer.example.net:8443/");
  /* Both set: the Delegatus name wins, and the legacy host no longer selects the origin. */
  process.env.DELEGATUS_PUBLIC_ORIGIN = "https://board.example.net";
  expect(configuredPublicOrigin()?.href).toBe("https://board.example.net/");
  expect(publicOriginForRequest(incoming("viewer.example.net:8443"))).toBeNull();
  /* The Delegatus name is validated like the legacy one. */
  process.env.DELEGATUS_PUBLIC_ORIGIN = "http://board.example.net";
  expect(configuredPublicOrigin()).toBeNull();
  /* Without the access key neither name admits an origin. */
  process.env.DELEGATUS_PUBLIC_ORIGIN = "https://board.example.net";
  delete process.env.LLV_TOKEN;
  expect(configuredPublicOrigin()).toBeNull();
  delete process.env.DELEGATUS_PUBLIC_ORIGIN;
  expect(configuredPublicOrigin()).toBeNull();
});

const get = (headers: Record<string, string>, url = "http://127.0.0.1:8898/api/team/invites") => new NextRequest(url, { headers });

test("a link carries the address the browser used: direct, behind an HTTPS proxy, or the configured public origin", () => {
  for (const key of ["LLV_TOKEN", "LLV_PUBLIC_ORIGIN", "LLV_PUBLIC_HOST", "LLV_TS_HOST", "LLV_TS_URL"]) delete process.env[key];
  process.env.HOSTNAME = "127.0.0.1";
  /* A local browser, its own port kept. */
  expect(requestOrigin(get({ host: "localhost:8898" }))).toBe("http://localhost:8898");
  expect(shareableLink(get({ host: "127.0.0.1:8898" }), "/join/code")).toBe("http://127.0.0.1:8898/join/code");
  /* A TLS proxy that keeps Host, and one that rewrites it to loopback. */
  process.env.LLV_TOKEN = "test-access-key";
  process.env.LLV_PUBLIC_HOST = "board.example.net";
  expect(requestOrigin(get({ host: "board.example.net:9443", "x-forwarded-proto": "https" }))).toBe("https://board.example.net:9443");
  const rewritten = get({ host: "127.0.0.1:8898", "x-forwarded-host": "board.example.net:9443", "x-forwarded-proto": "https, http" });
  expect(requestOrigin(rewritten)).toBe("https://board.example.net:9443");
  expect(shareableLink(rewritten, "/join/code")).toBe("https://board.example.net:9443/join/code");
  /* The configured origin wins over what a proxy says about itself, and serves a loopback page's invites. */
  configure();
  expect(requestOrigin(get({ host: "127.0.0.1:8898", "x-forwarded-host": "viewer.example.net:8443" }))).toBe("https://viewer.example.net:8443");
  process.env.LLV_TS_URL = "https://box.tailnet.example/?k=test-access-key";
  expect(shareableLink(get({ host: "127.0.0.1:8898" }), "/join/code")).toBe("https://viewer.example.net:8443/join/code");
  delete process.env.LLV_PUBLIC_ORIGIN;
  expect(shareableLink(get({ host: "127.0.0.1:8898" }), "/join/code")).toBe("https://box.tailnet.example/join/code");
});

test("a forwarded host nobody configured, or a malformed one, never reaches a link", () => {
  configure();
  for (const forwarded of ["evil.example.net", "viewer.example.net", "viewer.example.net:9443", "viewer.example.net:8443, evil.example.net",
    "viewer.example.net:0", "viewer.example.net:99999", ["user", "viewer.example.net:8443"].join("@"), "viewer.example.net:8443/path", "", "localhost:1", "0.0.0.0"]) {
    const request = get({ host: "127.0.0.1:8898", "x-forwarded-host": forwarded, "x-forwarded-proto": "https" });
    expect(requestOrigin(request), forwarded).toBe("https://127.0.0.1:8898");
    expect(relyingParty(request), forwarded).toBeNull();
  }
  /* A request that arrived at a public name never takes another one from the header. */
  process.env.LLV_PUBLIC_HOST = "board.example.net";
  expect(requestOrigin(get({ host: "board.example.net", "x-forwarded-host": "viewer.example.net:8443", "x-forwarded-proto": "https" }))).toBe("https://board.example.net");
  /* Without the access key no public name is declared, so the header has nothing to choose. */
  delete process.env.LLV_TOKEN;
  expect(requestOrigin(get({ host: "127.0.0.1:8898", "x-forwarded-host": "viewer.example.net:8443", "x-forwarded-proto": "http" }))).toBe("http://127.0.0.1:8898");
});

test("a link sent outside a request uses the configured public origin, then the saved address, and otherwise nothing", () => {
  const state = process.env.LLV_STATE_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-public-origin-"));
  process.env.LLV_STATE_DIR = root;
  const save = (publicUrl: string | null) => {
    fs.mkdirSync(path.dirname(selfFile()), { recursive: true });
    fs.writeFileSync(selfFile(), JSON.stringify({ v: 1, installId: "fixture", label: "Fixture", publicUrl, check: null }));
  };
  const round = { id: "round", taskId: "task", project: "atlas" } as PrototypeReviewRound;
  try {
    configure();
    delete process.env.LLV_PUBLIC_ORIGIN;
    delete process.env.LLV_DOCKER_NSENTER_SHIMS;
    expect(backgroundPublicOrigin()).toBeNull();
    expect(new URL(prototypeTelegramLink(round)).hostname).toBe("localhost");
    save("https://board.example.net:9443/ignored?secret=1#hash");
    expect(backgroundPublicOrigin()).toBe("https://board.example.net:9443");
    const link = new URL(prototypeTelegramLink(round));
    expect([link.origin, link.searchParams.get("prototypeTask"), link.searchParams.get("prototypeReview"), link.searchParams.get("project")])
      .toEqual(["https://board.example.net:9443", "task", "round", "atlas"]);
    configure();
    expect(backgroundPublicOrigin()).toBe("https://viewer.example.net:8443");
    expect(new URL(prototypeTelegramLink(round)).origin).toBe("https://viewer.example.net:8443");
    delete process.env.LLV_PUBLIC_ORIGIN;
    for (const bad of ["not an address", "ftp://board.example.net", null]) { save(bad); expect(backgroundPublicOrigin(), String(bad)).toBeNull(); }
  } finally {
    if (state === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = state;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
