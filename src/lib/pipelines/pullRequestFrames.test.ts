import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { statePath } from "@/lib/configDir";
import type { ExecPort } from "@/lib/workflows/provision";
import { auditGithubPublication, shouldFailGithubAudit } from "../../../scripts/privacy-github-audit";
import { inspectPaths } from "../../../scripts/privacy-publication-gate";
import { fs, path, realExec, engineModule, tickPipelines, loadPipelines, finishReported } from "./engine.fixture";
import { fixture, publishedHeadFixture, REMOTE, isBodyPatch } from "./stagePullRequest.fixture";
import { finalVisualPass, screenshotBody, visualPassPolicy, NO_FRAME_REMOTE } from "./pullRequestFrames";
import { ensureStagePullRequest, sweepPullRequestFrames } from "./stagePullRequest";
import { isStoredPipeline } from "./storedRecord";
import { normalizeStageCompletion, parseStageVerdict, stageVerdictFrom } from "./verdict";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const frame = { path: "review/final.png", sha256: createHash("sha256").update(png).digest("hex"),
  width: 390, lang: "uk", theme: "dark", syntheticOnly: true };
const at = "2026-01-02T03:04:05.000Z";
const receipt = { repository: "example/widgets", prRepository: "example/widgets", number: 17,
  commit: "a".repeat(40), head: "1".repeat(40), digest: "b".repeat(64) };

test("one stable section preserves surrounding bytes, replaces old captions and distinguishes an earlier head", () => {
  const before = "Notes  \r\n\r\n";
  const after = "\r\n---\r\nFooter  ";
  const inserted = screenshotBody(before, [frame], receipt, receipt.head);
  expect(screenshotBody(inserted, [frame], receipt, receipt.head)).toBe(inserted);
  const updated = screenshotBody(inserted + after, [{ ...frame, width: 1440, lang: "en", theme: "light" }], receipt, "2".repeat(40));
  expect(updated.startsWith(before + "\n\n<!-- delegatus:screenshots -->")).toBe(true);
  expect(updated.endsWith("<!-- /delegatus:screenshots -->" + after)).toBe(true);
  expect(updated.match(/## Screenshots/g)).toHaveLength(1);
  expect(updated).toContain("1440 px · en · light");
  expect(updated).not.toContain("390 px");
  expect(updated).toContain("Earlier head");
  expect(() => screenshotBody(inserted + inserted, [frame], receipt, receipt.head)).toThrow();
  expect(() => screenshotBody("<!-- delegatus:screenshots -->", [frame], receipt, receipt.head)).toThrow();
});

test("MCP, fallback and durable verdicts keep exactly the reviewed set and constrain private paths and public metadata", () => {
  const verdict = { status: "pass" as const, frames: [frame] };
  expect(normalizeStageCompletion({ verdict: "pass", frames: [frame] })).toMatchObject({ verdict });
  expect(parseStageVerdict("\x60\x60\x60json\n" + JSON.stringify(verdict) + "\n\x60\x60\x60")).toMatchObject({ verdict });
  expect(stageVerdictFrom(verdict)).toEqual(verdict);
  for (const change of [{ path: "../other.png" }, { path: "/other.png" }, { width: 0 }, { lang: "en\n" },
    { theme: "dark](link)" }, { sha256: "wrong" }, { syntheticOnly: "yes" }]) {
    expect(stageVerdictFrom({ ...verdict, frames: [{ ...frame, ...change }] })).toBeNull();
  }
});

test.each([false, undefined])("a missing or negative fixture attestation parks before delivery (%s)", async syntheticOnly => {
  const f = await fixture();
  try {
    await f.commit();
    f.h.setConversationActive(false);
    const report = await engineModule.reportStageCompletion({ verdict: "pass", frames: [{ ...frame, syntheticOnly }] },
      { kind: "agent", role: "builder", conversationId: "conversation_stage_1" }, f.h.ports);
    expect(report.report).toBeDefined();
    await tickPipelines([finishReported(f.h, "/codex/stage-1.jsonl", "pass", "Checked.")], f.h.ports);
    const lane = loadPipelines().find(p => p.id === f.id)!;
    expect(lane.state).toBe("needs_decision");
    expect(lane.runs[0]!.attempts[0]!.verdict?.findings?.[0]).toContain("Fix the visual fixtures");
    expect(f.calls).toEqual([]);
  } finally { f.close(); }
});

async function forge(linked = true) {
  const f = await publishedHeadFixture(linked);
  const { pipeline, attempt, row } = f;
  const dir = statePath("evidence", f.id);
  fs.mkdirSync(path.join(dir, "review"), { recursive: true });
  fs.writeFileSync(path.join(dir, frame.path), png);
  attempt.state = "passed";
  attempt.completedAt = at;
  attempt.reviewedHead = row.headRefOid;
  attempt.verdict = { status: "pass", frames: [frame] };
  attempt.output = "Rendered product screens.";
  let body = "Original  \r\n";
  let exists = linked, pushes = 0, patches = 0;
  let losePush = false, changeBody = false;
  const exec: ExecPort = async (cmd, args, cwd, env, options) => {
    if (cmd === "git") {
      const push = args[0] === "push";
      if (push || args[0] === "ls-remote") expect(args).toContain(REMOTE);
      if (push) {
        expect(args.at(-1)).toMatch(/^[a-f0-9]*:refs\/heads\/pr-frames\/17-/);
        pushes++;
      }
      const result = await realExec(cmd, args.map(arg => arg === REMOTE ? f.origin : arg), cwd, env, options);
      if (push && changeBody) body += "Concurrent edit.";
      if (push && losePush) return { code: null, stdout: "", stderr: "" };
      return result;
    }
    expect(cmd).toBe("gh");
    if (isBodyPatch(args)) {
      patches++;
      body = fs.readFileSync(args.at(-1)!.slice("body=@".length), "utf8");
    } else if (args[1] === "create") {
      body = fs.readFileSync(args[args.indexOf("--body-file") + 1]!, "utf8");
      exists = true;
    } else expect(["list", "view"]).toContain(args[1]!);
    const pr = { ...row, body, title: "Test change" };
    return { code: 0, stdout: JSON.stringify(args[1] === "list" ? (exists ? [pr] : []) : pr), stderr: "" };
  };
  return { ...f, dir, exec, body: () => body, calls: () => [pushes, patches],
    lose: () => { losePush = true; }, race: () => { changeBody = true; },
    publish: () => ensureStagePullRequest(pipeline, attempt, exec),
    refs: () => f.git(f.origin, "for-each-ref", "--format=%(objectname)", "refs/heads/pr-frames"),
    close: () => { fs.rmSync(dir, { recursive: true, force: true }); f.close(); } };
}

test("the last passing critic supersedes previous rounds and a subsequent builder cannot attest for it", async () => {
  const f = await forge();
  try {
    const { pipeline, attempt } = f;
    const run = pipeline.runs[1]!;
    pipeline.stages[1]!.effectiveRole.roleId = "visual-critic";
    expect(finalVisualPass(pipeline, attempt)).toBeUndefined();
    const critic = { ...attempt, effectiveRole: pipeline.stages[1]!.effectiveRole };
    const last = { ...critic, n: 2, verdict: { status: "pass" as const, frames: [{ ...frame, width: 1000 }] } };
    run.attempts = [critic, last, { ...critic, n: 3, historical: true }, { ...critic, n: 4, verdict: { status: "fail" } }];
    expect(finalVisualPass(pipeline, attempt)?.frames).toEqual(last.verdict.frames);
    expect(visualPassPolicy(pipeline, critic, { status: "pass" })).toContain("Fix");
    pipeline.delivery!.target.remote = "";
    expect(visualPassPolicy(pipeline, critic, { status: "pass" })).toBe(NO_FRAME_REMOTE);
    expect(await f.publish()).toEqual({ ok: true });
    expect(f.calls()).toEqual([0, 0]);
  } finally { f.close(); }
});

test.each(["MERGED", "CLOSED"])("publish and replace an isolated tree, recover lost responses and clean up on %s", async state => {
  const f = await forge(state === "MERGED");
  try {
    const { pipeline, attempt, row } = f;
    const before = await f.git(f.origin, "rev-parse", "main");
    f.lose();
    expect(await f.publish()).toEqual({ ok: true });
    const first = pipeline.pullRequestFrames!;
    expect(await f.refs()).toBe(first.commit);
    expect(f.body()).toContain(`https://raw.githubusercontent.com/example/widgets/${first.commit}/frame-1.png`);
    expect(f.body()).not.toContain(frame.path);
    expect(await f.git(f.origin, "ls-tree", "--name-only", first.commit)).toBe("frame-1.png");
    expect(await f.git(f.origin, "log", "-1", "--format=%P", first.commit)).toBe("");
    expect(await f.git(f.origin, "log", "-1", "--format=%ae %ce %B", first.commit)).toContain("Co-Authored-By: Delegatus");
    expect(isStoredPipeline(JSON.parse(JSON.stringify(pipeline)))).toBe(true);
    expect(await f.publish()).toEqual({ ok: true });
    expect(f.calls()).toEqual([1, 1]);
    row.headRefOid = pipeline.lastPassedCommit = pipeline.publishedCommit = "3".repeat(40);
    const operation = pipeline.delivery!.operation!;
    operation.sha = row.headRefOid;
    if (operation.result?.ok) operation.result.sha = row.headRefOid;
    expect(await f.publish()).toEqual({ ok: true });
    expect(f.body()).toContain("Earlier head");
    expect(f.calls()).toEqual([1, 2]);
    attempt.reviewedHead = row.headRefOid;
    attempt.verdict!.frames = [{ ...frame, width: 1440 }, { ...frame, width: 1000 }];
    expect(await f.publish()).toEqual({ ok: true });
    expect(f.body()).not.toContain(first.commit);
    expect(f.body()).not.toContain("Earlier head");
    expect(f.body().match(/## Screenshots/g)).toHaveLength(1);
    expect(f.calls()).toEqual([2, 3]);
    expect(await f.git(f.origin, "rev-parse", "main")).toBe(before);
    expect(await f.git(f.origin, "ls-tree", "--name-only", "main")).not.toContain(".png");
    const saved = structuredClone(pipeline);
    saved.state = "completed";
    const run = async () => JSON.stringify(row);
    const sweep = (offset: number) => sweepPullRequestFrames([saved], {
      exec: f.exec, run, loadPipelines: () => [saved], mutate: async (_, change) => change(saved),
    }, Date.parse(saved.createdAt) + offset);
    row.headRefOid = "4".repeat(40);
    await sweep(1);
    expect(f.body()).toContain("Earlier head");
    row.state = state;
    await sweep(61_000);
    expect(await f.refs()).toBe("");
    expect(saved.pullRequestFrames).toBeUndefined();
  } finally { f.close(); }
});

test("a deferred result refresh preserves the published section without reading the frame ref", async () => {
  const f = await forge();
  try {
    expect(await f.publish()).toEqual({ ok: true });
    const body = f.body();
    const { pipeline, attempt, row } = f;
    pipeline.state = "completed";
    pipeline.delivery!.pendingPullRequestRefresh = { epoch: pipeline.delivery!.epoch,
      sha: row.headRefOid, number: row.number, summary: "Fix stage passed." };
    const calls: string[] = [];
    const result = await ensureStagePullRequest(pipeline, attempt, async (command, args, ...rest) => {
      calls.push(command + " " + args[0]);
      return f.exec(command, args, ...rest);
    }, row.headRefOid, undefined, { allowTerminalRefresh: true, authorize: () => true });
    expect(result).toEqual({ ok: true });
    expect(calls).toEqual(["gh pr", "gh api", "gh pr"]);
    expect(f.body()).toContain("Fix stage passed.");
    expect(f.body().endsWith(body)).toBe(true);
    expect(pipeline.delivery!.pendingPullRequestRefresh).toBeUndefined();
  } finally { f.close(); }
});

test("a head change at the screenshot fence refuses the upload without starting another retry loop", async () => {
  const f = await forge();
  try {
    let reads = 0;
    const result = await ensureStagePullRequest(f.pipeline, f.attempt, async (command, args, ...rest) => {
      if (command === "gh" && ++reads === 2) f.row.headRefOid = "4".repeat(40);
      return f.exec(command, args, ...rest);
    }, f.pipeline.lastPassedCommit, f.timing);
    expect(result).toEqual({ ok: false, error: "The PR changed during screenshot inspection" });
    expect(f.waits).toEqual([]);
    expect(reads).toBe(2);
    expect(f.calls()).toEqual([0, 0]);
  } finally { f.close(); }
});

test("a changed file, a symlink or an unverified pass cannot send bytes", async () => {
  const f = await forge();
  try {
    const target = path.join(f.dir, frame.path);
    fs.writeFileSync(target, Buffer.concat([png, png]));
    expect((await f.publish()).ok).toBe(false);
    fs.unlinkSync(target);
    fs.writeFileSync(path.join(f.dir, "other.png"), png);
    fs.symlinkSync("../other.png", target);
    expect((await f.publish()).ok).toBe(false);
    f.attempt.verdict!.frames = [{ ...frame, syntheticOnly: false }];
    expect((await f.publish()).ok).toBe(false);
    expect(f.calls()).toEqual([0, 0]);
  } finally { f.close(); }
});

test("a concurrent PR edit during upload survives and the retry reuses its receipt", async () => {
  const f = await forge();
  try {
    f.race();
    expect((await f.publish()).ok).toBe(false);
    expect(f.calls()).toEqual([1, 0]);
    expect(await f.publish()).toEqual({ ok: true });
    expect(f.calls()).toEqual([1, 1]);
    expect(f.body()).toContain("Concurrent edit.");
  } finally { f.close(); }
});

test("tracker fetches raw images and reports missing tree provenance without failing its report-only policy", async () => {
  const body = screenshotBody("Notes", [frame], receipt, receipt.head);
  const fetched: string[] = [];
  const findings = await auditGithubPublication({ repo: receipt.repository, number: receipt.number,
    token: ["fixture", "only"].join("-"), requireKnownValues: false, fetcher: async input => {
      const url = new URL(input);
      if (url.hostname === "raw.githubusercontent.com") {
        fetched.push(url.href);
        return new Response(Uint8Array.from(png), { headers: { "content-type": "image/png" } });
      }
      return Response.json(url.pathname.endsWith("/issues/17") ? { body } : []);
    } });
  expect(fetched).toEqual([`https://raw.githubusercontent.com/example/widgets/${receipt.commit}/frame-1.png`]);
  expect([...findings]).toEqual([["provenance_missing", 1]]);
  expect(shouldFailGithubAudit(findings, true)).toBe(false);
  expect(shouldFailGithubAudit(findings, false)).toBe(true);
  const file = statePath("fixture-description.md");
  fs.writeFileSync(file, body);
  try { expect([...inspectPaths([file])]).toEqual([]); } finally { fs.unlinkSync(file); }
});

test("settlement publishes an attested rendered stage and preserves the receipt across a store read", async () => {
  const f = await fixture();
  const directory = statePath("evidence", f.id);
  try {
    f.link();
    f.setBody("Producer notes.  \r\n");
    fs.mkdirSync(path.join(directory, "review"), { recursive: true });
    fs.writeFileSync(path.join(directory, frame.path), png);
    await f.commit();
    const reviewed = await f.git(f.worktree, "rev-parse", "HEAD");
    f.h.setConversationActive(false);
    const report = await engineModule.reportStageCompletion({ verdict: "pass", frames: [frame], summary: "Checked the result." },
      { kind: "agent", role: "builder", conversationId: "conversation_stage_1" }, f.h.ports);
    expect(report.report?.verdict.frames).toEqual([frame]);
    await tickPipelines([finishReported(f.h, "/codex/stage-1.jsonl", "pass", "Checked.")], f.h.ports);
    const lane = loadPipelines().find(p => p.id === f.id)!;
    expect(lane.cursor?.stageId, lane.stateDetail ?? undefined).toBe("review");
    expect(lane.pullRequestFrames?.head).toBe(reviewed);
    expect(f.body().startsWith("Producer notes.  \r\n")).toBe(true);
    expect(f.body()).toContain(lane.pullRequestFrames!.commit);
    expect(await f.git(f.origin, "rev-parse", `refs/heads/${lane.branch}`)).toBe(reviewed);
    expect(await f.git(f.origin, "ls-tree", "--name-only", reviewed)).not.toContain(".png");
    expect(f.calls.filter(isBodyPatch)).toHaveLength(1);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); f.close(); }
});

test("cleanup refuses a replaced ref and retries from the exact receipt", async () => {
  const f = await forge();
  try {
    expect(await f.publish()).toEqual({ ok: true });
    const ref = await f.git(f.origin, "for-each-ref", "--format=%(refname)", "refs/heads/pr-frames");
    const saved = structuredClone(f.pipeline);
    const commit = saved.pullRequestFrames!.commit;
    await f.git(f.origin, "update-ref", ref, f.base, commit);
    const sweep = (offset: number) => sweepPullRequestFrames([saved], {
      exec: f.exec, run: async () => JSON.stringify({ number: 17, state: "CLOSED" }),
      loadPipelines: () => [saved], mutate: async (_, change) => change(saved),
    }, Date.parse(saved.createdAt) + offset);
    await sweep(1);
    expect(await f.refs()).toBe(f.base);
    expect(saved.pullRequestFrames?.commit).toBe(commit);
    await f.git(f.origin, "update-ref", ref, commit, f.base);
    await sweep(61_000);
    expect(await f.refs()).toBe("");
  } finally { f.close(); }
});

test("the PR privacy gate sees the final links before any upload, and an inspection failure cannot adopt an older body", async () => {
  const f = await forge();
  try {
    const scripts = path.join(f.worktree, "scripts");
    fs.mkdirSync(scripts, { recursive: true });
    fs.writeFileSync(path.join(scripts, "privacy-publication-gate.ts"), "");
    fs.writeFileSync(path.join(scripts, "privacy-known-value-fingerprints.json"), "{}");
    const bodies: string[] = [];
    const exec: ExecPort = async (command, args, ...rest) => {
      if (command !== "bun") return f.exec(command, args, ...rest);
      if (args.at(-1)!.endsWith("body.md")) bodies.push(fs.readFileSync(args.at(-1)!, "utf8"));
      return { code: 1, stdout: "inspection_error: 1", stderr: "" };
    };
    expect(await ensureStagePullRequest(f.pipeline, f.attempt, exec)).toMatchObject({ ok: false, inspection: true });
    expect(bodies[0]).toContain("https://raw.githubusercontent.com/example/widgets/");
    expect(f.calls()).toEqual([0, 0]);
  } finally { f.close(); }
});

test("a change to the staged copy or a lost publication owner cannot publish a ref", async () => {
  const f = await forge();
  try {
    for (const change of ["file", "owner"]) {
      let reached = false;
      const exec: ExecPort = async (command, args, cwd, ...rest) => {
        if (command === "git" && args[0] === "hash-object") {
          reached = true;
          if (change === "file") fs.writeFileSync(path.join(cwd, args.at(-1)!), "changed");
          else f.pipeline.delivery!.active = false;
        }
        return f.exec(command, args, cwd, ...rest);
      };
      expect((await ensureStagePullRequest(f.pipeline, f.attempt, exec)).ok).toBe(false);
      expect(reached).toBe(true);
      expect(f.calls()).toEqual([0, 0]);
    }
  } finally { f.close(); }
});
