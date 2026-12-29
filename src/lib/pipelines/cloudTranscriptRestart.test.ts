import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { attempt, fixture, lane as created, submitted } from "./engine.cloud.fixture";
import { installation, NONCE, TOKEN } from "./cloudTranscriptRestart.testSupport";
import type { CloudRuntime } from "./cloudStage";
import type { CloudTranscriptStep } from "./cloudTranscriptContract";

/* Every claim here is made of a real process that was killed: what a Viewer read
 * is on disk, and the next Viewer shows it, with the provider or without. */

const f = await fixture();
f.client.submit = async () => ({ taskId: "current-review-1", taskUrl: "https://example.com/cloud/current-review-1", thread: { threadId: "current-review-1", turnId: "turn-1" } });
f.client.poll = async () => ({ state: "pending", model: "gpt-6.1-sol" });
await submitted(f.h);
expect(attempt().cloud?.phase).toBe("polling");
const base = structuredClone(created());

let i: ReturnType<typeof installation>;
beforeEach(async () => { i = installation(); await i.viewer.start(); });
afterEach(async () => { await i.close(); });

const HOW = ["running", "finished", "failed", "closed"] as const;
const said = (steps: CloudTranscriptStep[]) => steps.map(step => /step (\d+)(?!\d)/.exec(step.lines.join("\n"))?.[1] ?? step.id);
const numbers = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => String(from + index));
/** Adds steps `from`…`to` to the session both providers would list. */
function session(runtime: CloudRuntime, from: number, to: number) {
  if (runtime === "codex-cloud" && !i.provider.turns.length) i.provider.turns.push({ id: "turn-1", status: "completed", items: [] });
  for (const n of numbers(from, to)) if (runtime === "claude-cloud") i.provider.says(`step ${n}`); else i.provider.turns[0]!.items.push({ type: "agentMessage", id: `item-${n}`, text: `step ${n}` });
}
const files = () => fs.readdirSync(i.folder).filter(name => name.endsWith(".jsonl")).map(name => path.join(i.folder, name));

for (const runtime of ["claude-cloud", "codex-cloud"] as const) {
  test(`${runtime}: a running, finished, failed and closed attempt read the same after the Viewer was killed and the provider is out of reach`, async () => {
    session(runtime, 1, 230);
    const lanes = HOW.map(how => i.lane(base, how, runtime, how));
    await i.lanes(lanes);
    const before = Object.fromEntries(await Promise.all(HOW.map(async how => [how, await i.read(how)] as const)));
    for (const how of HOW) expect([how, before[how]!.status, said(before[how]!.steps)]).toEqual([how, 200, numbers(1, 230)]);
    await i.provider.stop();
    await i.viewer.restart();
    for (const how of HOW) {
      const after = await i.read(how);
      expect({ how, status: after.status, gaps: after.gaps }).toEqual({ how, status: 200, gaps: 0 });
      expect(after.steps).toEqual(before[how]!.steps);
      expect(after.opened.body.stored!.at).toBeLessThanOrEqual(Date.now());
    }
  }, 60_000);

  test(`${runtime}: a finished stage nobody watched reads whole after a restart without the provider, within its bound of extra reads`, async () => {
    session(runtime, 1, runtime === "claude-cloud" ? 1_200 : 300);
    const lane = i.lane(base, "finished", runtime, "finished");
    await i.lanes([lane]);
    const record = await (await i.viewer.fetch("/lane?id=finished")).text();
    await i.collect();
    expect(i.provider.counts).toEqual(runtime === "claude-cloud" ? { events: 3, connections: 0, items: 0 } : { events: 0, connections: 1, items: 3 });
    // The next cycles find it collected.
    i.provider.reset();
    await i.collect();
    await i.provider.stop();
    await i.viewer.restart();
    await i.collect();
    const read = await i.read("finished");
    expect(said(read.steps)).toEqual(numbers(1, runtime === "claude-cloud" ? 1_200 : 300));
    expect(read.opened.body).toMatchObject({ live: false, stored: { whole: true } });
    expect([read.gaps, i.provider.counts.events + i.provider.counts.connections]).toEqual([0, 0]);
    expect(await (await i.viewer.fetch("/lane?id=finished")).text()).toBe(record);
  }, 60_000);
}

test("a position a window holds goes on after the Viewer was killed", async () => {
  session("claude-cloud", 1, 260);
  await i.lanes([i.lane(base, "running", "claude-cloud", "running")]);
  const opened = await i.page("running", { first: "1" });
  await i.viewer.restart();
  const next = await i.page("running", { before: opened.body.before! });
  expect([next.status, said(next.body.steps)]).toEqual([200, numbers(61, 160)]);
}, 60_000);

test("steps that came while the Viewer was down join the stored ones without doubles, and a stretch never read is marked", async () => {
  session("claude-cloud", 1, 100);
  await i.lanes([i.lane(base, "running", "claude-cloud", "running")]);
  await i.read("running");
  await i.viewer.kill();
  session("claude-cloud", 101, 110);
  await i.viewer.start();
  expect(said((await i.page("running", { limit: "20" })).body.steps)).toEqual(numbers(91, 110));
  expect(said((await i.read("running")).steps)).toEqual(numbers(1, 110));
  // Far more than one page went by unread, and then the provider is lost.
  session("claude-cloud", 111, 900);
  await i.page("running", { limit: "20" });
  await i.provider.stop();
  await i.viewer.restart();
  const apart = await i.read("running");
  expect([said(apart.steps), apart.gaps]).toEqual([[...numbers(1, 110), ...numbers(881, 900)], 1]);
  // It answers again: the stretch is read, and the marker is gone.
  await i.provider.resume();
  const healed = await i.read("running");
  expect([said(healed.steps), healed.gaps]).toEqual([numbers(1, 900), 0]);
}, 60_000);

test("a walk killed half way is walked again and ends whole", async () => {
  session("claude-cloud", 1, 1_200);
  await i.lanes([i.lane(base, "finished", "claude-cloud", "finished")]);
  await i.collect("?spacing=60000&detached");
  for (let waited = 0; waited < 5_000 && !(fs.existsSync(i.folder) && files().length); waited += 20) await Bun.sleep(20);
  expect(files()).toHaveLength(1);
  await i.viewer.restart();
  expect((await i.page("finished", { first: "1" })).body.stored?.whole).toBeUndefined();
  await i.viewer.restart();
  await i.collect();
  await i.provider.stop();
  const read = await i.read("finished");
  expect([said(read.steps), read.gaps, read.opened.body.stored?.whole]).toEqual([numbers(1, 1_200), 0, true]);
}, 60_000);

test("a slow-down in the collector leaves the lane's record as it was and rests the account for a window too", async () => {
  session("claude-cloud", 1, 5);
  await i.lanes([i.lane(base, "finished", "claude-cloud", "finished"), i.lane(base, "running", "claude-cloud", "running")]);
  const before = await (await i.viewer.fetch("/lane?id=finished")).text();
  i.provider.answers(() => new Response("{}", { status: 429, headers: { "retry-after": "600" } }));
  await i.collect();
  expect(i.provider.counts.events).toBe(1);
  expect(await (await i.viewer.fetch("/lane?id=finished")).text()).toBe(before);
  expect((await i.page("running", { first: "1" })).body).toMatchObject({ code: "rate_limited" });
  expect(i.provider.counts.events).toBe(1);
}, 60_000);

/* ── Attempts the earlier version submitted ── */

const part = (sender: string | undefined, token = TOKEN) => ({ payload: { type: "user", message: { content: `Input part 1/1, nonce ${NONCE}, token ${token}, sha256 ${"0".repeat(64)}\n\nstep 0` } }, ...(sender ? { sent_by_account_id: sender } : {}) });
const person = (digit: string) => [digit.repeat(8), digit.repeat(4), `4${digit.repeat(3)}`, `8${digit.repeat(3)}`, digit.repeat(12)].join("-");
const A = person("1"), B = person("2");

test("an attempt without a recorded sign-in opens on an individual plan, and stays readable without the provider after a restart", async () => {
  i.signIn(A, "max");
  i.provider.says("", part(undefined)); session("claude-cloud", 1, 3);
  await i.lanes([i.lane(base, "running", "claude-cloud", "running", { login: null })]);
  expect(said((await i.read("running")).steps)).toEqual(["0", "1", "2", "3"]);
  expect(i.provider.counts.events).toBe(1);
  await i.provider.stop();
  await i.viewer.restart();
  expect(said((await i.read("running")).steps)).toEqual(["0", "1", "2", "3"]);
  // Somebody else signs in, and then a sign-in that names nobody: neither sees a step of it.
  i.signIn(B, "max");
  expect((await i.page("running", { first: "1" })).body).toMatchObject({ code: "login_changed" });
  await i.viewer.restart();
  expect((await i.page("running", { first: "1" })).body).toMatchObject({ code: "login_changed" });
  i.signIn(null);
  expect(said((await i.read("running")).steps)).toEqual(["0", "1", "2", "3"]);
}, 60_000);

test("on a shared plan the provider's own word for the sender opens it, and nothing else does", async () => {
  i.signIn(A, "team");
  i.provider.says("", part(A)); session("claude-cloud", 1, 3);
  await i.lanes([i.lane(base, "running", "claude-cloud", "running", { login: null })]);
  expect(said((await i.read("running")).steps)).toEqual(["0", "1", "2", "3"]);
  // One proof and one page; what was proved once needs no second proof.
  expect(i.provider.counts.events).toBe(2);
  await i.page("running", { limit: "20" });
  expect(i.provider.counts.events).toBe(3);
  for (const [sender, code] of [[undefined, "submitter_unknown"], ["account-7", "submitter_unknown"], [B, "login_changed"]] as const) {
    i.provider.events[0] = { ...i.provider.events[0], sent_by_account_id: sender };
    await i.lanes([i.lane(base, "other", "claude-cloud", "running", { login: null })]);
    fs.rmSync(i.folder, { recursive: true, force: true });
    expect((await i.page("other", { first: "1" })).body).toMatchObject({ code });
  }
}, 60_000);

test("kept steps follow the project's own account rule after a restart, and outlive the account's removal", async () => {
  session("claude-cloud", 1, 3);
  const lane = i.lane(base, "running", "claude-cloud", "running");
  await i.lanes([lane]);
  await i.read("running");
  await i.provider.stop();
  const pool = (accountId: string) => ({ pool: { schemaVersion: 1, bindings: [{ project: lane.project, engine: "claude", accountId, createdAt: "2026-11-01T00:00:00.000Z" }] } });
  // The project may use another account only: refused as a live read is.
  await i.accounts(pool("other"));
  await i.viewer.restart();
  expect((await i.page("running", { first: "1" })).body).toMatchObject({ code: "account_unavailable" });
  // Its own account again: shown. The account gone from Delegatus altogether: still shown.
  await i.accounts(pool("default"));
  expect(said((await i.read("running")).steps)).toEqual(["1", "2", "3"]);
  // A rule that cannot be read shows nothing.
  await i.accounts({ pool: { schemaVersion: 1, bindings: [{ project: lane.project }] } });
  expect((await i.page("running", { first: "1" })).status).toBe(503);
  await i.accounts({ pool: { schemaVersion: 1, bindings: [] }, removed: { version: 1, active: "other", accounts: [], retired: [], removals: [], legacyHidden: true } });
  await i.viewer.restart();
  expect(said((await i.read("running")).steps)).toEqual(["1", "2", "3"]);
}, 60_000);

test.each(["claude-cloud", "codex-cloud"] as const)("%s: a hidden main account shows its kept steps to the same person and to nobody else", async runtime => {
  session(runtime, 1, 3);
  await i.lanes([i.lane(base, "finished", runtime, "finished")]);
  await i.read("finished");
  await i.accounts({ [runtime === "claude-cloud" ? "removed" : "removedCodex"]: { version: 1, active: "other", accounts: [], retired: [], removals: [], legacyHidden: true } });
  await i.viewer.restart();
  // A live read of a hidden account is refused, so what is shown is what was kept.
  expect((await i.page("finished")).body).toMatchObject({ code: "account_unavailable" });
  expect(said((await i.read("finished")).steps)).toEqual(["1", "2", "3"]);
  i.signIn("user-b");
  for (const restarted of [false, true]) {
    if (restarted) await i.viewer.restart();
    const refused = await i.page("finished", { first: "1" });
    expect([refused.status, refused.body.code, refused.body.steps]).toEqual([409, "login_changed", undefined]);
  }
  i.signIn(null);
  expect(said((await i.read("finished")).steps)).toEqual(["1", "2", "3"]);
  // The home itself is gone: there is nobody to ask about.
  i.signIn("user-b");
  fs.rmSync(path.join(i.root, "home"), { recursive: true });
  expect(said((await i.read("finished")).steps)).toEqual(["1", "2", "3"]);
}, 60_000);

test.each(["claude-cloud", "codex-cloud"] as const)("%s: hiding the main account does not lift the project's restriction to another one", async runtime => {
  session(runtime, 1, 230);
  const lane = i.lane(base, "finished", runtime, "finished"), claude = runtime === "claude-cloud";
  await i.lanes([lane]);
  const opened = await i.page("finished", { first: "1" }), before = opened.body.before!;
  expect((await i.page("finished", { before })).status).toBe(200);
  const hidden = { [claude ? "removed" : "removedCodex"]: { version: 1, active: "other", accounts: [], retired: [], removals: [], legacyHidden: true } };
  const pool = (bindings: Record<string, unknown>[]) => ({ pool: { schemaVersion: 1, bindings } });
  await i.accounts({ ...hidden, ...pool([{ project: lane.project, engine: claude ? "claude" : "codex", accountId: "other", createdAt: "2026-11-01T00:00:00.000Z" }]) });
  await i.viewer.restart();
  const refused = async () => { for (const query of [{ first: "1" }, { before }] as Record<string, string>[]) {
    const { status, body } = await i.page("finished", query);
    expect([status, body.code, body.steps]).toEqual([503, "account_unavailable", undefined]);
  } };
  await refused();
  // Nobody signed in, and no home at all, change nothing of the project's rule.
  i.signIn(null);
  await refused();
  fs.rmSync(path.join(i.root, "home"), { recursive: true });
  await refused();
  // A project that names no account shows them again, signed out as it is.
  await i.accounts(pool([]));
  await i.provider.stop();
  expect(said((await i.read("finished")).steps)).toEqual(numbers(1, 230).slice(30));
}, 60_000);

test("a finished Codex stage opened before it is collected shows the steps listed only at its end, and still opens offline", async () => {
  session("codex-cloud", 1, 400);
  const turn = i.provider.turns[0]!, all = turn.items;
  turn.items = all.filter((_, index) => index % 2 === 1);
  await i.lanes([i.lane(base, "lane", "codex-cloud", "running")]);
  expect(said((await i.read("lane")).steps)).toHaveLength(200);
  turn.items = all;
  await i.lanes([i.lane(base, "lane", "codex-cloud", "finished")]);
  await i.provider.stop();
  await i.viewer.restart();
  // Nobody answers: what was kept while it ran, and the reply does not call it whole.
  const offline = await i.read("lane");
  expect([said(offline.steps).length, offline.opened.body.live, offline.opened.body.stored?.whole]).toEqual([200, false, undefined]);
  await i.provider.resume();
  // The way back a window took from the kept steps leads through all of them too.
  const back = await i.page("lane", { before: offline.opened.body.before! });
  const first = Number(said(offline.opened.body.steps)[0]);
  expect([said(back.body.steps), back.body.stored]).toEqual([numbers(first - 100, first - 1), undefined]);
  const read = await i.read("lane");
  expect([said(read.steps), read.gaps]).toEqual([numbers(1, 400), 0]);
  // Collected, it is whole without the provider.
  await i.collect();
  await i.provider.stop();
  expect(said((await i.read("lane")).steps)).toEqual(numbers(1, 400));
}, 60_000);

test("after a restart an unchanged Codex sign-in shows the kept steps at once while native auth waits for a silent network", async () => {
  session("codex-cloud", 1, 5);
  await i.lanes([i.lane(base, "running", "codex-cloud", "running")]);
  await i.read("running");
  await i.provider.stop();
  const codexHome = path.join(i.root, "home/.codex");
  fs.writeFileSync(path.join(codexHome, "native-silent"), "");
  await i.viewer.restart();
  const asked = performance.now(), opened = await i.page("running", { first: "1" });
  expect([opened.status, said(opened.body.steps)]).toEqual([200, numbers(1, 5)]);
  expect(performance.now() - asked).toBeLessThan(5_000);
  // What was kept of the sign-in is a digest, readable by its owner only.
  const memory = path.join(i.state, "cloud-sign-ins.v1.json");
  expect(fs.statSync(memory).mode & 0o777).toBe(0o600);
  for (const word of ["user-a", "routing-fixture", codexHome]) expect(fs.readFileSync(memory, "utf8")).not.toContain(word);
  // Another file is another question, and native auth can answer it again.
  i.signIn("user-b");
  fs.rmSync(path.join(codexHome, "native-silent"));
  expect((await i.page("running", { first: "1" })).body).toMatchObject({ code: "login_changed" });
}, 60_000);
