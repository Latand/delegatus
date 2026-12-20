import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/* The sandbox is in place before any application module is imported. */
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "album-file-grant-")));
const home = path.join(root, "home");
/* Each case gets its own state and evidence folders: the team store keeps its
   members in the state database. */
let state = path.join(root, "state");
let evidence = path.join(root, "evidence");
const saved = Object.fromEntries(["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "LLV_STATE_DIR", "LLV_EVIDENCE_ROOTS"].map(key => [key, process.env[key]]));
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = path.join(root, "config");
process.env.XDG_CACHE_HOME = path.join(root, "cache");
process.env.LLV_STATE_DIR = state;
process.env.LLV_EVIDENCE_ROOTS = evidence;
const transcripts = path.join(home, ".claude", "projects", "fixture");
for (const dir of [home, state, evidence, transcripts]) fs.mkdirSync(dir, { recursive: true });

const { NextRequest } = await import("next/server");
const { GET: artifactGET } = await import("@/app/api/artifact/route");
const { GET: imageGET } = await import("@/app/api/image/route");
const { GET: albumGET } = await import("@/app/api/tasks/[id]/album/route");
const { GET: inboxGET, DELETE: inboxDELETE } = await import("@/app/api/inbox/route");
const { GET: frameGET } = await import("@/app/api/artifact/frame/[...rest]/route");
const { INBOX_DIR } = await import("@/lib/inbox");
const { replaceConversationCatalog } = await import("@/lib/scanner/conversationCatalog");
const { projectForCwd } = await import("@/lib/scanner/describe");
const { saveTasks } = await import("@/lib/tasks/store");
const { resetTeamStoreForTests, teamStore } = await import("@/lib/team/store");
const { MEMBER_COOKIE, mintSession } = await import("@/lib/team/sessions");
const { createWorkspace } = await import("@/lib/team/workspaces");
const { resetTranscriptIndex } = await import("./transcriptIndex");
const { resetNamedFiles } = await import("./namedFiles");
const world = await import("./world");

/* The album route and the file grant both read the production world. The
   fixture's transcripts stand in for an admitted scanner root, as in
   world.test.ts; everything else (tasks, pipelines, registry) is the real store. */
const productionDeps = world.productionAlbumDeps;
const albumDeps = spyOn(world, "productionAlbumDeps").mockImplementation(() => {
  const deps = productionDeps();
  return { ...deps, world: { ...deps.world, transcriptAllowed: (file: string) => file.startsWith(transcripts + path.sep) } };
});

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const W_ALPHA = `w_${"a".repeat(32)}`;
const W_BETA = `w_${"b".repeat(32)}`;
const AT = "2026-12-17T06:00:00.000Z";
const NOW = Date.parse(AT);
const cookies = new Map<string, string>();

function picture(file: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, PNG);
  return file;
}

/** An agent message that names pictures by path, as a stage report does. */
function transcript(name: string, files: string[]): string {
  const file = path.join(transcripts, `${name}.jsonl`);
  const text = files.map(entry => `Rendered ${entry} for review.`).join("\n");
  fs.writeFileSync(file, JSON.stringify({ type: "assistant", timestamp: AT, message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n");
  return file;
}

/** One more line of a conversation, appended as a running agent appends it. */
function append(file: string, line: Record<string, unknown>): void {
  fs.appendFileSync(file, JSON.stringify({ timestamp: AT, ...line }) + "\n");
}

function request(url: string, member: string | null, method = "GET"): InstanceType<typeof NextRequest> {
  const headers: Record<string, string> = { host: "127.0.0.1" };
  if (member) headers.cookie = `${MEMBER_COOKIE}=${cookies.get(member)}`;
  if (method !== "GET") headers.origin = "http://127.0.0.1";
  return new NextRequest(`http://127.0.0.1${url}`, { headers, method });
}

async function status(response: Response): Promise<number> {
  await response.body?.cancel();
  return response.status;
}

let alphaScratch = "";
let alphaEvidence = "";
let betaEvidence = "";
let privateFile = "";
let alphaTranscriptPath = "";

beforeEach(() => {
  resetTranscriptIndex();
  resetNamedFiles();
  resetTeamStoreForTests();
  cookies.clear();
  const directory = fs.mkdtempSync(path.join(root, "case-"));
  state = path.join(directory, "state");
  evidence = path.join(directory, "evidence");
  for (const dir of [state, evidence]) fs.mkdirSync(dir, { recursive: true });
  process.env.LLV_STATE_DIR = state;
  process.env.LLV_EVIDENCE_ROOTS = evidence;
  /* Pictures in places whose folder resolves to no workspace project: the
     product's stage scratch and an evidence root. */
  alphaScratch = picture(path.join(state, "scratch", "lane-alpha", "shot.png"));
  alphaEvidence = picture(path.join(evidence, "lane-alpha", "after.png"));
  betaEvidence = picture(path.join(evidence, "lane-beta", "secret.png"));
  privateFile = picture(path.join(home, ".codex", "shot.png"));
  const alphaTranscript = transcript("alpha", [alphaScratch, alphaEvidence, privateFile]);
  alphaTranscriptPath = alphaTranscript;
  const betaTranscript = transcript("beta", [betaEvidence]);
  replaceConversationCatalog([
    { path: alphaTranscript, project: "repo-alpha" },
    { path: betaTranscript, project: "repo-beta" },
  ] as never);
  saveTasks((["alpha", "beta"] as const).map(name => ({
    id: `task-${name}`, project: `repo-${name}`, text: name, status: "assigned", placement: "unplaced",
    assignments: [{ path: name === "alpha" ? alphaTranscript : betaTranscript, panePid: null, state: "linked", error: null, at: AT }],
    createdAt: AT, updatedAt: AT,
  })) as never);
  const store = teamStore();
  for (const [id, role] of [["m_owner", "owner"], ["m_alpha", "member"], ["m_beta", "member"]] as const) {
    store.insertMember({ id, name: id, role, status: "active", color: "teal", telegram: null, createdAt: AT, createdBy: "claim", revokedAt: null });
    cookies.set(id, mintSession(store, id, "claim", { surface: "desktop", browser: "chrome" }, NOW).value);
  }
  createWorkspace(store, store.member("m_owner")!, { id: W_ALPHA, name: "Alpha", projects: ["repo-alpha"] });
  createWorkspace(store, store.member("m_owner")!, { id: W_BETA, name: "Beta", projects: ["repo-beta"] });
  store.putWorkspaceMember(W_ALPHA, "m_alpha", "member", "m_owner", AT);
  store.putWorkspaceMember(W_BETA, "m_beta", "member", "m_owner", AT);
});

afterAll(() => {
  albumDeps.mockRestore();
  replaceConversationCatalog([]);
  resetTeamStoreForTests();
  resetTranscriptIndex();
  resetNamedFiles();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

async function album(taskId: string, member: string): Promise<Array<{ src: string; name: string | null; via: string }>> {
  const response = await albumGET(request(`/api/tasks/${taskId}/album`, member), { params: Promise.resolve({ id: taskId }) });
  expect(response.status).toBe(200);
  return (await response.json()).items;
}

test("the pictures' folders resolve to no workspace project", () => {
  for (const file of [alphaScratch, alphaEvidence]) expect(["repo-alpha", "repo-beta"]).not.toContain(projectForCwd(path.dirname(file)));
});

test("a workspace member loads every named picture of their task from scratch and evidence folders", async () => {
  const items = await album("task-alpha", "m_alpha");
  expect(items.map(item => [item.name, item.via]).sort()).toEqual([["after.png", "named"], ["shot.png", "named"]]);
  for (const item of items) {
    const response = await artifactGET(request(item.src, "m_alpha"));
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).equals(PNG)).toBe(true);
    /* The image route answers the same task-bound read. */
    const image = new URLSearchParams(item.src.slice(item.src.indexOf("?") + 1));
    expect(await status(await imageGET(request(`/api/image?${image}`, "m_alpha")))).toBe(200);
  }
  /* The owner is unchanged, with and without the task. */
  for (const item of items) expect(await status(await artifactGET(request(item.src, "m_owner")))).toBe(200);
  expect(await status(await artifactGET(request(`/api/artifact?${new URLSearchParams({ path: alphaScratch })}`, "m_owner")))).toBe(200);
});

test("outside the workspace and outside the task the same reads stay refused", async () => {
  const items = await album("task-alpha", "m_alpha");
  expect(items).toHaveLength(2);
  const read = (route: "artifact" | "image", query: Record<string, string>, member: string) =>
    (route === "artifact" ? artifactGET : imageGET)(request(`/api/${route}?${new URLSearchParams(query)}`, member));
  for (const route of ["artifact", "image"] as const) {
    /* A member of another workspace, holding the exact album address. */
    for (const item of items) expect(await status(await read(route, Object.fromEntries(new URLSearchParams(item.src.slice(item.src.indexOf("?") + 1))), "m_beta"))).toBe(403);
    /* No task named: the folder decides, as before. */
    expect(await status(await read(route, { path: alphaScratch }, "m_alpha"))).toBe(403);
    /* Another workspace's task, and that task's own picture. */
    expect(await status(await read(route, { path: betaEvidence, taskId: "task-beta" }, "m_alpha"))).toBe(403);
    /* Their own task does not name the other workspace's picture. */
    expect(await status(await read(route, { path: betaEvidence, taskId: "task-alpha" }, "m_alpha"))).toBe(403);
    /* An unknown task grants nothing. */
    expect(await status(await read(route, { path: alphaScratch, taskId: "task-missing" }, "m_alpha"))).toBe(403);
    /* A tool home folder stays closed even when the task names a file in it. */
    expect(await status(await read(route, { path: privateFile, taskId: "task-alpha" }, "m_alpha"))).toBe(403);
    expect(await status(await read(route, { path: privateFile, taskId: "task-alpha" }, "m_owner"))).toBe(403);
  }
  /* Signed out, a task id does not open anything. */
  expect(await status(await artifactGET(request(`/api/artifact?${new URLSearchParams({ path: alphaScratch, taskId: "task-alpha" })}`, null)))).toBe(401);
});

const query = (values: Record<string, string>) => new URLSearchParams(values).toString();

test("a member loads a conversation feed picture of their task with no album ever opened", async () => {
  /* The feed asks for the picture its message names, for the task that holds
     the conversation; nothing indexed the task's album before. */
  const image = await imageGET(request(`/api/image?${query({ path: alphaScratch, taskId: "task-alpha" })}`, "m_alpha"));
  expect(image.status).toBe(200);
  expect(Buffer.from(await image.arrayBuffer()).equals(PNG)).toBe(true);
  /* The feed's image card and the document preview read the same picture. */
  expect(await status(await artifactGET(request(`/api/artifact?${query({ path: alphaEvidence, taskId: "task-alpha" })}`, "m_alpha")))).toBe(200);
  expect(await status(await artifactGET(request(`/api/artifact?${query({ path: alphaEvidence, taskId: "task-alpha", mode: "meta" })}`, "m_alpha")))).toBe(200);
  /* A file:// spelling and a later message are read too. */
  const later = picture(path.join(state, "scratch", "lane-alpha", "later.png"));
  append(alphaTranscriptPath, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `![after](file://${later})` }] } });
  expect(await status(await imageGET(request(`/api/image?${query({ path: later, taskId: "task-alpha" })}`, "m_alpha")))).toBe(200);
  /* The owner is unchanged and needs no task. */
  expect(await status(await imageGET(request(`/api/image?${query({ path: alphaScratch })}`, "m_owner")))).toBe(200);
});

test("a member previews a report their task names and the pictures and files it links", async () => {
  const lane = path.join(state, "scratch", "lane-alpha");
  const linked = picture(path.join(lane, "shots", "linked.png"));
  const unlinked = picture(path.join(lane, "shots", "unlinked.png"));
  fs.writeFileSync(path.join(lane, "notes.txt"), "notes\n");
  const report = path.join(lane, "report.md");
  fs.writeFileSync(report, "# Report\n\n![after](shots/linked.png)\n\n[notes](./notes.txt)\n");
  const unnamed = path.join(lane, "unnamed.md");
  fs.writeFileSync(unnamed, "![after](shots/unlinked.png)\n");
  append(alphaTranscriptPath, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `Report: ${report}:1` }] } });
  const artifact = (values: Record<string, string>, member = "m_alpha") => artifactGET(request(`/api/artifact?${query(values)}`, member));

  /* The report itself: metadata and bytes. */
  expect(await status(await artifact({ path: report, taskId: "task-alpha", mode: "meta" }))).toBe(200);
  expect(await (await artifact({ path: report, taskId: "task-alpha" })).text()).toContain("# Report");
  /* What it links, read for the same task from that report. */
  expect(await status(await artifact({ path: linked, taskId: "task-alpha", from: report }))).toBe(200);
  expect(await status(await artifact({ path: path.join(lane, "notes.txt"), taskId: "task-alpha", from: report }))).toBe(200);
  expect(await status(await imageGET(request(`/api/image?${query({ path: linked, taskId: "task-alpha", from: report })}`, "m_alpha")))).toBe(200);

  /* Refused: the linked picture without the report, a picture the report
     does not link, a report the task never named, another workspace's task,
     and another workspace's member with the exact address. */
  expect(await status(await artifact({ path: linked, taskId: "task-alpha" }))).toBe(403);
  expect(await status(await artifact({ path: unlinked, taskId: "task-alpha", from: report }))).toBe(403);
  expect(await status(await artifact({ path: unlinked, taskId: "task-alpha", from: unnamed }))).toBe(403);
  expect(await status(await artifact({ path: unnamed, taskId: "task-alpha" }))).toBe(403);
  expect(await status(await artifact({ path: linked, taskId: "task-beta", from: report }))).toBe(403);
  expect(await status(await artifact({ path: report, taskId: "task-alpha" }, "m_beta"))).toBe(403);
  expect(await status(await artifact({ path: linked, taskId: "task-alpha", from: report }, "m_beta"))).toBe(403);
});

test("a picture only a tool's output listed is not one the task shows", async () => {
  const listed = picture(path.join(state, "scratch", "lane-alpha", "listed.png"));
  append(alphaTranscriptPath, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call-1", content: `shots:\n${listed}` }] } });
  expect(await status(await imageGET(request(`/api/image?${query({ path: listed, taskId: "task-alpha" })}`, "m_alpha")))).toBe(403);
  expect(await status(await artifactGET(request(`/api/artifact?${query({ path: listed, taskId: "task-alpha" })}`, "m_alpha")))).toBe(403);
});

test("a member sees a picture pasted into their task's conversation; deleting it stays the operator's", async () => {
  const name = "img-member-grant.png";
  const pasted = picture(path.join(INBOX_DIR, name));
  const other = picture(path.join(INBOX_DIR, "img-not-shown.png"));
  append(alphaTranscriptPath, { type: "user", message: { role: "user", content: `Look at this\n${pasted}` } });
  const inbox = (values: Record<string, string>, member: string | null) => inboxGET(request(`/api/inbox?${query(values)}`, member));

  expect(await status(await inbox({ name, taskId: "task-alpha" }, "m_alpha"))).toBe(200);
  /* Refused: no task, a task that does not show it, another workspace. */
  expect(await status(await inbox({ name }, "m_alpha"))).toBe(403);
  expect(await status(await inbox({ name: path.basename(other), taskId: "task-alpha" }, "m_alpha"))).toBe(403);
  expect(await status(await inbox({ name, taskId: "task-beta" }, "m_alpha"))).toBe(403);
  expect(await status(await inbox({ name, taskId: "task-alpha" }, "m_beta"))).toBe(403);
  expect(await status(await inbox({ name, taskId: "task-alpha" }, null))).toBe(401);
  /* A read grants no delete. */
  expect(await status(await inboxDELETE(request(`/api/inbox?${query({ name, taskId: "task-alpha" })}`, "m_alpha", "DELETE")))).toBe(403);
  expect(fs.existsSync(pasted)).toBe(true);
  /* The owner is unchanged. */
  expect(await status(await inbox({ name: path.basename(other) }, "m_owner"))).toBe(200);
});

test("a member opens an HTML report their task names, and the frame keeps serving it", async () => {
  const lane = path.join(state, "scratch", "lane-alpha", "html");
  fs.mkdirSync(lane, { recursive: true });
  const report = path.join(lane, "index.html");
  fs.writeFileSync(report, "<!doctype html><title>r</title><p>report</p>");
  append(alphaTranscriptPath, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `Rendered ${report}` }] } });
  const meta = await artifactGET(request(`/api/artifact?${query({ path: report, taskId: "task-alpha", mode: "meta" })}`, "m_alpha"));
  expect(meta.status).toBe(200);
  const frame = (await meta.json()).frame as string;
  const page = await frameGET(new NextRequest(`http://127.0.0.1${frame}`, { headers: { host: "127.0.0.1", "sec-fetch-site": "cross-site", "sec-fetch-dest": "iframe" } }));
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("report");
  /* Without the task the report stays refused. */
  expect(await status(await artifactGET(request(`/api/artifact?${query({ path: report, mode: "meta" })}`, "m_alpha")))).toBe(403);
});
