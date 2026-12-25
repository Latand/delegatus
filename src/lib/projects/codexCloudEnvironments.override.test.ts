import { afterEach, expect, test } from "bun:test";
import { deriveRepositorySetup } from "./cloudEnvironmentSetup";
import { cloudEnvironmentTestContext } from "./codexCloudEnvironments.fixture";
import { cloudEnvironmentSelection, readCloudEnvironmentBindings, setCloudEnvironmentOverride } from "./codexCloudEnvironments";

const { fixture, restart, cleanup } = cloudEnvironmentTestContext();
afterEach(cleanup);

const configPath = "/v1/environment-configs/asenvcfg_account-a";
const write = (f: ReturnType<typeof fixture>, expectedRevision: number, environmentId: string | null = "asenvcfg_account-a") =>
  setCloudEnvironmentOverride({ project: f.input.project, accountId: "account-a", environmentId, expectedRevision, actor: "operator", assertCurrent: () => {} });
const overrideRow = (f: ReturnType<typeof fixture>, now?: number) =>
  readCloudEnvironmentBindings(f.input.project, { accountId: "account-a", now }).bindings.find(row => row.kind === "override")!;

test("a preparation under an override validates the override row without moving its revision", async () => {
  const f = fixture();
  expect(await write(f, 0)).toMatchObject({ ok: true, overrideRevision: 1 });
  expect(overrideRow(f)).toMatchObject({ state: "discovering", revision: 1, retries: 0, code: null });
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId: "asenvcfg_account-a" });
  expect(overrideRow(f)).toMatchObject({ state: "ready", code: null, reason: null, retries: 0, revision: 1, overrideRevision: 1,
    validatedAt: f.input.now(), environmentId: "asenvcfg_account-a" });
  // The write token the operator holds is still current after the validation.
  expect(await write(f, 1, null)).toMatchObject({ ok: true });
});

test("the override row names the additional setup its ready environment goes without", async () => {
  const setupFiles: Record<string, string> = { ".bun-version": "1.4.0", "bun.lock": "" };
  const f = fixture({ setupFiles, installScript: deriveRepositorySetup(setupFiles).installScript });
  setupFiles["web/bun.lock"] = "";
  expect(await write(f, 0)).toMatchObject({ ok: true });
  expect(await f.prepare()).toMatchObject({ state: "ready" });
  expect(overrideRow(f)).toMatchObject({ state: "ready", code: null,
    reason: "Recommended setup missing from the selected environment: bun install --frozen-lockfile (web)" });
  // Withdrawn, there is nothing left to report on it.
  delete setupFiles["web/bun.lock"];
  expect(await f.prepare()).toMatchObject({ state: "ready" });
  expect(overrideRow(f)).toMatchObject({ state: "ready", reason: null });
});

test("a preparation that fails under an override reports its code, reason and retries on the override row", async () => {
  const f = fixture();
  const fetch = f.backend.dependencies.fetch;
  f.backend.dependencies.fetch = async (url, init) => {
    const response = await fetch(url, init);
    if (new URL(url).pathname !== configPath || init.method !== "GET") return response;
    const value = await response.json() as Record<string, unknown>;
    value.install_script = 42;
    return Response.json(value);
  };
  expect(await write(f, 0)).toMatchObject({ ok: true });
  expect(await f.prepare()).toMatchObject({ state: "unavailable" });
  const row = overrideRow(f);
  expect(row).toMatchObject({ state: "unavailable", code: "setup_script_unavailable", retries: 1, revision: 1, validatedAt: null,
    reason: expect.stringContaining("the active installScript was not text") });
  // Persisted rows round-trip through the schema in a separate process.
  expect((await restart(f, "read-binding")).rows.find((r: { kind: string }) => r.kind === "override")).toMatchObject({ state: "unavailable", code: "setup_script_unavailable" });
  f.advance(2001);
  await f.prepare();
  expect(overrideRow(f)).toMatchObject({ state: "unavailable", retries: 2, revision: 1 });
});

test("an override that nothing validated reads as past its deadline, with a code, and never discovering", async () => {
  const f = fixture();
  const written = await write(f, 0);
  if (!written.ok) throw new Error("override refused");
  const { deadlineAt } = written.binding;
  expect(overrideRow(f, deadlineAt - 1)).toMatchObject({ state: "discovering", code: null, retries: 0 });
  expect(overrideRow(f, deadlineAt)).toMatchObject({ state: "unavailable", code: "setup_deadline_exceeded", reason: expect.stringContaining("deadline") });
  // A cleared override has no validation owed and keeps reading as it did.
  expect(await write(f, 1, null)).toMatchObject({ ok: true });
  const cleared = overrideRow(f, Date.now() + 3_600_000);
  expect(cleared).toMatchObject({ environmentId: null, state: "discovering", code: null });
});

test("a late result for a replaced override settles nothing on the new one", async () => {
  const f = fixture();
  expect(await write(f, 0)).toMatchObject({ ok: true });
  const fetch = f.backend.dependencies.fetch;
  let replaced = false;
  f.backend.dependencies.fetch = async (url, init) => {
    const response = await fetch(url, init);
    if (!replaced && new URL(url).pathname === configPath) { replaced = true; expect(await write(f, 1, "asenvcfg_other")).toMatchObject({ ok: true }); }
    return response;
  };
  await expect(f.prepare()).rejects.toThrow("preparation_superseded");
  expect(overrideRow(f)).toMatchObject({ state: "discovering", environmentId: "asenvcfg_other", revision: 2, code: null, validatedAt: null });
  expect(cloudEnvironmentSelection(f.input.project, "account-a")).toMatchObject({ environmentId: "asenvcfg_other", revision: 2 });
});

test("a write with the binding revision conflicts and names the override revision, before and after an override exists", async () => {
  const f = fixture();
  // Preparation advances the automatic binding's revision, as in the field.
  await f.prepare();
  const automatic = readCloudEnvironmentBindings(f.input.project, { accountId: "account-a" }).bindings.find(row => row.kind === "automatic")!;
  expect(automatic.revision).toBeGreaterThan(1);
  const first = await write(f, automatic.revision);
  expect(first).toMatchObject({ ok: false, conflict: true, binding: null, overrideRevision: 0, reason: expect.stringContaining("overrideRevision") });
  expect(await write(f, first.overrideRevision)).toMatchObject({ ok: true, overrideRevision: 1 });
  const stale = await write(f, automatic.revision);
  expect(stale).toMatchObject({ ok: false, conflict: true, overrideRevision: 1, binding: { kind: "override", revision: 1 } });
  expect(await write(f, 1, "asenvcfg_second")).toMatchObject({ ok: true, overrideRevision: 2 });
});
