import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { statePath } from "@/lib/configDir";
import type { ExecPort } from "@/lib/workflows/provision";
import { auditGithubPublication, shouldFailGithubAudit } from "../../../scripts/privacy-github-audit";
import { inspectPaths } from "../../../scripts/privacy-publication-gate";
import { fs, os, path, realExec, tickPipelines, loadPipelines, savePipelines, engineModule, finishReported, type Pipeline } from "./engine.fixture";
import { CAPTURE_DRIVERS_FILE, frameRecorder } from "./frameReceipts";
import { fixture, publishedHeadFixture, REMOTE, isBodyPatch, withoutGitProof } from "./stagePullRequest.fixture";
import { frameSection, sweepPullRequestFrames, withFrameSection, withoutFrameSection, type FramePorts } from "./pullRequestFrames";
import { ensureStagePullRequest } from "./stagePullRequest";
import { pipelineArtifactsDir } from "./store";
import { normalizeStageCompletion, parseStageVerdict, stageVerdictFrom } from "./verdict";

const MINUTE = 60_000;
const START = Date.parse("2026-01-02T03:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const PASSED = iso(START + 30 * MINUTE);
const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
/** Different bytes per name: a PNG reader ignores what follows the last chunk. */
const image = (name: string) => Buffer.concat([pixel, Buffer.from(name)]);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const DRIVER = "drivers/board.browser.test.tsx", HELPER = "drivers/harness.ts", FIXTURE = "drivers/board.fixture.tsx";
const reported = (name: string, change = {}) => ({ path: `review/${name}.png`, sha256: sha256(image(name)), width: 1440, lang: "en", theme: "light", ...change });

const stateFile = () => statePath("pull-request-frames.json");
beforeEach(() => fs.writeFileSync(stateFile(), JSON.stringify({ version: 1, since: iso(START), lanes: {} })));
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); fs.rmSync(stateFile(), { force: true }); });

/** A finished lane whose visual critic passed, its repository, and GitHub. */
async function lane(options: { frames?: ReturnType<typeof reported>[]; visibility?: string; id?: string } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pr-frames-test-"));
  const repo = path.join(root, "repo"), origin = path.join(root, "origin.git");
  const id = options.id ?? "frames-lane";
  const evidence = statePath("evidence", id);
  cleanup.push(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(evidence, { recursive: true, force: true }); });
  const git = async (cwd: string, ...args: string[]) => {
    const result = await realExec("git", ["-c", "user.name=Fixture", "-c", "user.email=noreply@example.com", "-c", "commit.gpgSign=false", ...args], cwd);
    if (result.code !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  const write = (name: string, text: string) => { const file = path.join(repo, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  const commit = async () => { await git(repo, "add", "-A"); await git(repo, "commit", "-qm", "change", "--allow-empty"); return git(repo, "rev-parse", "HEAD"); };
  fs.mkdirSync(repo);
  await git(root, "init", "-q", "--bare", origin);
  await git(repo, "init", "-q");
  write(CAPTURE_DRIVERS_FILE, JSON.stringify({ version: 1, drivers: [DRIVER], helpers: [HELPER] }));
  write(DRIVER, "driver"); write(HELPER, "helper"); write(FIXTURE, "fixture");
  const base = await commit();
  // As lanes do, this one adds a case to the driver and its fixture.
  write(DRIVER, "driver with a case"); write(FIXTURE, "fixture with a case");
  const head = await commit();
  fs.mkdirSync(path.join(evidence, "review"), { recursive: true });

  const stage = (stageId: string, roleId: string) => ({ id: stageId, effectiveRole: { roleId } });
  const attempt = (roleId: string, completedAt: string, change = {}) => ({ n: 1, state: "passed", effectiveRole: { roleId }, completedAt, startedAt: iso(START),
    reviewedHead: head, verdict: { status: "pass" }, ...change });
  let pipeline = { id, state: "running", project: "atlas", repoDir: repo, worktreeDir: repo, createdAt: iso(START), baseRef: base,
    lastPassedCommit: head, publishedCommit: head, cursor: { stageId: "after", state: "running" },
    stages: [stage("build", "builder"), stage("critic", "visual-critic"), stage("after", "reviewer")],
    runs: [{ stageId: "build", attempts: [attempt("builder", iso(START + MINUTE))] },
      { stageId: "critic", attempts: [attempt("visual-critic", PASSED, { verdict: { status: "pass", ...(options.frames ? { frames: options.frames } : {}) } })] }],
    delivery: { target: { remote: REMOTE, pr: 17 } } } as unknown as Pipeline;

  let clock = START + 31 * MINUTE, body = "Original  \r\n", state = "OPEN", autoMerge: unknown = null;
  let refusePush = false, refuseBody = false, serve = true, served = 0;
  let duringPush: (() => void) | undefined, afterRead: (() => void) | undefined;
  const calls: string[] = [], pushes: string[][] = [], logs: string[] = [];
  const exec: ExecPort = async (command, args, cwd, env, limits) => {
    expect(limits?.timeoutMs).toBeGreaterThan(0);
    if (command === "gh") {
      expect(isBodyPatch(args)).toBe(true);
      expect(args[3]).toBe("repos/example/widgets/pulls/17");
      calls.push("edit");
      if (refuseBody) return { code: 1, stdout: "", stderr: "refused" };
      body = fs.readFileSync(args.at(-1)!.slice("body=@".length), "utf8");
      return { code: 0, stdout: "", stderr: "" };
    }
    expect(command).toBe("git");
    if (args.includes("push")) {
      calls.push("push");
      pushes.push(args);
      duringPush?.();
      if (refusePush) return { code: 1, stdout: "", stderr: "refused" };
    }
    return realExec(command, args.map(arg => arg === REMOTE ? origin : arg), cwd, env, limits);
  };
  const ports: FramePorts = {
    now: () => clock, loadPipelines: () => [pipeline], exec, log: message => logs.push(message),
    run: async args => {
      if (args[0] === "api") { calls.push("visibility"); return `${options.visibility ?? "public"}\n`; }
      expect(args.slice(0, 5)).toEqual(["pr", "view", "17", "--repo", "example/widgets"]);
      calls.push("read");
      const answer = JSON.stringify({ number: 17, state, body, autoMergeRequest: autoMerge });
      afterRead?.();
      return answer;
    },
    fetch: async url => {
      served++;
      const match = /^https:\/\/raw\.githubusercontent\.com\/example\/widgets\/([a-f0-9]{40})\/(frame-\d+\.png)$/.exec(url)!;
      if (!serve) return new Response("", { status: 404 });
      const file = Bun.spawnSync(["git", "show", `${match[1]}:${match[2]}`], { cwd: origin });
      return new Response(Uint8Array.from(file.stdout), { status: file.exitCode === 0 ? 200 : 404 });
    },
  };
  return { root, repo, origin, evidence, base, head, git, write, commit, ports, calls, pushes, logs, attempt,
    body: () => body, setBody: (value: string) => { body = value; }, served: () => served,
    pipeline: () => pipeline, change: (change: Partial<Pipeline>) => { pipeline = { ...pipeline, ...change }; },
    put: (name: string, bytes = image(name)) => fs.writeFileSync(path.join(evidence, "review", `${name}.png`), bytes),
    /** What a driver run leaves behind, through the writer the drivers use. */
    capture: (names: string[], change: { at?: string; main?: string; fixture?: string; root?: string; into?: string } = {}) => {
      const recorder = frameRecorder(change.root ?? repo, change.into ?? evidence, path.join(change.root ?? repo, change.main ?? DRIVER), () => new Date(change.at ?? iso(START + 20 * MINUTE)));
      if (!recorder) return false;
      const record = recorder.fixture(change.fixture ?? FIXTURE);
      for (const name of names) { record(image(name)); fs.writeFileSync(path.join(evidence, "review", `${name}.png`), image(name)); }
      return true;
    },
    forge: (change: { refusePush?: boolean; refuseBody?: boolean; serve?: boolean; state?: string; autoMerge?: unknown; duringPush?: () => void; afterRead?: () => void }) => {
      if (change.refusePush !== undefined) refusePush = change.refusePush;
      if (change.refuseBody !== undefined) refuseBody = change.refuseBody;
      if (change.serve !== undefined) serve = change.serve;
      if (change.state !== undefined) state = change.state;
      if ("autoMerge" in change) autoMerge = change.autoMerge;
      if ("duringPush" in change) duringPush = change.duringPush;
      if ("afterRead" in change) afterRead = change.afterRead;
    },
    sweep: async (minutes = 0) => { clock += minutes * MINUTE; await sweepPullRequestFrames(ports); },
    saved: () => JSON.parse(fs.readFileSync(stateFile(), "utf8")).lanes[id],
    refs: () => git(origin, "for-each-ref", "--format=%(refname) %(objectname)"),
    hidden: async (name: string) => (await realExec("git", ["cat-file", "-e", createHash("sha1").update(`blob ${image(name).length}\0`).update(image(name)).digest("hex")], origin)).code !== 0,
  };
}

test("one stable section keeps every other byte of the description", () => {
  const result = { commit: "a".repeat(40), shown: [0] };
  const section = frameSection([reported("one")], result, "example/widgets", "1".repeat(40), false);
  const before = "Notes  \r\n\r\n", after = "\r\n---\r\nFooter  ";
  const inserted = withFrameSection(before, section);
  expect(withFrameSection(inserted, section)).toBe(inserted);
  expect(withoutFrameSection(inserted)).toBe(before);
  const later = frameSection([reported("one", { width: 390, lang: "uk", theme: "dark" })], result, "example/widgets", "1".repeat(40), true);
  const updated = withFrameSection(inserted + after, later);
  expect(updated).toBe(before + "\n\n" + later + after);
  expect(updated.match(/## Screenshots/g)).toHaveLength(1);
  expect(updated).toContain("390 px · uk · dark");
  expect(updated).toContain("From an earlier commit");
  expect(() => withFrameSection(inserted + inserted, section)).toThrow();
  expect(() => withFrameSection("<!-- delegatus:screenshots -->", section)).toThrow();
  expect(withoutFrameSection("Notes")).toBe("Notes");
});

test("a frame list decorates a pass and never costs one", () => {
  const frame = reported("one");
  expect(normalizeStageCompletion({ verdict: "pass", frames: [frame] })).toMatchObject({ verdict: { status: "pass", frames: [frame] } });
  expect(parseStageVerdict("\x60\x60\x60json\n" + JSON.stringify({ status: "pass", frames: [frame] }) + "\n\x60\x60\x60")).toMatchObject({ verdict: { frames: [frame] } });
  for (const frames of [undefined, [], "none", [{ ...frame, path: "../other.png" }], [{ ...frame, path: "/other.png" }], [{ ...frame, lang: "en\n" }],
    [{ ...frame, theme: "dark](link)" }], [{ ...frame, sha256: "wrong" }], [{ ...frame, width: 0 }]]) {
    expect(stageVerdictFrom({ status: "pass", frames })).toEqual({ status: "pass" });
    expect(normalizeStageCompletion({ verdict: "pass", frames })).toMatchObject({ verdict: { status: "pass" } });
  }
  expect(stageVerdictFrom({ status: "fail", findings: ["P1 — clipped"], frames: [frame] })).not.toHaveProperty("frames");
});

test("a visual critic that passes without frames advances its lane, and the pull request says so later", async () => {
  const f = await fixture();
  try {
    f.link();
    f.setBody("Original");
    const waiting = loadPipelines().find(p => p.id === f.id)!;
    const stage = waiting.stages[0]!, attempt = waiting.runs[0]!.attempts[0]!;
    const role = { ...attempt.effectiveRole, roleId: "visual-critic" as const, access: "read-only" as const };
    Object.assign(stage, { role: { roleId: role.roleId }, access: role.access, effectiveRole: role });
    attempt.effectiveRole = role;
    savePipelines([waiting]);
    f.h.setConversationActive(false);
    const report = await engineModule.reportStageCompletion({ verdict: "pass", summary: "Stage implementation summary." },
      { kind: "agent", role: "builder", conversationId: "conversation_stage_1" }, f.h.ports);
    expect(report.report?.verdict).toEqual({ status: "pass" });
    await tickPipelines([finishReported(f.h, "/codex/stage-1.jsonl", "pass", "Checked.")], f.h.ports);
    const settled = loadPipelines().find(p => p.id === f.id)!;
    expect(settled.stateDetail).toBeNull();
    expect(settled.cursor?.stageId).toBe("review");
    expect(settled.runs[0]!.attempts[0]!.state).toBe("passed");
    expect(f.body()).toBe("Original");

    fs.writeFileSync(stateFile(), JSON.stringify({ version: 1, since: iso(0), lanes: {} }));
    let body = f.body();
    await sweepPullRequestFrames({ now: () => Date.now(), loadPipelines, run: async () => JSON.stringify({ number: 17, state: "OPEN", body, autoMergeRequest: null }),
      exec: async (_command, args) => { body = fs.readFileSync(args.at(-1)!.slice("body=@".length), "utf8"); return { code: 0, stdout: "", stderr: "" }; } });
    expect(body).toBe(f.body() + "\n\n<!-- delegatus:screenshots -->\n\n## Screenshots\n\nThe visual check passed and recorded no frames.\n\n<!-- /delegatus:screenshots -->");
  } finally { f.close(); }
});

test("two driver frames reach the description from a ref no branch list or clone includes", async () => {
  const f = await lane({ frames: [reported("one"), reported("two", { width: 390, lang: "uk", theme: "dark" })] });
  f.capture(["one", "two"]);
  await f.sweep();
  const { commit } = f.saved().result;
  const refs = (await f.refs()).split("\n");
  expect(refs).toHaveLength(1);
  expect(refs[0]).toMatch(new RegExp(`^refs/delegatus/pr-frames/17-[a-f0-9]{16} ${commit}$`));
  expect(await f.git(f.origin, "ls-tree", "--name-only", commit)).toBe("frame-1.png\nframe-2.png");
  expect(await f.git(f.origin, "log", "-1", "--format=%P%ae %ce", commit)).toBe(await f.git(f.origin, "log", "-1", "--format=%ce %ae", commit));
  expect(f.body().startsWith("Original  \r\n\n\n<!-- delegatus:screenshots -->")).toBe(true);
  expect(f.body()).toContain(`<img alt="1440 px · en · light" width="840" src="https://raw.githubusercontent.com/example/widgets/${commit}/frame-1.png">`);
  expect(f.body()).toContain(`<img alt="390 px · uk · dark" width="390" src="https://raw.githubusercontent.com/example/widgets/${commit}/frame-2.png">`);
  expect(f.body()).toContain(`Final visual check, taken at \`${f.head.slice(0, 10)}\``);
  expect(f.body()).not.toContain("Delegatus to see");
  expect(f.body()).not.toContain("review/");
  // The edit is confirmed by one later read; then the lane costs nothing.
  await f.sweep();
  await f.sweep(1);
  expect(f.calls).toEqual(["visibility", "push", "read", "edit", "read"]);
  await f.sweep(24 * 60);
  expect(f.calls).toHaveLength(5);
  // A later commit relabels the images once, without another upload.
  f.change({ publishedCommit: "3".repeat(40) });
  await f.sweep();
  expect(f.body()).toContain("From an earlier commit");
  await f.sweep(1);
  await f.sweep(60);
  expect(f.calls.slice(5)).toEqual(["read", "edit", "read"]);
  // A newer check replaces the images in the same section and the same ref.
  f.capture(["three"], { at: iso(START + 40 * MINUTE) });
  const [build, critic] = f.pipeline().runs;
  f.change({ publishedCommit: f.head, runs: [build!, { ...critic!, attempts: [...critic!.attempts,
    f.attempt("visual-critic", iso(START + 41 * MINUTE), { n: 2, verdict: { status: "pass", frames: [reported("three")] } }) as never] }] });
  await f.sweep();
  expect(f.body().match(/<img /g)).toHaveLength(1);
  expect(f.body()).not.toContain(commit);
  expect((await f.refs()).split("\n")).toHaveLength(1);
});

test("an early draft gets its images when the checked commit is published, and a later commit relabels them once", async () => {
  const f = await lane({ frames: [reported("one")] });
  f.capture(["one"]);
  // The draft shows the build; the fix the critic passed is accepted locally.
  f.change({ publishAfterReview: true, publishedCommit: f.base });
  await f.sweep();
  await f.sweep(60);
  expect(f.calls).toEqual([]);
  expect(f.body()).toBe("Original  \r\n");
  f.change({ publishedCommit: f.head, state: "completed", cursor: null });
  for (let i = 0; i < 6; i++) await f.sweep(60);
  expect(f.body()).toContain(`Final visual check, taken at \`${f.head.slice(0, 10)}\``);
  expect(f.calls).toEqual(["visibility", "push", "read", "edit", "read"]);

  // A commit accepted after the check counts once the pull request has it.
  const later = "3".repeat(40);
  f.change({ state: "running", lastPassedCommit: later });
  await f.sweep(60);
  expect(f.calls).toHaveLength(5);
  f.change({ publishedCommit: later });
  for (let i = 0; i < 3; i++) await f.sweep(60);
  expect(f.body()).toContain("From an earlier commit");
  expect(f.calls.slice(5)).toEqual(["read", "edit", "read"]);
});

test("the accepted commit moving ahead during the upload holds the description", async () => {
  const f = await lane({ frames: [reported("one")] });
  f.capture(["one"]);
  f.change({ publishAfterReview: true });
  f.forge({ duringPush: () => f.change({ lastPassedCommit: "3".repeat(40) }) });
  await f.sweep();
  expect(f.calls).toEqual(["visibility", "push", "read"]);
});

test("a section settled under another commit is corrected when the pull request returns to the checked one", async () => {
  const f = await lane({ frames: [reported("one")] });
  f.capture(["one"]);
  f.change({ publishedCommit: f.base });
  await f.sweep();
  await f.sweep(1);
  expect(f.saved().settled).toBe(f.base);
  expect(f.body()).toContain("From an earlier commit");
  f.change({ publishedCommit: f.head });
  for (let i = 0; i < 3; i++) await f.sweep(60);
  expect(f.body()).toContain("Final visual check, taken at");
  expect(f.calls.filter(call => call === "push")).toHaveLength(1);
  expect(f.calls.filter(call => call === "edit")).toHaveLength(2);
});

test("a frame of unknown origin stays out of a public repository, and the description says where it is", async () => {
  const f = await lane({ frames: [reported("known"), reported("unknown")] });
  f.capture(["known"]);
  f.put("unknown");
  await f.sweep();
  expect(f.body().match(/<img /g)).toHaveLength(1);
  expect(f.body()).toContain("1 frame is not shown here: no capture record proves it was taken from test data. Open the visual check of this lane in Delegatus to see it.");
  expect(await f.hidden("known")).toBe(false);
  expect(await f.hidden("unknown")).toBe(true);
});

const hostile: [string, (f: Awaited<ReturnType<typeof lane>>) => unknown][] = [
  ["no capture record", f => f.put("one")],
  ["a record from before the lane", f => f.capture(["one"], { at: iso(START - 10 * MINUTE) })],
  ["a record from after the check", f => f.capture(["one"], { at: iso(START + 45 * MINUTE) })],
  ["a record file older than the lane", f => { f.capture(["one"]); const directory = path.join(f.evidence, "frame-receipts");
    for (const name of fs.readdirSync(directory)) fs.utimesSync(path.join(directory, name), 1, 1); }],
  ["another file's record", f => { f.capture(["other"]); f.put("one"); }],
  ["a file replaced after the check", f => { f.capture(["one"]); f.put("one", image("replaced")); }],
  ["a link out of the evidence", f => { f.capture(["one"]); const file = path.join(f.evidence, "review", "one.png"), outside = path.join(f.root, "outside.png");
    fs.renameSync(file, outside); fs.symlinkSync(outside, file); }],
  ["a driver edited for the run", f => { f.write(DRIVER, "points at the live board"); f.capture(["one"]); }],
  ["a helper edited for the run", f => { f.write(HELPER, "records any page"); f.capture(["one"]); }],
  ["a fixture edited for the run", f => { f.write(FIXTURE, "real names"); f.capture(["one"]); }],
  ["a source that is no fixture", f => f.capture(["one"], { fixture: HELPER })],
  ["a driver the lane appointed itself", async f => {
    f.write("drivers/own.browser.test.tsx", "own"); f.write(CAPTURE_DRIVERS_FILE, JSON.stringify({ version: 1, drivers: [DRIVER, "drivers/own.browser.test.tsx"], helpers: [HELPER] }));
    const head = await f.commit();
    f.change({ publishedCommit: head, runs: f.pipeline().runs.map(run => ({ ...run, attempts: run.attempts.map(entry => ({ ...entry, reviewedHead: head })) })) });
    expect(f.capture(["one"], { main: "drivers/own.browser.test.tsx" })).toBe(true); }],
  ["a base without a driver list", f => { f.capture(["one"]); f.change({ baseRef: "" }); }],
];
test.each(hostile)("public proof refuses %s", async (_name, prepare) => {
  const f = await lane({ frames: [reported("one")] });
  await prepare(f);
  await f.sweep();
  expect(f.calls).toEqual(["visibility", "read", "edit"]);
  expect(await f.refs()).toBe("");
  expect(f.body()).toContain("1 frame is not shown here");
  expect(f.body()).not.toContain("<img ");
});

test("an unlisted program records nothing, and an interrupted record file keeps its whole lines", async () => {
  const f = await lane({ frames: [reported("one")] });
  expect(f.capture(["one"], { main: "drivers/other.test.ts" })).toBe(false);
  f.capture(["one"]);
  const directory = path.join(f.evidence, "frame-receipts");
  fs.appendFileSync(path.join(directory, fs.readdirSync(directory)[0]!), '{"run":');
  await f.sweep();
  expect(f.body()).toContain("<img ");
});

test("a private repository shows every final frame through the reader's own session", async () => {
  const f = await lane({ frames: [reported("one"), reported("gone")], visibility: "private" });
  f.put("one");
  await f.sweep();
  expect(f.body()).toContain(`https://github.com/example/widgets/blob/${f.saved().result.commit}/frame-1.png?raw=true`);
  expect(f.served()).toBe(0);
  expect(f.body()).toContain("1 frame is not shown here");
});

test("an unreadable visibility never counts as private", async () => {
  const f = await lane({ frames: [reported("one")], visibility: "" });
  f.put("one");
  await f.sweep();
  expect(f.calls).toEqual(["visibility"]);
  expect(await f.refs()).toBe("");
});

test.each([["push", { refusePush: true }], ["serving", { serve: false }]] as const)(
  "a %s failure is retried a bounded number of times, then the description says it in one line", async (kind, failure) => {
    const f = await lane({ frames: [reported("one")] });
    f.capture(["one"]);
    f.forge(failure);
    for (let tries = 0; tries < 10; tries++) await f.sweep(60);
    expect(f.calls.filter(call => call === "push")).toHaveLength(5);
    expect(f.calls.filter(call => call === "edit")).toHaveLength(1);
    expect(f.body()).toBe("Original  \r\n\n\n<!-- delegatus:screenshots -->\n\n## Screenshots\n\nThe frames of the visual check could not be published here. Open the visual check of this lane in Delegatus to see them.\n\n<!-- /delegatus:screenshots -->");
    expect(f.pipeline().state).toBe("running");
    if (kind === "push") expect(await f.refs()).toBe("");
  });

test("a passing outage delays the images only, and an unreachable description is given up", async () => {
  const f = await lane({ frames: [reported("one")] });
  f.capture(["one"]);
  f.forge({ refusePush: true });
  await f.sweep();
  await f.sweep();
  expect(f.calls.filter(call => call === "push")).toHaveLength(1);
  f.forge({ refusePush: false, refuseBody: true });
  await f.sweep(1);
  expect(f.calls.filter(call => call === "push")).toHaveLength(2);
  for (let tries = 0; tries < 10; tries++) await f.sweep(60);
  // The upload is kept: only the edit repeats, and it stops.
  expect(f.calls.filter(call => call === "push")).toHaveLength(2);
  expect(f.calls.filter(call => call === "edit")).toHaveLength(5);
  expect(f.body()).toBe("Original  \r\n");
});

test.each(["queued", "checking", "waiting-checks", "updating", "merging", "refreshing"] as const)(
  "a pull request that is %s is neither read nor edited until it lands", async merging => {
    const f = await lane({ frames: [reported("one")] });
    f.capture(["one"]);
    f.change({ state: "completed", merge: { state: merging } as never });
    for (let tries = 0; tries < 3; tries++) await f.sweep(60);
    expect(f.calls).toEqual([]);
    f.change({ merge: { state: "merged" } as never });
    f.forge({ state: "MERGED" });
    await f.sweep();
    expect(f.body()).toContain("<img ");
  });

test("a lane that enters the merge queue or a settlement during the upload keeps its description untouched", async () => {
  for (const change of [{ state: "completed", merge: { state: "queued" } }, { cursor: { stageId: "after", state: "committing" } }] as unknown as Partial<Pipeline>[]) {
    const f = await lane({ frames: [reported("one")] });
    f.capture(["one"]);
    f.forge({ duringPush: () => f.change(change) });
    await f.sweep();
    expect(f.calls).toEqual(["visibility", "push", "read"]);
    fs.writeFileSync(stateFile(), JSON.stringify({ version: 1, since: iso(START), lanes: {} }));
  }
});

test("a lane that just finished gets time to enter the merge queue, and GitHub's own auto-merge is respected", async () => {
  const f = await lane({ frames: [] });
  f.change({ state: "completed" });
  await f.sweep();
  expect(f.calls).toEqual([]);
  f.forge({ autoMerge: { mergeMethod: "SQUASH" } });
  await f.sweep(2);
  await f.sweep(5);
  expect(f.calls).toEqual(["read"]);
  f.forge({ autoMerge: null, state: "MERGED" });
  await f.sweep(15);
  expect(f.body()).toContain("recorded no frames");
});

test("a section lost to a concurrent edit is written again from the kept upload", async () => {
  const f = await lane({ frames: [reported("one")] });
  f.capture(["one"]);
  await f.sweep();
  f.setBody("Rewritten by a stage.");
  await f.sweep(1);
  await f.sweep(5);
  expect(f.body()).toMatch(/^Rewritten by a stage\.\n\n<!-- delegatus:screenshots -->/);
  expect(f.calls.filter(call => call === "push")).toHaveLength(1);
});

test("checks that passed before the first sweep leave their pull requests alone", async () => {
  const f = await lane();
  fs.rmSync(stateFile());
  await f.sweep();
  f.change({});
  await f.sweep(60);
  expect(f.calls).toEqual([]);
});

test("the later lane on one pull request owns its section", async () => {
  const older = await lane({ id: "older-lane" });
  const newer = await lane({ id: "newer-lane" });
  newer.change({ runs: newer.pipeline().runs.map(run => ({ ...run, attempts: run.attempts.map(entry => ({ ...entry, completedAt: iso(START + 31 * MINUTE) })) })) });
  await sweepPullRequestFrames({ ...newer.ports, loadPipelines: () => [older.pipeline(), newer.pipeline()] });
  expect(newer.calls).toEqual(["read", "edit"]);
  expect(older.calls).toEqual([]);
});

test("screenshots that arrive while a stage edits the description do not fail the stage", async () => {
  const f = await publishedHeadFixture();
  const section = frameSection([], { shown: [] }, "example/widgets", "1".repeat(40), false);
  try {
    f.pipeline.delivery!.pendingPullRequestRefresh = { epoch: f.pipeline.delivery!.epoch, sha: f.row.headRefOid, number: 17, summary: "Fix stage passed." };
    let body = "Original";
    fs.mkdirSync(pipelineArtifactsDir(f.id), { recursive: true });
    const result = await ensureStagePullRequest(f.pipeline, f.attempt, withoutGitProof(async (command, args) => {
      expect(command).toBe("gh");
      if (isBodyPatch(args)) body = withFrameSection(fs.readFileSync(args.at(-1)!.slice("body=@".length), "utf8"), section);
      return { code: 0, stdout: JSON.stringify({ ...f.row, body, title: "Test change" }), stderr: "" };
    }), undefined, f.timing);
    expect(result).toEqual({ ok: true });
    expect(body).toContain("Fix stage passed.");
  } finally { f.close(); }
});

test("every section passes the publication gate, and the tracker audit reads the images without failing", async () => {
  const commit = "a".repeat(40), frames = [reported("one"), reported("two")], head = "1".repeat(40);
  const sections = [frameSection(frames, { commit, shown: [0] }, "example/widgets", head, false), frameSection(frames, { commit, shown: [0, 1] }, "example/widgets", head, true),
    frameSection(frames, { shown: [], failed: true }, "example/widgets", head, false), frameSection([], { shown: [] }, "example/widgets", head, false)];
  for (const [index, section] of sections.entries()) {
    const file = statePath(`section-${index}.md`);
    fs.writeFileSync(file, section);
    try { expect([...inspectPaths([file])]).toEqual([]); } finally { fs.unlinkSync(file); }
  }
  const fetched: string[] = [];
  const findings = await auditGithubPublication({ repo: "example/widgets", number: 17, token: ["fixture", "only"].join("-"), requireKnownValues: false, fetcher: async input => {
    const url = new URL(input);
    if (url.hostname === "raw.githubusercontent.com") { fetched.push(url.pathname); return new Response(Uint8Array.from(pixel), { headers: { "content-type": "image/png" } }); }
    return Response.json(url.pathname.endsWith("/issues/17") ? { body: sections[0] } : []);
  } });
  expect(fetched).toEqual([`/example/widgets/${commit}/frame-1.png`]);
  expect(shouldFailGithubAudit(findings, true)).toBe(false);
});
