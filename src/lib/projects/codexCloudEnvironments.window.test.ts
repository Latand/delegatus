import { afterEach, expect, test } from "bun:test";
import { readCloudEnvironmentBindings } from "./codexCloudEnvironments";
import { cloudEnvironmentTestContext } from "./codexCloudEnvironments.fixture";

const { fixture, restart, cleanup } = cloudEnvironmentTestContext();
afterEach(cleanup);
const row = (f: ReturnType<typeof fixture>) => readCloudEnvironmentBindings(f.input.project).bindings[0]!;
const created = (f: ReturnType<typeof fixture>) => f.backend.configs.get("asenvcfg_account-a")!;
const beginPath = (draft = "draft-fixture") => `/v1/environment-configs/asenvcfg_account-a/drafts/${draft}/approve/begin`;
const begins = (f: ReturnType<typeof fixture>) => f.backend.calls.filter(call => call.path.endsWith("approve/begin"));

// The retry count and the deadline belong to the row, whatever happens to the
// draft, the operation or the provider's ready flag.
test("a draft replaced after the version turned ready keeps the window of its failed approval", async () => {
  const options = { create: true, pending: true };
  const f = fixture(options);
  await f.prepare();
  const { deadlineAt } = row(f);
  f.backend.missingDrafts.add("draft-fixture"); options.pending = false; f.advance(2001);
  expect(await restart(f)).toMatchObject({ state: "unavailable", reason: expect.stringContaining("environment_missing") });
  created(f).latest_ready_version_id = created(f).version_id; f.advance(2001);
  expect(await restart(f)).toMatchObject({ state: "ready" });
  expect(begins(f).map(call => call.path)).toEqual([beginPath(), beginPath("draft-fixture-2")]);
  expect(row(f)).toMatchObject({ retries: 1, deadlineAt });
});

test("an approval still running when the version turned ready ends as setup_unverified and keeps its operation", async () => {
  const options = { create: true, pending: true };
  const f = fixture(options);
  await f.prepare();
  const { deadlineAt } = row(f);
  created(f).latest_ready_version_id = created(f).version_id; f.advance(2001);
  expect(await restart(f)).toMatchObject({ state: "pending" });
  expect(row(f)).toMatchObject({ retries: 0, deadlineAt, validatedAt: null });
  f.advance(10 * 60_000);
  expect(await restart(f)).toMatchObject({ state: "unavailable", reason: expect.stringContaining("setup_unverified") });
  expect(row(f)).toMatchObject({ code: "setup_unverified", validatedAt: null });
  options.pending = false; f.advance(15 * 60_000);
  expect(await restart(f)).toMatchObject({ state: "ready" });
  expect(begins(f)).toHaveLength(1);
});

test("a published version that stops reading ready gets a full window, not its expired one", async () => {
  const options = { create: true, pending: false };
  const f = fixture(options);
  expect(await f.prepare()).toMatchObject({ state: "ready" });
  created(f).latest_ready_version_id = null; options.pending = true; f.advance(2 * 24 * 60 * 60_000);
  expect(await f.prepare()).toMatchObject({ state: "pending" });
  expect(row(f)).toMatchObject({ state: "approving", validatedAt: null, deadlineAt: f.input.now() + 10 * 60_000 });
  options.pending = false; created(f).latest_ready_version_id = created(f).version_id; f.advance(2001);
  expect(await restart(f)).toMatchObject({ state: "ready" });
});

test("another ready configuration neither takes over a running approval nor moves its window", async () => {
  const f = fixture({ create: true, pending: true });
  await f.prepare();
  const before = row(f);
  f.backend.configs.set("asenvcfg_account-a_replacement", { ...created(f), id: "asenvcfg_account-a_replacement", draft: undefined, latest_ready_version_id: created(f).version_id });
  f.advance(2001);
  expect(await f.prepare()).toMatchObject({ state: "pending" });
  expect(row(f)).toMatchObject({ environmentId: "asenvcfg_account-a", retries: 0, deadlineAt: before.deadlineAt, validatedAt: null });
  expect(begins(f).map(call => call.path)).toEqual([beginPath()]);
});
