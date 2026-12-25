import { afterEach, expect, test } from "bun:test";
import { readCloudEnvironmentBindings } from "./codexCloudEnvironments";
import { cloudEnvironmentTestContext } from "./codexCloudEnvironments.fixture";

const { fixture, restart, cleanup } = cloudEnvironmentTestContext();
afterEach(cleanup);
const begins = (f: ReturnType<typeof fixture>) => f.backend.calls.filter(call => call.path.endsWith("approve/begin"));
const row = (f: ReturnType<typeof fixture>) => readCloudEnvironmentBindings(f.input.project).bindings[0]!;

// The provider reports a created configuration ready before any setup ran.
// That flag is the only thing the old check read, and it produced a ready
// environment whose pinned Bun was missing.
test("a created configuration that is ready without an approval is approved before readiness", async () => {
  const f = fixture({ create: true, readyOnCreate: true });
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId: "asenvcfg_account-a" });
  expect(begins(f)).toHaveLength(1);
  const order = f.backend.calls.map(call => call.path);
  expect(order.findIndex(path => path.endsWith("approve/begin"))).toBeGreaterThan(order.indexOf("/v1/environment-configs"));
  expect(row(f)).toMatchObject({ state: "ready", code: null });
});

test("readiness stays withheld while that approval has not succeeded, then names the unproven setup", async () => {
  const f = fixture({ create: true, readyOnCreate: true, pending: true });
  expect(await f.prepare()).toMatchObject({ state: "pending" });
  expect(row(f)).toMatchObject({ state: "approving", validatedAt: null });
  // A restarted process resumes the same operation and still publishes nothing.
  f.advance(2001);
  expect(await restart(f)).toMatchObject({ state: "pending" });
  expect(begins(f)).toHaveLength(1);
  f.advance(10 * 60_000 + 1);
  expect(await restart(f)).toMatchObject({ state: "unavailable", reason: expect.stringContaining("setup_unverified") });
  expect(row(f)).toMatchObject({ state: "unavailable", code: "setup_unverified", validatedAt: null });
});

test("a failed approval of an already-ready configuration never publishes readiness", async () => {
  const f = fixture({ create: true, readyOnCreate: true, failedApprovals: 1 });
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("approval_failed") });
  expect(row(f)).toMatchObject({ state: "unavailable", code: "approval_failed", validatedAt: null });
  f.advance(2001);
  expect(await restart(f)).toMatchObject({ state: "ready" });
  expect(new Set(keys(f)).size).toBe(2);
});

test("failing approvals of an already-ready configuration keep three failures per window, then the 15-minute cooldown", async () => {
  const f = fixture({ create: true, readyOnCreate: true, failedApprovals: 99 });
  const start = f.input.now(), retries: number[] = [], waits: number[] = [], deadlines: number[] = [];
  for (let attempt = 0; attempt < 10; attempt++) {
    // Alternate with a real restart: the budget is the persisted one, not a counter in this process.
    expect(await (attempt % 2 ? restart(f) : f.prepare())).toMatchObject({ state: "unavailable", reason: expect.stringContaining("approval_failed") });
    expect(begins(f)).toHaveLength(attempt + 1);
    const saved = row(f);
    retries.push(saved.retries); waits.push(saved.retryAt - f.input.now()); deadlines.push(saved.deadlineAt - start);
    if (attempt < 9) f.advance(saved.retryAt - f.input.now());
  }
  expect(retries).toEqual([1, 2, 3, 1, 2, 3, 1, 2, 3, 1]);
  expect(waits).toEqual([2000, 4000, 900_000, 2000, 4000, 900_000, 2000, 4000, 900_000, 2000]);
  // One ten-minute deadline per window; a failure inside the window never moves it.
  expect(deadlines).toEqual([0, 0, 0, 1, 1, 1, 2, 2, 2, 3].map(window => window * 906_000 + 600_000));
  expect(f.input.now() - start).toBe(3 * 906_000);
  expect(new Set(begins(f).map(call => call.body.idempotency_key)).size).toBe(10);
});

test("a lost reply to approve/begin is retried with the same idempotency key", async () => {
  const f = fixture({ create: true, readyOnCreate: true });
  const fetch = f.backend.dependencies.fetch;
  let lost = false;
  f.backend.dependencies.fetch = async (url, init) => {
    const response = await fetch(url, init);
    // The provider accepted the approval; only its reply never arrives.
    if (!lost && new URL(url).pathname.endsWith("approve/begin")) { lost = true; throw new Error("fixture reply lost"); }
    return response;
  };
  expect(await f.prepare()).toMatchObject({ state: "unavailable" });
  const { deadlineAt } = row(f);
  expect(row(f)).toMatchObject({ retries: 1, validatedAt: null });
  f.advance(2001);
  expect(await restart(f)).toMatchObject({ state: "ready" });
  expect(begins(f)).toHaveLength(2);
  expect(new Set(begins(f).map(call => call.body.idempotency_key)).size).toBe(1);
  expect(row(f).deadlineAt).toBe(deadlineAt);
});

test("a ready configuration whose script reads null before approval is refused, not approved over, until the script can be read", async () => {
  const f = fixture({ create: true, readyOnCreate: true });
  const fetch = f.backend.dependencies.fetch;
  let hidden = true;
  f.backend.dependencies.fetch = async (url, init) => {
    const response = await fetch(url, init);
    if (!hidden || init.method !== "GET" || new URL(url).pathname !== "/v1/environment-configs/asenvcfg_account-a") return response;
    return Response.json({ ...await response.json() as Record<string, unknown>, install_script: null });
  };
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("setup_script_unavailable") });
  expect(row(f)).toMatchObject({ code: "setup_script_unavailable", validatedAt: null, retries: 1 });
  expect(f.backend.calls.some(call => call.method === "PATCH" || call.path.endsWith("/drafts") || call.path.endsWith("approve/begin"))).toBe(false);
  hidden = false; f.advance(2001);
  expect(await restart(f)).toMatchObject({ state: "ready" });
  expect(begins(f)).toHaveLength(1);
});

test("a recorded approval persists: later checks and restarts reuse it without another approval", async () => {
  const f = fixture({ create: true, readyOnCreate: true });
  expect(await f.prepare()).toMatchObject({ state: "ready" });
  f.advance(2 * 24 * 60 * 60_000);
  expect(await restart(f)).toMatchObject({ state: "ready" });
  expect(await f.prepare()).toMatchObject({ state: "ready" });
  expect(begins(f)).toHaveLength(1);
});

test("a configuration Delegatus did not create keeps the provider's ready flag and needs no new approval", async () => {
  const f = fixture();
  expect(await f.prepare()).toMatchObject({ state: "ready" });
  expect(begins(f)).toHaveLength(0);
  expect(f.backend.calls.some(call => call.method === "POST")).toBe(false);
});

// What identifies an approval: the script, the draft and the draft's revision.
const beginPath = (draft = "draft-fixture") => `/v1/environment-configs/asenvcfg_account-a/drafts/${draft}/approve/begin`;
const keys = (f: ReturnType<typeof fixture>) => begins(f).map(call => call.body.idempotency_key);
const created = (f: ReturnType<typeof fixture>) => f.backend.configs.get("asenvcfg_account-a")!;
const drafts = (f: ReturnType<typeof fixture>) => f.backend.calls.filter(call => call.method === "POST" && call.path.endsWith("/drafts"));

for (const readyOnCreate of [true, false]) for (const named of [true, false]) {
  test(`a draft lost after a failed approval is replaced on the next attempt (ready on create: ${readyOnCreate}, still named: ${named})`, async () => {
    const f = fixture({ create: true, readyOnCreate, failedApprovals: 1 });
    expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("approval_failed") });
    const { deadlineAt } = row(f);
    f.backend.missingDrafts.add("draft-fixture");
    if (!named) delete created(f).draft;
    f.advance(2001);
    expect(await restart(f)).toMatchObject({ state: "ready" });
    expect(begins(f).map(call => call.path)).toEqual([beginPath(), beginPath("draft-fixture-2")]);
    expect(new Set(keys(f)).size).toBe(2);
    expect(row(f)).toMatchObject({ deadlineAt, retries: 1 });
  });
}

test("losing the draft after every failed approval still keeps the failure budget and the cooldown", async () => {
  const f = fixture({ create: true, readyOnCreate: true, failedApprovals: 99 });
  const start = f.input.now(), waits: number[] = [], deadlines: number[] = [];
  for (let attempt = 1; attempt <= 7; attempt++) {
    expect(await (attempt % 2 ? f.prepare() : restart(f))).toMatchObject({ state: "unavailable", reason: expect.stringContaining("approval_failed") });
    expect(drafts(f)).toHaveLength(attempt);
    f.backend.missingDrafts.add(String((created(f).draft as Record<string, unknown>).id));
    waits.push(row(f).retryAt - f.input.now()); deadlines.push(row(f).deadlineAt - start);
    f.advance(waits.at(-1)!);
  }
  expect(waits).toEqual([2000, 4000, 900_000, 2000, 4000, 900_000, 2000]);
  expect(deadlines).toEqual([0, 0, 0, 1, 1, 1, 2].map(window => window * 906_000 + 600_000));
  expect(new Set(keys(f)).size).toBe(7);
});

test("a draft lost while its approval ran spends one failure and is then replaced", async () => {
  const options = { create: true, readyOnCreate: false, pending: true };
  const f = fixture(options);
  expect(await f.prepare()).toMatchObject({ state: "pending" });
  const { deadlineAt } = row(f);
  f.backend.missingDrafts.add("draft-fixture"); options.pending = false; f.advance(2001);
  expect(await restart(f)).toMatchObject({ state: "unavailable", reason: expect.stringContaining("environment_missing") });
  expect(row(f)).toMatchObject({ retries: 1, validatedAt: null, deadlineAt });
  f.advance(2001);
  expect(await restart(f)).toMatchObject({ state: "ready" });
  expect(begins(f).map(call => call.path)).toEqual([beginPath(), beginPath("draft-fixture-2")]);
  expect(new Set(keys(f)).size).toBe(2);
});

for (const readyOnCreate of [true, false]) {
  test(`a lost approval reply never lends its key to another script once readiness is withdrawn (ready on create: ${readyOnCreate})`, async () => {
    const setupFiles: Record<string, string> = { ".bun-version": "1.4.0", "bun.lock": "" };
    const f = fixture({ create: true, readyOnCreate, setupFiles });
    // The process dies after the provider accepted the approval.
    await restart(f, beginPath());
    created(f).latest_ready_version_id = null;
    await restart(f, beginPath());
    expect(new Set(keys(f)).size).toBe(1);
    setupFiles[".bun-version"] = "1.4.1";
    await restart(f, beginPath());
    await restart(f, beginPath());
    // Back to the first script: its draft revision is new, so its approval is too.
    setupFiles[".bun-version"] = "1.4.0";
    await restart(f, beginPath());
    const { deadlineAt } = row(f);
    expect(await restart(f)).toMatchObject({ state: "ready" });
    const [a, a2, b, b2, c, c2] = keys(f);
    expect([a2, b2, c2]).toEqual([a, b, c]);
    expect(new Set([a, b, c]).size).toBe(3);
    expect(begins(f).map(call => call.body.expected_revision)).toEqual([1, 1, 2, 2, 3, 3]);
    expect(row(f).deadlineAt).toBe(deadlineAt);
    expect(String(created(f).install_script)).toContain("1.4.0");
  });
}

test("a lost approval reply keeps its key when the version turns ready before the retry", async () => {
  const f = fixture({ create: true });
  await restart(f, beginPath());
  created(f).latest_ready_version_id = created(f).version_id;
  expect(await restart(f)).toMatchObject({ state: "ready" });
  expect(begins(f)).toHaveLength(2);
  expect(new Set(keys(f)).size).toBe(1);
});

test("a running approval publishes nothing when the version turns ready before it succeeds", async () => {
  const options = { create: true, pending: true };
  const f = fixture(options);
  expect(await f.prepare()).toMatchObject({ state: "pending" });
  created(f).latest_ready_version_id = created(f).version_id; f.advance(2001);
  expect(await restart(f)).toMatchObject({ state: "pending" });
  expect(row(f).validatedAt).toBeNull();
  options.pending = false; f.advance(2001);
  expect(await restart(f)).toMatchObject({ state: "ready" });
  expect(begins(f)).toHaveLength(1);
});

test("an approval of another script proves nothing about the script it was changed back to", async () => {
  const setupFiles: Record<string, string> = { ".bun-version": "1.4.0", "bun.lock": "" };
  const options = { create: true, readyOnCreate: true, pending: true, setupFiles };
  const f = fixture(options);
  await restart(f, beginPath());
  created(f).latest_ready_version_id = null; setupFiles[".bun-version"] = "1.4.1";
  expect(await restart(f)).toMatchObject({ state: "pending" });
  // The version that carries the first script reads ready again, and the
  // provider refuses to complete the second script's succeeded approval.
  created(f).latest_ready_version_id = created(f).version_id; setupFiles[".bun-version"] = "1.4.0"; options.pending = false;
  const fetch = f.backend.dependencies.fetch;
  let refuse = true;
  f.backend.dependencies.fetch = (url, init) => {
    if (!refuse || !new URL(url).pathname.endsWith("approve/complete")) return fetch(url, init);
    refuse = false;
    return Promise.resolve(Response.json({}, { status: 409 }));
  };
  f.advance(2001);
  expect(await f.prepare()).toMatchObject({ state: "unavailable" });
  expect(row(f).validatedAt).toBeNull();
  f.advance(2001);
  expect(await restart(f)).toMatchObject({ state: "ready" });
  expect(new Set(keys(f)).size).toBe(3);
});
