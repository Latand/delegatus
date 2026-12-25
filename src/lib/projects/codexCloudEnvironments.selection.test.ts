import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import path from "node:path";
import { approvals, binding, bunRoot, declarationTestContext, environmentId, script, type Fixture } from "./codexCloudEnvironments.declarations.fixture";
import { deriveRepositorySetup, type RepositorySetupFiles } from "./cloudEnvironmentSetup";
import { setCodexCloudEnvironmentId } from "./settings";

// The operator selects environments and clears the choice again. What Delegatus
// knows of a configuration it created (that it did, what ran on it, what still
// runs) stays with that configuration and says nothing about another one.
const { fixture, restart, cleanup } = declarationTestContext();
afterEach(cleanup);

const other = `${environmentId}_replacement`, minute = 60_000;
const rootScript = deriveRepositorySetup(bunRoot).installScript;
type Options = NonNullable<Parameters<typeof fixture>[0]>;
/** Another ready configuration of the same repository and ref, made elsewhere. */
const addOther = (f: Fixture) => { f.backend.configs.set(other, { ...f.backend.configs.get(environmentId)!, id: other, name: "made elsewhere",
  draft: undefined, install_script: rootScript, latest_ready_version_id: "version-one", version_id: "version-one" }); };
const select = (f: Fixture, id: string) => { expect(setCodexCloudEnvironmentId(f.input.project, id)).toBe(true); };
const receipt = () => {
  const db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"), { readonly: true });
  try { return JSON.parse((db.query("SELECT value_json AS value FROM state_rows WHERE collection = 'codex_cloud_environments'").get() as { value: string }).value).setup; }
  finally { db.close(); }
};

for (const restarted of [false, true]) test(`a created environment still needs its own approval after another one was selected${restarted ? ", also across restarts" : ""}`, async () => {
  const options: Options = { create: true, readyOnCreate: true, pending: true, setupFiles: { ...bunRoot } }, f = fixture(options);
  const visit = () => restarted ? restart(f) : f.prepare();
  expect(await visit()).toMatchObject({ state: "pending" }); addOther(f);
  for (const id of [other, environmentId]) { select(f, id); expect(await visit()).toMatchObject({ state: "ready", environmentId: id }); }
  select(f, "");
  expect(await visit()).toMatchObject({ state: "pending" });
  expect(binding(f)).toMatchObject({ state: "approving", environmentId, validatedAt: null });
  // The approval that ran all along is the one waited for.
  options.pending = false; f.advance(2000);
  expect(await visit()).toMatchObject({ state: "ready", environmentId }); expect(approvals(f)).toBe(1);
}, 30_000);

test("the proof of a created environment is not lent to a selected one, and counts again on return", async () => {
  const f = fixture({ create: true, setupFiles: { ...bunRoot } });
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId }); addOther(f);
  select(f, other); expect(await f.prepare()).toMatchObject({ state: "ready", environmentId: other });
  const held = receipt();
  expect(held).toMatchObject({ configId: other, setAside: [{ configId: environmentId, createDispatched: true, approval: { succeeded: true } }] });
  for (const field of ["createDispatched", "approval", "provenScriptHash", "operationId"]) expect(held[field]).toBeUndefined();
  select(f, environmentId); expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  select(f, ""); expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(approvals(f)).toBe(1);
});

for (const pending of [true, false]) test(`a created environment ${pending ? "without" : "with"} its proof is found again once the selected one is gone`, async () => {
  const options: Options = { create: true, readyOnCreate: true, pending, setupFiles: { ...bunRoot } }, f = fixture(options);
  expect(await f.prepare()).toMatchObject({ state: pending ? "pending" : "ready" }); addOther(f);
  select(f, other); expect(await f.prepare()).toMatchObject({ state: "ready", environmentId: other });
  select(f, ""); f.backend.configs.delete(other); f.advance(2000);
  expect(await f.prepare()).toMatchObject({ state: pending ? "pending" : "ready" });
  expect(binding(f).environmentId).toBe(environmentId);
  options.pending = false; f.advance(2000);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId }); expect(approvals(f)).toBe(1);
});

for (const through of [[environmentId], [other, environmentId]]) test(`an environment whose creation reply was lost needs its approval after ${through.length} selection(s)`, async () => {
  const options: Options = { create: true, readyOnCreate: true, pending: true, setupFiles: { ...bunRoot } }, f = fixture(options);
  await restart(f, "/v1/environment-configs"); addOther(f);
  for (const id of through) { select(f, id); expect(await f.prepare()).toMatchObject({ state: "ready", environmentId: id }); }
  select(f, "");
  expect(await f.prepare()).toMatchObject({ state: "pending" }); expect(approvals(f)).toBe(1);
  options.pending = false; f.advance(2000);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId }); expect(approvals(f)).toBe(1);
});

test("an extra step whose approval a selection interrupted is left out once when it fails", async () => {
  const files: RepositorySetupFiles = { ...bunRoot }, options: Options = { create: true, setupFiles: files }, f = fixture(options);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId }); addOther(f);
  files["web/bun.lock"] = ""; options.pending = true;
  expect(await f.prepare()).toMatchObject({ state: "pending" });
  for (const id of [other, environmentId]) { select(f, id); expect(await f.prepare()).toMatchObject({ state: "ready", environmentId: id }); }
  select(f, ""); options.operationPhaseFailed = true;
  for (let visit = 0; visit < 3; visit++) {
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    expect(binding(f).reason).toBe("Additional setup left out after its approval failed: bun install --frozen-lockfile (web)");
    expect(approvals(f)).toBe(2); expect(script(f)).toBe(rootScript); f.advance(15 * minute);
  }
});
