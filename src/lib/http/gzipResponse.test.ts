import { expect, test } from "bun:test";
import http from "node:http";
import { createRequire } from "node:module";
import { gunzipSync, gzipSync } from "node:zlib";

import { byteStream, gzipResponse } from "./gzipResponse";

/* The two Next functions every route answer passes through, and its compression
   layer, as the installed version ships them. */
import { NodeNextRequest, NodeNextResponse } from "next/dist/server/base-http/node";
import { sendResponse } from "next/dist/server/send-response";

type Compress = (request: http.IncomingMessage, response: http.ServerResponse, next: () => void) => void;
const compression = createRequire(import.meta.url)("next/dist/compiled/compression") as () => Compress;

const text = JSON.stringify({ rows: Array.from({ length: 40_000 }, (_, index) => `рядок ${index}`) });
const plain = new TextEncoder().encode(text);
const gzip = new Uint8Array(gzipSync(plain));
const headers = { "content-type": "application/json", vary: "accept-encoding, cookie", etag: '"board"' };

async function serve(route: () => Response, work: (url: string) => Promise<void>): Promise<void> {
  const compress = compression();
  const server = http.createServer((request, response) => {
    compress(request, response, () => {});
    void sendResponse(new NodeNextRequest(request), new NodeNextResponse(response), route());
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try { await work(`http://127.0.0.1:${(server.address() as { port: number }).port}`); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

function wire(url: string, accept?: string): Promise<{ headers: http.IncomingHttpHeaders; bytes: Buffer }> {
  return new Promise((resolve, reject) => {
    http.get(url, { agent: false, headers: accept ? { "accept-encoding": accept } : {} }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk)).on("error", reject)
        .on("end", () => resolve({ headers: response.headers, bytes: Buffer.concat(chunks) }));
    }).on("error", reject);
  });
}

test("Next sends ready gzip bytes as the one layer they are", async () => {
  await serve(() => gzipResponse(gzip, () => plain, headers), async url => {
    const answer = await wire(url, "gzip, deflate, br");
    expect(answer.headers["content-encoding"]).toBe("gzip");
    expect(answer.headers.vary?.toLowerCase().split(/,\s*/).filter(name => name === "accept-encoding")).toHaveLength(1);
    expect(answer.headers.etag).toBe('"board"');
    expect(answer.headers["x-llv-encoded-body"]).toBeUndefined();
    expect(answer.bytes.equals(gzip)).toBe(true);
    // A client that decodes for itself, as a browser does.
    expect(await (await fetch(url)).text()).toBe(text);
  });
});

test("an answer without ready bytes keeps Next's own compression, and plain stays plain", async () => {
  await serve(() => new Response(byteStream(() => plain), { headers }), async url => {
    const answer = await wire(url, "gzip");
    expect(answer.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(answer.bytes).toString()).toBe(text);
    const bare = await wire(url);
    expect(bare.headers["content-encoding"]).toBeUndefined();
    expect(bare.bytes.toString()).toBe(text);
  });
});

test("where nothing names the encoding the body is the plain bytes", async () => {
  const response = gzipResponse(gzip, () => plain, headers);
  expect(response.headers.get("content-encoding")).toBeNull();
  expect(await response.text()).toBe(text);
  // A label that arrives after the first bytes left would describe other bytes.
  const node = new http.ServerResponse({ method: "GET", headers: {} } as never);
  response.headers.forEach((value, name) => node.setHeader(name, value));
  expect(node.getHeader("content-encoding")).toBeUndefined();
});

test("an abandoned answer leaves nothing behind", async () => {
  const pending = () => (globalThis as unknown as { __llvEncodedBodies: Map<string, unknown> }).__llvEncodedBodies.size;
  const before = pending();
  const response = gzipResponse(gzip, () => plain, headers);
  expect(pending()).toBe(before + 1);
  await response.body!.cancel();
  expect(pending()).toBe(before);
  for (let index = 0; index < 1_100; index++) gzipResponse(gzip, () => plain, headers);
  expect(pending()).toBeLessThanOrEqual(1_024);
});
