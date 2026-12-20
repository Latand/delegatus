import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import { GET as artifactFrameGET } from "@/app/api/artifact/frame/[...rest]/route";
import { POST as livePublishRoute } from "@/app/api/live-prototypes/route";
import { GET as liveReadRoute } from "@/app/api/live-prototypes/[id]/route";
import { POST as liveOpenRoute } from "@/app/api/live-prototypes/[id]/open/route";
import { OPERATOR_COOKIE, soloBrowserSession } from "@/lib/agent/operatorSession";
import { lexicalAllowedRoots, admittedAs } from "@/lib/artifact/localFile";
import { mintFrameScope, FRAME_SCOPE_TTL_MS } from "@/lib/artifact/frameScope";
import { statePath } from "@/lib/configDir";
import { decidePrototype } from "@/lib/prototypeReview/decision";
import { prototypeReviewReplica } from "@/lib/prototypeReview/model";
import { isPrototypeReplica } from "@/lib/prototypeReview/replica";
import { loadPrototypeTask, saveTasks } from "@/lib/tasks/store";
import { claimInstall } from "@/lib/team/members";
import { MEMBER_COOKIE, mintSession } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { createWorkspace, deleteWorkspace, placeProject } from "@/lib/team/workspaces";
import { proxy } from "@/proxy";
import { LIVE_FRAME } from "./framePolicy";
import { liveFrameGET, liveGET, openLive, publishLivePOST } from "./http";
import { LIVE_LIMITS } from "./input";
import { PROJECT, TASK_ID, draftRequest, draftTask, draftWorld } from "./fixtures";
import { liveAssetPath, liveRoot } from "./store";

const endpoint = "/api/live-prototypes";
const hostile = `<!doctype html><script>
  fetch('/api/tasks', { credentials: 'include' }).catch(() => {});
  try { top.location = '/api/tasks'; } catch {}
  window.open('/api/tasks');
  try { document.cookie; localStorage.getItem('value'); } catch {}
</script><a target="_top" href="/api/tasks">Open</a>`;
const files = [{ path: "index.html", text: hostile }, { path: "assets/main.js", text: "export const ready = true;" }];
const publish = (body: Record<string, unknown> = {}) => publishLivePOST(draftRequest(endpoint, "POST", {}, {
  clientRequestId: "draft", taskId: TASK_ID, title: "Layout draft", files, ...body,
}), draftWorld(), async () => undefined);
const operator = () => ({ cookie: `${OPERATOR_COOKIE}=${soloBrowserSession()}` });
const readFrame = (url: string, method = "GET", headers: HeadersInit = {}) => {
  const opaque = new Headers(headers);
  opaque.set("origin", "null");
  return liveFrameGET(draftRequest(url, method, opaque));
};
const open = (id: string, headers: HeadersInit = operator(), query = "") =>
  openLive(draftRequest(`${endpoint}/${id}/open${query}`, "POST", headers), id);
const csp = (root: string) => `sandbox allow-scripts allow-forms allow-modals; default-src 'none'; base-uri 'none'; object-src 'none'; script-src ${root} 'unsafe-inline'; style-src ${root} 'unsafe-inline'; img-src ${root} data: blob:; font-src ${root} data:; media-src ${root} blob:; connect-src ${root}; frame-src ${root}; worker-src ${root}; form-action ${root}`;

beforeEach(() => saveTasks([draftTask()]));
afterEach(async () => {
  resetTeamStoreForTests();
  for (const name of ["live-prototypes", "scratch", "team"])
    await fs.rm(statePath(name), { force: true, recursive: true });
});

function expectFrameHeaders(response: Response) {
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("access-control-allow-origin")).toBe("null");
  expect(response.headers.get("access-control-allow-credentials")).toBeNull();
  expect(response.headers.get("permissions-policy")).toBe("autoplay=(), camera=(), geolocation=(), microphone=(), payment=(), usb=()");
  expect(response.headers.get("cache-control")).toBe("private, no-store");
}

test("the hostile document and its assets have opaque sandbox and exact grant-scoped CSP", async () => {
  const started = await publish();
  expect(started.status).toBe(200);
  const { prototypeId, reviewId, warnings } = await started.json();
  expect(warnings).toEqual(expect.arrayContaining([
    expect.objectContaining({ file: "index.html", line: 2 }),
    expect.objectContaining({ file: "index.html", line: 5 }),
  ]));
  expect((await open(prototypeId, {})).status).toBe(403);
  expect((await open(prototypeId, { ...operator(), origin: "null" })).status).toBe(403);
  const opened = await open(prototypeId);
  expect(opened.status).toBe(200);
  const { url } = await opened.json();
  const scope = url.slice(LIVE_FRAME.length).split("/")[0];
  const prefix = `${LIVE_FRAME}${scope}/`;
  const frame = await readFrame(url, "GET", { "sec-fetch-dest": "iframe" });
  expect(frame.status).toBe(200);
  expectFrameHeaders(frame);
  expect(frame.headers.get("content-security-policy")).toBe(csp(`http://localhost${prefix}`));
  expect(await frame.text()).toBe(hostile);
  for (const attempt of [
    draftRequest("/api/tasks", "GET", { origin: "null", "sec-fetch-site": "cross-site", ...operator() }),
    draftRequest(url, "GET", { "sec-fetch-dest": "document" }),
  ]) {
    const response = attempt.nextUrl.pathname === "/api/tasks" ? proxy(attempt) : await liveFrameGET(attempt);
    expect(response.status).toBe(403);
  }
  const host = await openLive(draftRequest(`${endpoint}/${prototypeId}/open`, "GET", operator()), prototypeId);
  expect(host.headers.get("content-security-policy")).toContain("frame-src http://localhost" + LIVE_FRAME);
  expect(await host.text()).toContain('sandbox="allow-scripts allow-forms allow-modals"');
  const js = await readFrame(`${prefix}r1/assets/main.js`);
  expect(js.headers.get("content-type")).toContain("javascript");
  expectFrameHeaders(js);
  expect(await js.text()).toBe(files[1]!.text);
  const head = await readFrame(url, "HEAD");
  expect(head.status).toBe(200);
  expectFrameHeaders(head);
  expect(await head.text()).toBe("");
  const partial = await readFrame(url, "GET", { range: "bytes=0-8" });
  expect(partial.status).toBe(206);
  expectFrameHeaders(partial);
  expect(await partial.text()).toBe(hostile.slice(0, 9));
  const statusRequest = draftRequest(`${endpoint}/${prototypeId}`, "GET", operator());
  const status = await liveGET(statusRequest, prototypeId);
  expect(await status.json()).toMatchObject({ prototypeId, reviewId, revision: 1, frames: { list: [] } });
  statusRequest.headers.set("if-none-match", status.headers.get("etag")!);
  expect((await liveGET(statusRequest, prototypeId)).status).toBe(304);
  const safe = proxy(draftRequest(url, "GET", { origin: "null", "sec-fetch-site": "cross-site" }));
  expect(safe.headers.get("x-middleware-next")).toBe("1");
});

test("wrong grants, unlisted paths, traversal and changed files get hardened refusals", async () => {
  const { prototypeId } = await (await publish()).json();
  const { url } = await (await open(prototypeId)).json();
  const prefix = url.slice(0, url.lastIndexOf("/") + 1);
  const otherKind = mintFrameScope(statePath("scratch"));
  const expired = mintFrameScope(prototypeId, Date.now() - FRAME_SCOPE_TTL_MS - 1, null, "prototype", PROJECT);
  const place = path.join(await liveRoot(), prototypeId);
  expect(admittedAs(liveAssetPath(place, 1, "index.html"), lexicalAllowedRoots())).toBeNull();
  await fs.writeFile(liveAssetPath(place, 1, "unlisted.html"), "<p>Not in manifest</p>");
  for (const [target, status] of [
    [`${prefix}unlisted.html`, 404], [`${url}/`, 404], [`${prefix}assets%2fmain.js`, 404], [`${prefix}assets%5Cmain.js`, 404],
    [`${prefix}%252e%252e/manifest.json`, 404], [`${prefix}../manifest.json`, 404], [`${LIVE_FRAME}${otherKind}/r1/index.html`, 403],
    [`${LIVE_FRAME}${expired}/r1/index.html`, 403],
  ] as const) {
    const response = await readFrame(target);
    expect(response.status).toBe(status);
    expectFrameHeaders(response);
    expect(response.headers.get("content-security-policy")).toContain("connect-src 'none'");
  }
  const scope = url.slice(LIVE_FRAME.length).split("/")[0]!;
  const signature = scope.slice(-1) === "a" ? "b" : "a";
  const bad = await readFrame(url.replace(scope, scope.slice(0, -1) + signature));
  expect(bad.status).toBe(403);
  expectFrameHeaders(bad);
  expect((await artifactFrameGET(draftRequest(`/api/artifact/frame/${scope}/index.html`))).status).toBe(403);
  const foreign = proxy(draftRequest(url, "GET", { host: "outside.invalid" }));
  expect(foreign.status).toBe(403);
  expectFrameHeaders(foreign);
  const post = proxy(draftRequest(url, "POST", { origin: "null" }, { value: "ignored" }));
  expect(post.status).toBe(405);
  expectFrameHeaders(post);
  const file = liveAssetPath(place, 1, "index.html");
  await fs.unlink(file);
  await fs.symlink(liveAssetPath(place, 1, "unlisted.html"), file);
  const changed = await readFrame(url);
  expect(changed.status).toBe(404);
  expectFrameHeaders(changed);
});

test("literal IPv6 cannot broaden the path-scoped policy to the whole Viewer", async () => {
  const { prototypeId } = await (await publish()).json();
  const { url } = await (await open(prototypeId)).json();
  const ipv6 = { ...operator(), host: "[::1]" };
  expect((await open(prototypeId, ipv6)).status).toBe(403);
  const denied = await readFrame(url, "GET", { host: "[::1]" });
  expect(denied.status).toBe(403);
  expectFrameHeaders(denied);
});

test("publication refuses traversal, hidden, private, symbolic, unsupported and oversized inputs", async () => {
  for (const name of ["../index.html", "assets%2findex.html", "assets\\index.html", ".hidden/index.html", "bad.exe"]) {
    expect((await publish({ files: [{ path: name, text: hostile }] })).status).toBe(400);
  }
  const root = statePath("scratch", "draft");
  await fs.mkdir(root, { recursive: true });
  const dir = await fs.realpath(root);
  await fs.writeFile(path.join(dir, "index.html"), hostile);
  const linked = path.join(path.dirname(dir), "alias");
  await fs.symlink(dir, linked);
  expect((await publish({ files: undefined, dir: linked })).status).toBe(403);
  await fs.symlink(path.join(dir, "index.html"), path.join(dir, "alias.html"));
  expect((await publish({ files: undefined, dir })).status).toBe(403);
  await fs.unlink(path.join(dir, "alias.html"));
  await fs.mkdir(path.join(dir, ".private"));
  expect((await publish({ files: undefined, dir })).status).toBe(403);
  await fs.rmdir(path.join(dir, ".private"));
  await fs.writeFile(path.join(dir, "forbidden.exe"), "line");
  expect((await publish({ files: undefined, dir })).status).toBe(415);
  await fs.unlink(path.join(dir, "forbidden.exe"));
  await fs.truncate(path.join(dir, "index.html"), LIVE_LIMITS.fileBytes + 1);
  expect((await publish({ files: undefined, dir })).status).toBe(413);
  expect((await publish({ files: [{ path: "index.html", text: "é".repeat(LIVE_LIMITS.inlineBytes / 2 + 1) }] })).status).toBe(413);
  const privateDir = path.join(process.env.XDG_CONFIG_HOME!, "private");
  await fs.mkdir(privateDir, { recursive: true });
  await fs.writeFile(path.join(privateDir, "index.html"), hostile);
  expect((await publish({ files: undefined, dir: privateDir })).status).toBe(403);
  expect(loadPrototypeTask(TASK_ID)?.prototypeReviews ?? []).toHaveLength(0);
});

test("member grants stop after member revocation or workspace removal", async () => {
  const { prototypeId } = await (await publish()).json();
  const store = teamStore();
  const device = { surface: "desktop", browser: "chrome" } as const;
  const owner = claimInstall(store, "Fixture owner", device);
  const at = new Date().toISOString();
  const member = { id: "m_live_draft", name: "Fixture member", role: "member", status: "active", color: "teal",
    telegram: null, createdAt: at, createdBy: owner.member.id, revokedAt: null } as const;
  store.insertMember(member);
  const workspaceId = `w_${"d".repeat(32)}`;
  createWorkspace(store, owner.member, { id: workspaceId, name: "Draft project", projects: [PROJECT] });
  store.putWorkspaceMember(workspaceId, member.id, "member", owner.member.id, at);
  const signedIn = mintSession(store, member.id, "approval", device);
  const cookie = { cookie: `${MEMBER_COOKIE}=${signedIn.value}` };
  const granted = await open(prototypeId, cookie);
  expect(granted.status).toBe(200);
  const { url } = await granted.json();
  expect(await (await readFrame(url)).text()).toBe(hostile);
  store.updateMember({ ...member, status: "revoked", revokedAt: at });
  expect((await readFrame(url)).status).toBe(403);
  store.updateMember(member);
  expect(await (await readFrame(url)).text()).toBe(hostile);
  placeProject(store, owner.member, PROJECT, null);
  expect((await readFrame(url)).status).toBe(403);
  placeProject(store, owner.member, PROJECT, workspaceId);
  expect(await (await readFrame(url)).text()).toBe(hostile);
  placeProject(store, owner.member, PROJECT, null);
  expect(deleteWorkspace(store, workspaceId)).toBe(true);
  expect((await readFrame(url)).status).toBe(403);
});

test("the workspace gate resolves each live route to the prototype task's project", async () => {
  const { prototypeId } = await (await publish()).json();
  const store = teamStore();
  const device = { surface: "desktop", browser: "chrome" } as const;
  const owner = claimInstall(store, "Fixture owner", device);
  const at = new Date().toISOString();
  store.insertMember({ id: "m_live_gate", name: "Fixture member", role: "member", status: "active", color: "teal",
    telegram: null, createdAt: at, createdBy: owner.member.id, revokedAt: null });
  const cookie = { cookie: `${MEMBER_COOKIE}=${mintSession(store, "m_live_gate", "approval", device).value}` };
  const context = (id = prototypeId) => ({ params: Promise.resolve({ id }) });
  const read = () => liveReadRoute(draftRequest(`${endpoint}/${prototypeId}`, "GET", cookie), context());
  const opened = () => liveOpenRoute(draftRequest(`${endpoint}/${prototypeId}/open`, "POST", cookie), context());
  // Inline files name paths inside the prototype; the gate must not read them as conversations or cap them at 16 KiB.
  const large = [...files, { path: "assets/data.js", text: `export const rows = ${JSON.stringify("x".repeat(100_000))};` }];
  const published = () => livePublishRoute(draftRequest(endpoint, "POST", cookie,
    { clientRequestId: "member", taskId: TASK_ID, title: "Layout draft", files: large }));
  for (const response of [await read(), await opened(), await published()]) {
    expect(response.status).toBe(403);
    expect((await response.json()).check).toBe("route-target");
  }
  const workspaceId = `w_${"e".repeat(32)}`;
  createWorkspace(store, owner.member, { id: workspaceId, name: "Draft project", projects: [PROJECT] });
  store.putWorkspaceMember(workspaceId, "m_live_gate", "member", owner.member.id, at);
  expect((await read()).status).toBe(200);
  expect((await opened()).status).toBe(200);
  // Past the gate, the handler still refuses a person: only an agent conversation publishes.
  const person = await published();
  expect(person.status).toBe(403);
  expect(await person.json()).toEqual({ error: "publication requires an identified agent conversation" });
  const unknown = await liveReadRoute(draftRequest(`${endpoint}/lp_${"0".repeat(32)}`, "GET", cookie), context(`lp_${"0".repeat(32)}`));
  expect(unknown.status).toBe(403);
});

test("stored live round passes the strict replica reader with local fields absent", async () => {
  const response = await publish();
  expect(response.status).toBe(200);
  const { reviewId } = await response.json();
  expect(decidePrototype({ kind: "operator-in-process", authorize: () => {} }, TASK_ID,
    { reviewId, chosen: [1], comment: "" }, draftWorld())).toBe(true);
  const task = loadPrototypeTask(TASK_ID)!;
  expect(task.prototypeReviews?.[0]).toMatchObject({ live: { revision: 1 }, decision: { liveRevision: 1 } });
  const replica = prototypeReviewReplica(task)!;
  expect(isPrototypeReplica(replica, TASK_ID, PROJECT)).toBe(true);
  expect(replica.rounds[0]).not.toHaveProperty("live");
  expect(replica.rounds[0]?.decision).not.toHaveProperty("liveRevision");
});
