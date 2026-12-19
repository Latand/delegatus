import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import type { Member } from "@/lib/team/contract";
import type { BoardTask } from "@/lib/tasks/types";

const [root, phase, mode] = process.argv.slice(2);
assert(root && root === process.env.HOME && path.join(root, "state") === process.env.LLV_STATE_DIR);
const at = "2098-12-14T12:00:00Z";
const { setSystemTime } = await import("bun:test");
setSystemTime(new Date(at));
const { POST } = await import("@/app/api/tasks/route");
const { GET: image } = await import("@/app/api/image/route");
const { projectForCwd } = await import("@/lib/scanner/describe");
const { replaceConversationCatalog } = await import("@/lib/scanner/conversationCatalog");
const { createWorkspace } = await import("@/lib/team/workspaces");
const { MEMBER_COOKIE, mintSession } = await import("@/lib/team/sessions");
const { teamStore } = await import("@/lib/team/store");
const { MATERIAL_HEADER } = await import("@/lib/artifact/materialSource");
const { taskPictureLinks } = await import("./taskLink");
const { reportMediaRows, reportMediaRoot } = await import("./lookup");

const store = teamStore();
const person = (role: "member" | "owner"): Member => ({
  id: "m_" + (role === "owner" ? "c" : "d").repeat(32), name: role, role, status: "active", color: "teal", telegram: null,
  createdAt: at, createdBy: "claim", revokedAt: null,
});
const owner = person("owner"), member = person("member");
const board = "w_" + "a".repeat(32), source = "w_" + "b".repeat(32);
const data = Buffer.alloc(1024 * 1024);
Buffer.from([137,80,78,71,13,10,26,10]).copy(data);
const reverse = mode === "before";
const done = mode === "done" || reverse || mode === "only-source";
const only = mode === "only-source";
const filename = (done ? createHash("sha256").update(data).digest("hex") + "-0-" : "") + "frame.png";
const left = path.join(root, "sources", "left", filename);
const right = path.join(root, "sources", "right", filename);
if (phase === "grant") {
  for (const file of [left, right]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  }
  store.insertMember(owner);
  store.insertMember(member);
}
const first = projectForCwd(fs.realpathSync(path.dirname(left)));
const second = projectForCwd(fs.realpathSync(path.dirname(right)));
assert(first && second && first !== second);
replaceConversationCatalog([first, second].map(project => ({
  path: project + ".jsonl", root: "codex-sessions", name: project, project, title: "Test", firstPrompt: "",
  engine: "codex", kind: "session", fmt: "codex", mtime: 0, size: 0,
})));
const grant = (id: string) => store.putWorkspaceMember(id, member.id, "member", owner.id, at);
if (phase === "grant") {
  createWorkspace(store, owner, { id: board, name: "Board", projects: [first] });
  createWorkspace(store, owner, { id: source, name: "Source", projects: [second] });
  grant(board);
  grant(source);
}
const session = (actor: Member) => MEMBER_COOKIE + "=" + mintSession(store, actor.id, "claim",
  { surface: "desktop", browser: "chrome" }).value;
const cookie = session(member);
const read = (src: string) => image(new NextRequest("http://localhost" + src, {
  headers: { host: "localhost", cookie, [MATERIAL_HEADER]: "1" },
}));
const create = async () => {
  const result = await POST(new NextRequest("http://localhost/api/tasks", { method: "POST",
    headers: { host: "localhost", cookie: session(owner), "content-type": "application/json" },
    body: JSON.stringify({ project: first, placement: "unplaced", text: "Two copies\n" + left,
      details: right, clientRequestId: "grant-pair" }) }));
  assert.equal(result.status, 200);
  const { task } = await result.json() as { task: BoardTask };
  const links = taskPictureLinks(task);
  if (phase !== "detached") assert.equal(links.length, 2);
  return links.map(link => link.src);
};
const { GET: artifact } = await import("@/app/api/artifact/route");
const { doneActivation, writeDoneProjection, readDoneRowsReadonly } = await import("@/lib/done/store");
const { productionDoneWorld } = await import("@/lib/done/world");
const { projectDoneItems } = await import("@/lib/done/project");
const { keepReportPictures } = await import("./store");
const { stageMention } = await import("./mention");
const mention = stageMention("fixture", 7);
const report = (file: string) => "/api/image?" + new URLSearchParams({ path: file, ...(!only ? { mention } : {}) });
let seeded = false;
async function queued() {
  const now = Date.parse(at);
  const seeding = phase === "grant" && !seeded;
  seeded = true;
  if (seeding) {
    // The background projector has no caller. In the single-row control
    // the only member who can see this result lacks the source already.
    if (only) store.removeWorkspaceMember(source, member.id);
    const files = only ? [right] : [left, right];
    assert.deepEqual(await keepReportPictures(files, { ...(!only ? { mention } : {}), now }), files);
    doneActivation(now);
    const frame = { src: report(reverse ? left : right), ...(!only ? { before: report(reverse ? right : left) } : {}), caption: "Pair" };
    writeDoneProjection({ upserts: [{ key: "task:pair", kind: "task", look: "visible", project: first,
      at, createdAt: at, title: "Result", icon: null, refs: {}, frame, frameCheckedAt: null,
      acknowledgedAt: null, acknowledgedBy: null }] }, now);
    for (const file of files) fs.unlinkSync(file);
  }
  await projectDoneItems(productionDoneWorld({ recover: true }), { force: true });
  const held = readDoneRowsReadonly().find(row => row.key === "task:pair")?.frame;
  assert(held && held.src.startsWith("/api/image?done="));
  if (!only) assert(held.before?.startsWith("/api/image?done="));
  if (only && seeding) {
    await denied(held.src);
    assert.equal((await listing())?.frame, null);
    grant(source);
  }
  return reverse ? [held.src, held.before!] : [held.before ?? "", held.src];
}
const replay = done ? queued : create;
const record = path.join(root, "links.json");
const links: string[] = phase === "detached" ? JSON.parse(fs.readFileSync(record, "utf8")) : await replay();
if (phase === "grant") {
  fs.writeFileSync(record, JSON.stringify(links));
  if (!done) {
    fs.unlinkSync(left);
    fs.unlinkSync(right);
  }
  if (mode === "legacy") {
    const index = path.join(reportMediaRoot(), "index.json");
    const rows = JSON.parse(fs.readFileSync(index, "utf8"));
    for (const row of rows) {
      delete row.taskPicture;
      delete row.identity;
      delete row.source;
    }
    fs.writeFileSync(index + ".next", JSON.stringify(rows));
    fs.renameSync(index + ".next", index);
  }
} else assert.deepEqual(links, JSON.parse(fs.readFileSync(record, "utf8")));
// After retention retires the fixture's report rows, only the Done copies remain.
const retired = phase === "retired-cold";
const rows = reportMediaRows().filter(row => row.path === left || row.path === right);
assert.equal(rows.length, retired ? 0 : only ? 1 : 2);
if (!retired) {
  assert.equal(reportMediaRows().length, rows.length);
  if (!only) assert.equal(rows.find(row => row.path === left)?.project, first);
  assert.equal(rows.find(row => row.path === right)?.project, second);
  assert.equal(new Set(rows.map(row => row.file)).size, 1);
}
const [a, b] = links;
assert((only || a) && b);
async function denied(src: string, context = phase) {
  const response = await read(src);
  assert([403, 404].includes(response.status), `${context}: ${response.status}`);
  assert.equal(response.headers.has(MATERIAL_HEADER), false);
}
async function genericDenied() {
  const generic = new URL(b!, "http://localhost");
  if (done) {
    generic.searchParams.delete("side");
    generic.searchParams.delete("binding");
    await denied(generic.pathname + generic.search);
    return;
  }
  const { VIEWER_SPAWN_CAPABILITY_HEADER } = await import("@/lib/agent/capabilityHeader");
  const capability = await image(new NextRequest(generic, {
    headers: { host: "localhost", cookie, [VIEWER_SPAWN_CAPABILITY_HEADER]: "fixture" },
  }));
  assert(!capability.ok);
  generic.searchParams.delete("pictureTask");
  const direct = new URLSearchParams({ path: path.join(reportMediaRoot(), rows[0]!.file) });
  const { copyDoneFrameSource } = await import("@/lib/done/source");
  for (const query of [generic.searchParams, direct]) {
    assert.equal(await copyDoneFrameSource("/api/image?" + query, root!), null);
    await denied("/api/image?" + query);
    for (const extra of ["", "&mode=meta"]) {
      const result = await artifact(new NextRequest("http://localhost/api/artifact?" + query + extra,
        { headers: { cookie, host: "localhost" } }));
      assert(!result.ok);
    }
  }
}
async function admitted(src: string, as = cookie) {
  const response = await image(new NextRequest("http://localhost" + src, {
    headers: { host: "localhost", cookie: as, [MATERIAL_HEADER]: "1" },
  }));
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.headers.get(MATERIAL_HEADER)!).source.kind, "unknown");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), data);
}
async function revokeDuringRead(workspace: string) {
  const response = await read(b!);
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const chunk = await reader.read();
  assert(!chunk.done && chunk.value.length < data.length);
  store.removeWorkspaceMember(workspace, member.id);
  await assert.rejects(async () => { while (!(await reader.read()).done) { /* drain any queued block */ } });
  assert.deepEqual(await replay(), links);
  await denied(b!);
  await genericDenied();
}
async function acknowledgement(undo: boolean) {
  const { POST } = await import("@/app/api/attention/done/route");
  const response = await POST(new NextRequest("http://localhost/api/attention/done", {
    method: "POST", headers: { host: "localhost", cookie, "content-type": "application/json" },
    body: JSON.stringify({ keys: ["task:pair"], undo }),
  }));
  assert.equal(response.status, 200);
  const { changed } = await response.json();
  assert.equal(changed.length, 1);
  return changed[0].frame;
}
async function listing() {
  const { GET } = await import("@/app/api/attention/done/route");
  const response = await GET(new NextRequest("http://localhost/api/attention/done", { headers: { host: "localhost", cookie } }));
  assert.equal(response.status, 200);
  const items = (await response.json()).items as { key: string; frame: { src: string; before?: string } | null }[];
  return items.find(item => item.key === "task:pair");
}
if (phase === "grant") {
  if (done) {
    const item = await listing();
    assert.equal(reverse ? item?.frame?.before : item?.frame?.src, b);
  }
  if (!only) await admitted(a!);
  await admitted(b);
  await genericDenied();
  await revokeDuringRead(source);
  if (!only) await admitted(a!);
} else if (phase === "revoked-source") {
  await denied(b);
  await genericDenied();
  if (done) {
    await denied(report(right));
    const item = await listing();
    if (reverse) {
      assert.equal(item?.frame?.src, a);
      assert.equal(item?.frame?.before, undefined);
    } else assert.equal(item?.frame, null);
    for (const undo of [false, true]) assert.deepEqual(await acknowledgement(undo), item?.frame);
  }
  const { admittedSource } = await import("@/lib/prototypeReview/input");
  const cached = path.join(reportMediaRoot(), rows.find(row => row.path === right)!.file);
  const alias = path.join(root, "indirect.png");
  fs.symlinkSync(cached, alias);
  for (const candidate of [cached, alias]) await assert.rejects(admittedSource(candidate), { status: 403 });
  if (!only) await admitted(a!);
  grant(source);
  await admitted(b);
  await revokeDuringRead(board);
} else if (phase === "revoked-task") {
  for (const link of links.filter(Boolean)) await denied(link);
  await genericDenied();
  if (done) {
    await admitted(report(right));
    assert.equal(await listing(), undefined);
  }
  grant(board);
} else if (phase === "detached") {
  await denied(b);
  await genericDenied();
  await replay();
  await denied(b);
  await genericDenied();
  const independent = path.join(path.dirname(right), "independent.png");
  fs.writeFileSync(independent, data);
  assert.deepEqual(await keepReportPictures([independent], { mention }), [independent]);
  fs.unlinkSync(independent);
  await admitted(report(independent));
  await denied(b);
  await genericDenied();
} else if (phase === "restored") {
  if (!only) await admitted(a!);
  await admitted(b);
  if (mode === "legacy") {
    const { PATCH } = await import("@/app/api/tasks/[id]/route");
    const id = new URL(b, "http://localhost").searchParams.get("pictureTask")!;
    const changed = await PATCH(new NextRequest("http://localhost/api/tasks/" + id, { method: "PATCH",
      headers: { host: "localhost", cookie: session(owner), "content-type": "application/json" },
      body: JSON.stringify({ details: "" }) }), { params: Promise.resolve({ id }) });
    assert.equal(changed.status, 200);
    await denied(b);
    await genericDenied();
  }
  if (done) {
    const privateIndex = path.join(root, "state", "done-media", "index.json");
    const saved = fs.readFileSync(privateIndex, "utf8");
    const entries = JSON.parse(saved);
    const entry = entries.find((entry: { owner: string }) => entry.owner === "task:pair");
    // Earlier manifests carried the image yet could not identify its source.
    delete entry.access;
    fs.writeFileSync(privateIndex, JSON.stringify(entries));
    await denied(b);
    assert.equal((await listing())?.frame, null);
    fs.writeFileSync(privateIndex, saved);
    await admitted(b);
    const index = path.join(reportMediaRoot(), "index.json");
    const records = JSON.parse(fs.readFileSync(index, "utf8"));
    const target = records.find((row: { path: string }) => row.path === right);
    // Replacing the complete index must leave the selected side alone.
    const streaming = await read(b);
    const reader = streaming.body!.getReader();
    try {
      assert.equal((await reader.read()).done, false);
      fs.writeFileSync(index + ".next", JSON.stringify(records.map((row: object) =>
        row === target ? row : { ...row, at: Date.parse(at) - 1 })));
      fs.renameSync(index + ".next", index);
      assert.equal((await reader.read()).done, false);
      fs.writeFileSync(index + ".next", JSON.stringify(records.map((row: object) =>
        row === target ? { ...row, stamp: "7".repeat(64) } : row)));
      fs.renameSync(index + ".next", index);
      await assert.rejects(reader.read());
    } finally { await reader.cancel().catch(() => {}); }
    for (const patch of [{ project: first }, { hiddenPathPolicy: 1, source: undefined }, { identity: only ? "addressed" : undefined },
      ...(only ? [] : [{ taskPicture: true }]),
      { mention: "4".repeat(64) }, { stamp: "5".repeat(64) }, { captureBinding: "6".repeat(64) },
      { file: createHash("sha256").update("changed").digest("hex") + ".png" }]) {
      fs.writeFileSync(index + ".next", JSON.stringify(records.map((row: unknown) => row === target ? { ...target, ...patch } : row)));
      fs.renameSync(index + ".next", index);
      await denied(b, Object.keys(patch).join(","));
    }
    // An index that cannot be read cannot show that the row was only retired.
    fs.writeFileSync(index, "{");
    await denied(b);
    fs.writeFileSync(index, JSON.stringify(records));
    await admitted(b);
  }
} else {
  // Retention retires report rows; the Done copy is not theirs to take along.
  assert(done && (phase === "retired" || phase === "retired-cold"), phase);
  if (phase === "retired") {
    // The real writer: past retention the rows are found gone, then dropped.
    for (const [days, name] of [[8, "later.png"], [16, "latest.png"]] as const) {
      const fresh = path.join(path.dirname(right), name);
      fs.writeFileSync(fresh, data);
      assert.deepEqual(await keepReportPictures([fresh], { now: Date.parse(at) + days * 86_400_000 }), [fresh]);
      fs.unlinkSync(fresh);
    }
    assert.deepEqual(reportMediaRows().filter(row => row.path === left || row.path === right), []);
  }
  const ownerCookie = session(owner);
  const sides = links.filter(Boolean);
  const before = await listing();
  assert(before?.frame);
  for (const link of sides) {
    await admitted(link, ownerCookie);
    await admitted(link);
  }
  // The member without the source project loses exactly that side.
  store.removeWorkspaceMember(source, member.id);
  await denied(b);
  await admitted(b, ownerCookie);
  const item = await listing();
  if (reverse) {
    assert.equal(item?.frame?.src, a);
    assert.equal(item?.frame?.before, undefined);
    await admitted(a!);
  } else assert.equal(item?.frame, null);
  grant(source);
  await admitted(b);
  assert.deepEqual(await listing(), before);
}
