import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { POST as uploadComposer } from "@/app/api/composer-upload/route";
import { POST as controlStreams } from "@/app/api/streams/route";
import { reportSpawnHeaders } from "@/lib/telegram/reportSpawn";
import { rejectCrossOrigin } from "@/lib/sameOrigin";

import { config, proxy } from "./proxy";

const ACCESS_KEY = "test-access-key";
const names = ["LLV_TOKEN", "LLV_TS_HOST", "LLV_PUBLIC_HOST", "LLV_PUBLIC_ORIGIN", "HOSTNAME", "DELEGATUS_ALLOWED_HOSTS", "LLV_ALLOWED_HOSTS", "LLV_STREAM_MUX", "LLV_PACKAGED_WORKER_FAILED"] as const;
const original = Object.fromEntries(names.map(name => [name, process.env[name]]));
beforeEach(() => { for (const name of names) delete process.env[name]; });
afterEach(() => {
  for (const name of names) {
    if (original[name] === undefined) delete process.env[name];
    else process.env[name] = original[name];
  }
});

const paths = ["/", "/api/conversations", "/api/files", "/api/artifact", "/api/search/transcripts", "/api/search/memory", "/api/logs/stream", "/api/runtime/stream", "/api/self-update/events", "/api/peer/v1/self-check", "/api/artifact/frame/scope/index.html", "/sign-in"];
for (const keyed of [false, true]) {
  for (const pathname of paths) {
    test(`foreign Host is refused before credentials or route exemptions: ${pathname}, key=${keyed}`, () => {
      if (keyed) process.env.LLV_TOKEN = ACCESS_KEY;
      const response = proxy(new NextRequest(`http://127.0.0.1:8898${pathname}`, {
        headers: { host: "foreign.example.test:8898", ...(keyed ? { authorization: `Bearer ${ACCESS_KEY}`, cookie: `llv_auth=${ACCESS_KEY}` } : {}) },
      }));
      expect(response.status).toBe(403);
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("set-cookie")).toBeNull();
    });
  }
  test(`loopback controls remain admitted: key=${keyed}`, () => {
    if (keyed) process.env.LLV_TOKEN = ACCESS_KEY;
    for (const host of ["localhost:8898", "127.0.0.1:8898", "[::1]:8898"]) {
      const headers = { host, ...(keyed ? { authorization: `Bearer ${ACCESS_KEY}` } : {}) };
      expect(proxy(new NextRequest("http://127.0.0.1:8898/api/files", { headers })).headers.get("x-middleware-next")).toBe("1");
    }
  });
  test(`allowed loopback, configured bind, phone and linked-install Hosts pass: key=${keyed}`, () => {
    if (keyed) process.env.LLV_TOKEN = ACCESS_KEY;
    process.env.HOSTNAME = "board.example.test";
    process.env.LLV_TS_HOST = "phone.example.test";
    process.env.LLV_PUBLIC_HOST = "linked.example.test";
    const allowed = ["localhost:8898", "LOCALHOST:8898", "127.0.0.1:8898", "[::1]:8898", "board.example.test:8898", "PHONE.EXAMPLE.TEST:443"];
    if (keyed) allowed.push("linked.example.test:443");
    for (const host of allowed) {
      const headers = { host, ...(keyed ? { authorization: `Bearer ${ACCESS_KEY}` } : {}) };
      expect({ host, next: proxy(new NextRequest("http://127.0.0.1:8898/api/files", { headers })).headers.get("x-middleware-next") }).toEqual({ host, next: "1" });
    }
    if (!keyed) expect(proxy(new NextRequest("http://127.0.0.1/api/files", { headers: { host: "linked.example.test" } })).status).toBe(403);
  });
}

test("missing and malformed Host cannot be rescued by URL, Origin or forwarding headers", () => {
  for (const host of [undefined, "localhost:8898@foreign.example.test", "localhost:abc", "[::1]:8898:extra", "localhost:65536", "localhost,foreign.example.test", "localhost.foreign.example.test"]) {
    const request = new NextRequest("http://localhost:8898/api/files", { headers: {
      ...(host ? { host } : {}), origin: "http://localhost:8898", "x-forwarded-host": "localhost:8898", "sec-fetch-site": "same-origin",
    } });
    expect({ host, status: proxy(request).status }).toEqual({ host, status: 403 });
  }
});

test("query credentials never redirect a foreign Host or set its cookie", () => {
  process.env.LLV_TOKEN = ACCESS_KEY;
  const response = proxy(new NextRequest(`http://foreign.example.test/?k=${ACCESS_KEY}`, { headers: { host: "foreign.example.test" } }));
  expect(response.status).toBe(403);
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.get("set-cookie")).toBeNull();
});

test("wildcard bind addresses do not authorize arbitrary DNS names", () => {
  for (const hostname of ["0.0.0.0", "::"]) {
    process.env.HOSTNAME = hostname;
    const literal = hostname === "::" ? "[::]:8898" : "0.0.0.0:8898";
    expect(proxy(new NextRequest("http://localhost/api/files", { headers: { host: literal } })).headers.get("x-middleware-next")).toBe("1");
    for (const host of ["foreign.example.test", "192.0.2.10:8898"]) {
      expect(proxy(new NextRequest("http://localhost/api/files", { headers: { host } })).status).toBe(403);
    }
  }
});

test("static assets check Host while retaining their keyless loading behavior", () => {
  process.env.LLV_TOKEN = ACCESS_KEY;
  for (const pathname of ["/_next/static/chunks/app.js", "/favicon.ico"]) {
    for (const host of ["foreign.example.test", "localhost:8898"]) {
      const response = proxy(new NextRequest(`http://localhost:8898${pathname}`, { headers: { host } }));
      expect(response.status).toBe(host === "foreign.example.test" ? 403 : 200);
    }
  }
});

test("the diagram render frame's renderer loads without credentials, answers any origin, and still checks Host", () => {
  process.env.LLV_TOKEN = ACCESS_KEY;
  for (const pathname of ["/diagram-frame/dist/renderer.js", "/diagram-frame/dist/chunk-abc123.js"]) {
    const refused = proxy(new NextRequest(`http://localhost:8898${pathname}`, { headers: { host: "foreign.example.test" } }));
    expect(refused.status).toBe(403);
    expect(refused.headers.get("access-control-allow-origin")).toBeNull();
    /* The sandboxed frame's request: an opaque origin, no cookie, no key. */
    const admitted = proxy(new NextRequest(`http://localhost:8898${pathname}`, { headers: { host: "localhost:8898", origin: "null" } }));
    expect(admitted.headers.get("x-middleware-next")).toBe("1");
    expect(admitted.headers.get("access-control-allow-origin")).toBe("*");
    expect(admitted.headers.get("access-control-allow-credentials")).toBeNull();
  }
  /* Only that prefix: a neighbouring page still needs the key. */
  for (const pathname of ["/diagram-frames", "/diagram-frame", "/diagram-frame/dist"]) {
    expect(proxy(new NextRequest(`http://localhost:8898${pathname}`, { headers: { host: "localhost:8898" } })).status).toBe(403);
  }
});

test("Next's compiled matcher covers every App Router entry except the self-gated streams and upload routes", async () => {
  const { unstable_doesMiddlewareMatch } = await import("next/experimental/testing/server");
  const matches = (pathname: string) => unstable_doesMiddlewareMatch({ config, nextConfig: { basePath: "" }, url: pathname });
  const app = path.join(import.meta.dir, "app");
  const routes = fs.readdirSync(app, { recursive: true })
    .filter((file): file is string => typeof file === "string")
    .map(file => file.split(path.sep).join("/"))
    .filter(file => /(?:^|\/)(?:route|page)\.tsx?$/.test(file)).sort();
  expect(routes.length).toBeGreaterThan(100);
  for (const file of routes) {
    const pathname = "/" + file.replace(/(?:^|\/)(?:route|page)\.tsx?$/, "").replace(/\[.*?\]/g, "sample");
    expect({ pathname, matched: matches(pathname) }).toEqual({ pathname, matched: !["/api/streams", "/api/composer-upload"].includes(pathname) });
  }
  for (const pathname of ["/_next/static/chunks/app.js", "/favicon.ico"]) expect(matches(pathname)).toBe(true);
});

test("the Telegram relay's production headers pass Host and write-origin checks", () => {
  for (const keyed of [false, true]) {
    if (keyed) process.env.LLV_TOKEN = ACCESS_KEY;
    else delete process.env.LLV_TOKEN;
    const headers = reportSpawnHeaders("C".repeat(43), "x-llv-spawn-capability");
    if (keyed) headers.set("authorization", `Bearer ${ACCESS_KEY}`);
    const request = new NextRequest("http://127.0.0.1/api/spawn", { method: "POST", headers });
    expect(proxy(request).headers.get("x-middleware-next")).toBe("1");
    expect(rejectCrossOrigin(request)).toBeNull();
  }
});

test("operator-allowed Hosts admit only literal names and still require authentication", () => {
  process.env.HOSTNAME = "0.0.0.0";
  process.env.DELEGATUS_ALLOWED_HOSTS = "192.0.2.10, 100.64.0.7;board-pc  *.example.test [fd00::7]";
  process.env.LLV_TOKEN = ACCESS_KEY;
  for (const host of ["192.0.2.10:8898", "100.64.0.7:8898", "BOARD-PC:8898", "[fd00::7]:8898"]) {
    expect(proxy(allowedHostRequest(host)).headers.get("x-middleware-next"), host).toBe("1");
  }
  for (const host of ["any.example.test", "192.0.2.11:8898", "board-pc.foreign.example.test", "board-pc:65536"]) {
    expect(proxy(allowedHostRequest(host)).status, host).toBe(403);
  }
  for (const authorization of ["", "Bearer wrong-key"]) {
    expect(proxy(allowedHostRequest("board-pc:8898", { authorization })).status).toBe(403);
  }
});

test("operator-allowed Hosts are refused on an unkeyed Viewer", () => {
  process.env.DELEGATUS_ALLOWED_HOSTS = "board-pc";
  const request = allowedHostRequest("board-pc:8898", { origin: "http://board-pc:8898" }, "POST");
  expect(proxy(request).status).toBe(403);
  expect(rejectCrossOrigin(request)?.status).toBe(403);
  expect(proxy(allowedHostRequest("localhost:8898")).headers.get("x-middleware-next")).toBe("1");
});

test("the legacy Host list works on a keyed Viewer and the canonical setting takes precedence", () => {
  process.env.LLV_TOKEN = ACCESS_KEY;
  process.env.LLV_ALLOWED_HOSTS = "board-pc";
  const request = allowedHostRequest("board-pc:8898", { origin: "http://board-pc:8898" }, "POST");
  expect(proxy(request).headers.get("x-middleware-next")).toBe("1");
  expect(rejectCrossOrigin(request)).toBeNull();
  process.env.DELEGATUS_ALLOWED_HOSTS = "";
  expect(proxy(request).status).toBe(403);
  expect(rejectCrossOrigin(request)?.status).toBe(403);
});

test("Proxy rejects writes involving an operator-allowed Host with a nonmatching browser origin", () => {
  process.env.LLV_TOKEN = ACCESS_KEY;
  process.env.DELEGATUS_ALLOWED_HOSTS = "board-pc,board-phone,[fd00::7]";
  for (const [host, origin] of [
    ["BOARD-PC:8898", "http://board-pc:8898"],
    ["board-phone:80", "http://board-phone"],
    ["[fd00::7]:8898", "http://[fd00::7]:8898"],
  ]) {
    const request = allowedHostRequest(host, { origin }, "POST");
    expect(proxy(request).headers.get("x-middleware-next"), origin).toBe("1");
    expect(rejectCrossOrigin(request), origin).toBeNull();
  }
  expect(rejectCrossOrigin(allowedHostRequest("board-pc:8898", {}, "POST"))).toBeNull();
  for (const [host, origin] of [
    ["board-pc:8898", "http://board-phone:8898"],
    ["board-phone:8898", "http://board-pc:8898"],
    ["localhost:8898", "http://board-pc:8898"],
    ["board-pc:8898", "http://localhost:8898"],
    ["board-pc:8898", "http://board-pc:8899"],
    ["board-pc:8898", "https://board-pc:8898"],
    ["board-pc:8898", "http://board-pc:8898/path"],
    ["board-pc:8898", "null"],
  ]) {
    const request = allowedHostRequest(host, { origin, "x-forwarded-host": "board-phone:8898" }, "POST");
    expect(proxy(request).status, `${origin} → ${host}`).toBe(403);
    expect(rejectCrossOrigin(request)?.status, `${origin} → ${host}`).toBe(403);
  }
  const crossSite = allowedHostRequest("board-pc:8898", {
    origin: "http://board-pc:8898", "sec-fetch-site": "cross-site",
  }, "POST");
  expect(proxy(crossSite).status).toBe(403);
  expect(rejectCrossOrigin(crossSite)?.status).toBe(403);
});

for (const [pathname, post] of [["/api/streams", controlStreams], ["/api/composer-upload", uploadComposer]] as const) {
  test(`self-gated writes enforce the Host, key and Origin on ${pathname}`, async () => {
    process.env.LLV_TOKEN = ACCESS_KEY;
    process.env.DELEGATUS_ALLOWED_HOSTS = "board-pc,board-phone,*.example.test";
    const write = (host: string, origin: string, authorization = `Bearer ${ACCESS_KEY}`) =>
      post(new NextRequest(`http://127.0.0.1:8898${pathname}`, { method: "POST", headers: { host, origin, authorization } }));
    // An empty body meets the handler's own validation after admission.
    expect((await write("board-pc:8898", "http://board-pc:8898")).status).toBe(400);
    const crossHost = await write("board-pc:8898", "http://board-phone:8898");
    expect(crossHost.status).toBe(403);
    expect(await crossHost.json()).toEqual({ error: "forbidden: cross-origin request" });
    for (const authorization of ["", "Bearer wrong-key"]) {
      expect((await write("board-pc:8898", "http://board-pc:8898", authorization)).status).toBe(403);
    }
    for (const host of ["foreign.example.test", "board-pc:65536"]) {
      expect((await write(host, "http://board-pc:8898")).status, host).toBe(403);
    }
    delete process.env.LLV_TOKEN;
    expect((await write("board-pc:8898", "http://board-pc:8898")).status).toBe(403);
  });
}

function allowedHostRequest(host: string, headers: Record<string, string> = {}, method = "GET"): NextRequest {
  return new NextRequest("http://127.0.0.1:8898/api/files", {
    method, headers: { host, authorization: `Bearer ${ACCESS_KEY}`, ...headers },
  });
}

test("a configured IPv6 bind admits its bracketed HTTP authority", () => {
  process.env.HOSTNAME = "fd00::1234";
  const headers = { host: "[fd00::1234]:8898", origin: "http://[fd00::1234]:8898" };
  const request = new NextRequest("http://[fd00::1234]:8898/api/files", { headers });
  expect(proxy(request).headers.get("x-middleware-next")).toBe("1");
  expect(rejectCrossOrigin(request)).toBeNull();
});

test("the packaged repair screen preserves the host and write-origin perimeter", async () => {
  process.env.LLV_PACKAGED_WORKER_FAILED = "1";
  const host = "127.0.0.1:8898";
  for (const pathname of ["/", "/api/ready", "/api/files"]) {
    const url = `http://${host}${pathname}`;
    const foreign = proxy(new NextRequest(url, { headers: { host: "foreign.example.test" } }));
    expect(foreign.status).toBe(403);
    expect(foreign.headers.has("x-delegatus-failed-component")).toBe(false);
    const repair = proxy(new NextRequest(url, { headers: { host, "accept-language": "uk-UA" } }));
    expect(repair.status).toBe(503);
    expect(repair.headers.get("cache-control")).toBe("no-store");
    expect(repair.headers.get("x-delegatus-failed-component")).toBe("mcp-task-worker");
    expect(await repair.text()).toContain("завдань MCP");
  }
  expect(proxy(new NextRequest(`http://${host}/api/files`, {
    method: "POST", headers: { host, origin: "https://foreign.example.test" },
  })).status).toBe(403);
});
