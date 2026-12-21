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
  const keys = begins(f).map(call => call.body.idempotency_key);
  expect(new Set(keys).size).toBe(2);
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
