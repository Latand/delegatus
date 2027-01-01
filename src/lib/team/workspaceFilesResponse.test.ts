import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { ServerResponse } from "node:http";
import { gunzipSync } from "node:zlib";
import { cacheSizes } from "@/lib/cacheTelemetry";

import type { FilesResponse } from "@/lib/types";
import type { workspaceScope } from "./workspaceAccess";
import { createWorkspaceFilesResponder } from "./workspaceFilesResponse";

function scopeFor(projects: string[], memberId = "member"): ReturnType<typeof workspaceScope> {
  const allowed = new Set(projects);
  return {
    memberId, owner: false, manager: false, projectFilter: { allowed: projects }, workspaces: [],
    role: () => "member", canAct: project => Boolean(project && allowed.has(project)),
    canReadFile: project => Boolean(project && allowed.has(project)),
    access: project => project && allowed.has(project) ? "member" : "none",
  };
}

const board: FilesResponse = {
  files: [], tasks: [], flows: [], pipelines: [], workflows: [],
  projectDisplayNames: { alpha: "a".repeat(2048), beta: "foreign" },
  archivedProjects: ["alpha", "beta"],
  systemHealth: {},
};
const after = () => undefined;

test("scoped validators avoid decoding unchanged operator JSON and leave the encoding to Next", async () => {
  let parses = 0;
  let sourceEtag = '"source-one"';
  const validators: (string | null)[] = [];
  const scope = scopeFor(["alpha"]);
  const respond = createWorkspaceFilesResponder(async request => {
    const validator = request.headers.get("if-none-match");
    validators.push(validator);
    expect(request.headers.get("x-llv-files-generation")).toBe("3");
    expect(request.headers.has("x-llv-spawn-capability")).toBe(false);
    expect(request.headers.has("x-llv-board-protocol")).toBe(false);
    expect(request.headers.has("accept-encoding")).toBe(false);
    if (validator === sourceEtag) return new Response(null, { status: 304, headers: { etag: sourceEtag } });
    const response = Response.json(board, { headers: { etag: sourceEtag,
      "x-llv-files-built": "epoch.7.9", "x-llv-files-generation": "7", "x-llv-files-target-generation": "8" } });
    const decode = response.json.bind(response);
    response.json = () => { parses++; return decode(); };
    return response;
  }, () => scope);
  const request = (etag?: string) => new Request("http://localhost/api/files?view=summary", { headers: {
    "accept-encoding": "gzip", "x-llv-files-generation": "3", "x-llv-spawn-capability": "untrusted",
    "x-llv-board-protocol": "2", ...(etag ? { "if-none-match": etag } : {}),
  } });
  const first = await respond(request(), scope, after);
  expect(first.status).toBe(200);
  expect(first.headers.get("content-encoding")).toBeNull();
  const text = await first.text();
  expect(text).not.toContain("foreign");
  expect(JSON.parse(text).projectDisplayNames.alpha).toHaveLength(2048);
  expect(JSON.parse(text).archivedProjects).toEqual(["alpha"]);
  const etag = first.headers.get("etag")!;
  expect(etag).not.toBe(sourceEtag);
  const queued: Array<() => Promise<void>> = [];
  const defer = (work: () => Promise<void>) => { queued.push(work); };
  const second = await respond(request(etag), scope, defer);
  expect(validators).toEqual([null]);
  await queued.shift()!();
  expect(second.status).toBe(304);
  expect(await second.text()).toBe("");
  expect(validators).toEqual([null, sourceEtag]);
  expect(parses).toBe(1);
  sourceEtag = '"source-two"';
  const third = await respond(request(etag), scope, defer);
  expect(validators).toEqual([null, '"source-one"']);
  expect(parses).toBe(1);
  await queued.shift()!();
  // Changes outside this member's projection still validate as unchanged.
  expect(third.status).toBe(304);
  for (const response of [first, third]) {
    expect(response.headers.get("etag")).toBe(etag);
    for (const header of ["built", "generation", "target-generation"]) expect(response.headers.has("x-llv-files-" + header)).toBe(false);
  }
  expect(parses).toBe(2);
});

test("a validator never crosses members, changed placement, or revocation while awaiting the source", async () => {
  let scope = scopeFor(["alpha"]);
  let onSource = () => {};
  const respond = createWorkspaceFilesResponder(async () => {
    await Promise.resolve();
    onSource();
    return Response.json(board, { headers: { etag: '"source"' } });
  }, () => scope);
  const request = (etag?: string) => new Request("http://localhost/api/files", { headers: etag ? { "if-none-match": etag } : {} });
  const first = await respond(request(), scope, after);
  const etag = first.headers.get("etag")!;
  await first.body?.cancel();
  scope = scopeFor(["beta"], "another-member");
  const other = await respond(request(etag), scope, after);
  expect(other.status).toBe(200);
  expect(other.headers.get("etag")).not.toBe(etag);
  expect((await other.json()).projectDisplayNames).toEqual({ beta: "foreign" });
  const before = scope;
  onSource = () => { scope = scopeFor([]); };
  expect((await respond(new Request("http://localhost/api/files?project=cold"), before, after)).status).toBe(403);
});

test("only the same member can evict a board, and unused query parameters take no entries", async () => {
  const scope = scopeFor(["alpha"]);
  const validators: (string | null)[] = [];
  let fail = false;
  let current = scopeFor(["beta"], "peer");
  const respond = createWorkspaceFilesResponder(async request => {
    validators.push(request.headers.get("if-none-match"));
    return fail ? new Response(null, { status: 503 }) : Response.json(board, { headers: { etag: '"source"' } });
  }, () => current);
  const read = async (query: string) => {
    await (await respond(new Request("http://localhost/api/files?" + query), current, after)).body?.cancel();
  };
  await read("view=summary&project=beta&path=file");
  current = scope;
  for (let i = 0; i < 17; i++) await read("project=" + i);
  expect(validators).toHaveLength(18);
  await read("project=0");
  expect(validators).toHaveLength(19);
  for (let i = 0; i < 24; i++) await read("n=" + i + "&project=%200%20&view=ignored");
  await read("project=2");
  expect(validators).toHaveLength(19);
  current = scopeFor(["beta"], "peer");
  await read("path=file&n=new&project=beta&view=summary");
  expect(validators).toHaveLength(19);
  await read("view=summary&project=beta&path=other");
  await read("project=beta&path=file");
  expect(validators).toHaveLength(21);
  current = scope;
  fail = true;
  expect((await respond(new Request("http://localhost/api/files?project=cold"), scope, after)).status).toBe(503);
});


test("overlapping refresh and eviction retain the byte bound", async () => {
  const scope = scopeFor(["alpha"]);
  const large = { ...board, projectDisplayNames: { alpha: randomBytes(18 * 1024 * 1024).toString("base64") } };
  let entered!: () => void;
  let release!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const validators: (string | null)[] = [];
  let aReads = 0;
  const respond = createWorkspaceFilesResponder(async request => {
    const slot = new URL(request.url).searchParams.get("project");
    if (slot === "a" && ++aReads === 2) { entered(); return pending; }
    if (slot === "b") validators.push(request.headers.get("if-none-match"));
    return Response.json(large, { headers: { etag: `"${slot}"` } });
  }, () => scope);
  const a = new Request("http://localhost/api/files?project=a");
  const b = new Request("http://localhost/api/files?project=b");
  await (await respond(a, scope, after)).body?.cancel();
  let refresh!: Promise<void>;
  await (await respond(a, scope, work => { refresh = work(); })).body?.cancel();
  await started;
  try {
    // B evicts the A entry captured by the pending refresh.
    await (await respond(b, scope, after)).body?.cancel();
  } finally {
    release(Response.json(large, { headers: { etag: '"a-new"' } }));
    await refresh;
  }
  // Completing A evicts B: the two held gzip bodies together exceed 32 MiB.
  await (await respond(b, scope, after)).body?.cancel();
  expect(validators).toEqual([null, null]);
});

test("a member's board window counts only their projects' omitted tasks", async () => {
  const scope = scopeFor(["alpha"]);
  const summary: FilesResponse = {
    ...board, readProjection: "board-summary",
    boardWindow: { retainedAt: "2026-11-28T12:00:00.000Z", textClip: 600, omitted: { alpha: { tasks: 4, set: "a1" }, beta: { tasks: 900, set: "b1" } } },
  };
  const respond = createWorkspaceFilesResponder(async () => Response.json(summary, { headers: { etag: '"window"' } }), () => scope);
  const response = await respond(new Request("http://localhost/api/files?view=summary"), scope, after);
  const body = await response.json() as FilesResponse;
  expect(body.boardWindow).toEqual({ retainedAt: "2026-11-28T12:00:00.000Z", textClip: 600, omitted: { alpha: { tasks: 4, set: "a1" } } });
  // The owner reads the whole window.
  const ownerScope = { ...scope, owner: true };
  const owner = createWorkspaceFilesResponder(async () => Response.json(summary, { headers: { etag: '"window"' } }), () => ownerScope);
  const whole = await (await owner(new Request("http://localhost/api/files?view=summary"), ownerScope, after)).json() as FilesResponse;
  expect(whole.boardWindow?.omitted).toEqual({ alpha: { tasks: 4, set: "a1" }, beta: { tasks: 900, set: "b1" } });
});

test("a member's lanes name only their projects' left-out linked tasks", async () => {
  const scope = scopeFor(["alpha"]);
  const lane = (id: string, project: string, linked?: Record<string, string[]>) => ({ id, project, taskIds: [], ...(linked ? { boardLinkedTaskIds: linked } : {}) });
  const summary = {
    ...board, readProjection: "board-summary",
    pipelines: [
      lane("mixed", "alpha", { alpha: ["own-older"], beta: ["foreign-older"] }),
      lane("foreign-only", "alpha", { beta: ["foreign-older"] }),
      lane("plain", "alpha"),
      lane("elsewhere", "beta", { alpha: ["own-older"] }),
    ],
  } as unknown as FilesResponse;
  const respond = createWorkspaceFilesResponder(async () => Response.json(summary, { headers: { etag: '"linked"' } }), () => scope);
  const body = await (await respond(new Request("http://localhost/api/files?view=summary"), scope, after)).json() as FilesResponse;
  expect(body.pipelines.map(row => [row.id, row.boardLinkedTaskIds ?? null])).toEqual([
    ["mixed", { alpha: ["own-older"] }], ["foreign-only", null], ["plain", null],
  ]);
  expect(JSON.stringify(body)).not.toContain("foreign-older");
  // The owner reads every lane as the summary named it.
  const ownerScope = { ...scope, owner: true };
  const owner = createWorkspaceFilesResponder(async () => Response.json(summary, { headers: { etag: '"linked"' } }), () => ownerScope);
  const whole = await (await owner(new Request("http://localhost/api/files?view=summary"), ownerScope, after)).json() as FilesResponse;
  expect(whole.pipelines.map(row => row.boardLinkedTaskIds ?? null)).toEqual([{ alpha: ["own-older"], beta: ["foreign-older"] }, { beta: ["foreign-older"] }, null, { alpha: ["own-older"] }]);
});

test("a scanner cap warning and its stale status reach 200 and 304 answers, then clear after recovery", async () => {
  const scope = scopeFor(["alpha"]);
  let diagnostics: Record<string, string> = { "x-llv-files-warning": "memory-cap", "x-llv-files-cache": "stale" };
  let sourceEtag = '"source-one"';
  const respond = createWorkspaceFilesResponder(async request => {
    if (request.headers.get("if-none-match") === sourceEtag) {
      return new Response(null, { status: 304, headers: { etag: sourceEtag, ...diagnostics } });
    }
    return Response.json(board, { headers: { etag: sourceEtag, ...diagnostics } });
  }, () => scope);
  const request = (etag?: string) => new Request("http://localhost/api/files?view=summary", {
    headers: etag ? { "if-none-match": etag } : {},
  });
  const first = await respond(request(), scope, after);
  expect(first.status).toBe(200);
  expect(first.headers.get("x-llv-files-warning")).toBe("memory-cap");
  expect(first.headers.get("x-llv-files-cache")).toBe("stale");
  const etag = first.headers.get("etag")!;
  const unchanged = await respond(request(etag), scope, after);
  expect(unchanged.status).toBe(304);
  expect(unchanged.headers.get("x-llv-files-warning")).toBe("memory-cap");
  expect(unchanged.headers.get("x-llv-files-cache")).toBe("stale");
  // Only the two known names pass; nothing else a scanner reports does.
  diagnostics = { "x-llv-files-warning": "unrecognized-warning-text", "x-llv-files-cache": "stale" };
  const queued: Array<() => Promise<void>> = [];
  await respond(request(etag), scope, work => queued.push(work));
  await queued.shift()!();
  const hostile = await respond(request(etag), scope, after);
  expect(hostile.headers.get("x-llv-files-warning")).toBeNull();
  expect(hostile.headers.get("x-llv-files-cache")).toBeNull();
  diagnostics = { "x-llv-files-cache": "hit" };
  sourceEtag = '"source-two"';
  const recovered = await respond(request(etag), scope, after);
  expect(recovered.headers.get("x-llv-files-warning")).toBeNull();
  expect(recovered.headers.get("x-llv-files-cache")).toBeNull();
});

/** What Next does with a route's answer: its headers go onto a Node response, then its body is read. */
async function sent(response: Response): Promise<{ encoding: string | undefined; bytes: Buffer }> {
  const node = new ServerResponse({ method: "GET", headers: {} } as never);
  response.headers.forEach((value, name) => { if (name !== "content-encoding") node.setHeader(name, value); });
  return { encoding: node.getHeader("content-encoding") as string | undefined, bytes: Buffer.from(await response.arrayBuffer()) };
}

test("a member's gzip is made once, sent as one layer, and inflated for a caller that takes none", async () => {
  const scope = scopeFor(["alpha"]);
  let projections = 0;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const respond = createWorkspaceFilesResponder(async request => {
    if (request.headers.get("if-none-match") === '"source"') return new Response(null, { status: 304, headers: { etag: '"source"' } });
    const response = Response.json(board, { headers: { etag: '"source"' } });
    const decode = response.json.bind(response);
    response.json = async () => { projections++; await held; return decode(); };
    return response;
  }, () => scope);
  const request = (accept?: string) => new Request("http://localhost/api/files?view=summary", { headers: accept ? { "accept-encoding": accept } : {} });
  const pair = [respond(request("gzip"), scope, after), respond(request("gzip"), scope, after)];
  await Bun.sleep(0);
  release();
  const answers = await Promise.all((await Promise.all(pair)).map(sent));
  const plain = await sent(await respond(request("br, gzip;q=0"), scope, after));
  expect(plain.encoding).toBeUndefined();
  expect(JSON.parse(plain.bytes.toString()).projectDisplayNames.alpha).toHaveLength(2048);
  for (const answer of answers) {
    expect(answer.encoding).toBe("gzip");
    expect(gunzipSync(answer.bytes).toString()).toBe(plain.bytes.toString());
  }
  expect(projections).toBe(1);
  const retained = cacheSizes().caches.find(row => row.owner === "team/workspaceFilesResponse" && row.name === "responses")!;
  expect(retained.basis).toBe("gzip-json");
});

test("a reader joining another session's projection keeps its own answer when that session is revoked", async () => {
  const scope = scopeFor(["alpha"]);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let revoked = false;
  const respond = createWorkspaceFilesResponder(async () => {
    const response = Response.json(board, { headers: { etag: '"source"' } });
    const decode = response.json.bind(response);
    response.json = async () => { await held; return decode(); };
    return response;
  }, request => revoked && request.headers.get("x-session") === "first" ? scopeFor([], "") : scope);
  const request = (session: string) => new Request("http://localhost/api/files?view=summary", { headers: { "x-session": session } });
  const first = respond(request("first"), scope, after);
  await Bun.sleep(0);
  const second = respond(request("second"), scope, after);
  await Bun.sleep(0);
  revoked = true;
  release();
  expect((await first).status).toBe(403);
  // Retryable: this session still reads the board.
  expect((await second).status).toBe(503);
  const again = await respond(request("second"), scope, after);
  expect(again.status).toBe(200);
  expect((await again.json()).projectDisplayNames).toEqual({ alpha: "a".repeat(2048) });
});

test("a member's bytes never answer another scope that reads the same source", async () => {
  const scopes = { a: scopeFor(["alpha"], "a"), b: scopeFor(["beta"], "b") };
  const respond = createWorkspaceFilesResponder(async () => Response.json(board, { headers: { etag: '"source"' } }),
    request => scopes[request.headers.get("x-session") as "a" | "b"]);
  const request = (session: "a" | "b") => new Request("http://localhost/api/files?view=summary", { headers: { "x-session": session, "accept-encoding": "gzip" } });
  const [a, b] = await Promise.all((["a", "b"] as const).map(async session => sent(await respond(request(session), scopes[session], after))));
  expect(JSON.parse(gunzipSync(a.bytes).toString()).projectDisplayNames).toEqual({ alpha: "a".repeat(2048) });
  expect(JSON.parse(gunzipSync(b.bytes).toString()).projectDisplayNames).toEqual({ beta: "foreign" });
});

test("conditional reads share a deferred refresh and recheck access before using it", async () => {
  const scope = scopeFor(["alpha"]);
  let current = scope;
  let reads = 0;
  let pending = Promise.withResolvers<Response>();
  const respond = createWorkspaceFilesResponder(async () => ++reads === 1
    ? Response.json(board, { headers: { etag: '"first"' } }) : pending.promise, () => current);
  const url = "http://localhost/api/files?view=summary";
  const first = await respond(new Request(url), scope, after);
  const poll = new Request(url, { headers: { "if-none-match": first.headers.get("etag")! } });
  const queued: Array<() => Promise<void>> = [];
  const read = () => respond(poll, scope, work => queued.push(work));
  const tab = await respond(new Request(url), scope, work => queued.push(work));
  expect(reads).toBe(1);
  expect((await tab.json()).projectDisplayNames).toEqual({ alpha: board.projectDisplayNames!.alpha });
  const held = read();
  expect(reads).toBe(1);
  expect((await held).status).toBe(304);
  const refreshing = queued.shift()!();
  await queued.shift()!();
  expect((await read()).status).toBe(304);
  await queued.shift()!();
  expect(reads).toBe(2);
  current = scopeFor([]);
  pending.resolve(Response.json(board, { headers: { etag: '"revoked"' } }));
  await refreshing;
  expect((await read()).status).toBe(403);
  await queued.shift()!();
  expect(reads).toBe(2);
  current = scope;
  pending = Promise.withResolvers<Response>();
  expect((await read()).status).toBe(304);
  const retry = queued.shift()!();
  pending.resolve(Response.json({ ...board, projectDisplayNames: { alpha: "changed", beta: "foreign" } }, { headers: { etag: '"next"' } }));
  await retry;
  const changed = await read();
  expect(changed.status).toBe(200);
  expect((await changed.json()).projectDisplayNames).toEqual({ alpha: "changed" });
});
