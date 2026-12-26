import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import path from "node:path";
import { approvals, binding, bunRoot, declarationTestContext, environmentId, full, repository, script } from "./codexCloudEnvironments.declarations.fixture";
import { deriveRepositorySetup, type RepositorySetupFiles } from "./cloudEnvironmentSetup";
import { prepareCloudEnvironment } from "./codexCloudEnvironments";
import { setCodexCloudEnvironmentId } from "./settings";

// A configuration Delegatus created is published only on an approval seen to
// succeed for the script its ready version carries. That proof has to outlive
// the approval of a later script, or a failed extra step takes the version away.
const { fixture, restart, cleanup } = declarationTestContext();
afterEach(cleanup);

const minute = 60_000, rootScript = deriveRepositorySetup(bunRoot).installScript;
const leftOut = "Additional setup left out after its approval failed: ";
type Options = NonNullable<Parameters<typeof fixture>[0]>;
async function created() {
  const files: RepositorySetupFiles = { ...bunRoot }, options: Options = { create: true, setupFiles: files };
  const f = fixture(options);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(approvals(f)).toBe(1);
  return { f, files, options };
}

test("an approval that ends without a verdict postpones the step of a created environment, also across a restart", async () => {
  const { f, files, options } = await created();
  files["web/bun.lock"] = ""; options.missingConnector = true;
  for (const wait of [2000, 4000]) {
    expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("github_connector_not_configured") });
    expect(binding(f).retryAt - f.input.now()).toBe(wait); f.advance(wait);
  }
  expect(await restart(f)).toMatchObject({ state: "ready", environmentId });
  expect(binding(f).reason).toStartWith("Additional setup postponed ("); expect(script(f)).toBe(rootScript);
  options.missingConnector = false; f.advance(15 * minute);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(script(f)).toBe(full); expect(approvals(f)).toBe(2); expect(binding(f).reason).toBeNull();
});

test("an earlier script whose approval succeeded late stays published when the new one fails", async () => {
  const { f, files, options } = await created();
  files[".python-version"] = "3.14\n"; options.pending = true;
  expect(await f.prepare()).toMatchObject({ state: "pending" });
  const older = deriveRepositorySetup(files).installScript;
  files[".python-version"] = "3.12\n"; Object.assign(options, { pending: false, failedApprovals: 99 }); f.advance(2000);
  // The earlier operation is completed; only the next one is for the new script.
  expect(await f.prepare()).toMatchObject({ state: "pending" }); f.advance(2000);
  for (let visit = 0; visit < 2; visit++) {
    expect(await restart(f)).toMatchObject({ state: "ready", environmentId });
    expect(script(f)).toBe(older); expect(approvals(f)).toBe(3);
    expect(binding(f).reason).toStartWith(`${leftOut}Python 3.12 on the system PATH`);
  }
});

test("an environment an older release published without proof is approved on the root setup alone after an extra step fails", async () => {
  const { f, files, options } = await created();
  const db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  try {
    const { value } = db.query("SELECT value_json AS value FROM state_rows WHERE collection = 'codex_cloud_environments'").get() as { value: string };
    const row = JSON.parse(value); delete row.setup.approval;
    db.query("UPDATE state_rows SET value_json = ? WHERE collection = 'codex_cloud_environments'").run(JSON.stringify(row));
  } finally { db.close(); }
  files["web/bun.lock"] = ""; options.failedApprovals = 2;
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("approval_failed") });
  f.advance(2000);
  for (let visit = 0; visit < 2; visit++) {
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    expect(script(f)).toBe(rootScript); expect(approvals(f)).toBe(3);
    expect(binding(f).reason).toBe(`${leftOut}bun install --frozen-lockfile (web)`);
  }
});

test("selecting a created environment while its approval runs is no proof once the selection is cleared", async () => {
  const options: Options = { create: true, readyOnCreate: true, pending: true, setupFiles: { ...bunRoot } };
  const f = fixture(options);
  expect(await f.prepare()).toMatchObject({ state: "pending" });
  setCodexCloudEnvironmentId(f.input.project, environmentId);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  setCodexCloudEnvironmentId(f.input.project, "");
  expect(await f.prepare()).toMatchObject({ state: "pending" });
  options.pending = false; f.advance(2000);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
});

test("a second account created while the listing is unavailable is approved once, under the script it copied", async () => {
  const f = fixture({ create: true, setupFiles: bunRoot });
  const state: Parameters<typeof repository>[1] = { listing: "ok" }; repository(f, state);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  const other = { ...f.input, account: { ...f.input.account, accountId: "account-b" } };
  const begun = () => f.backend.calls.filter(call => call.account === "account-b" && call.path.endsWith("/approve/begin")).length;
  for (const listing of ["fails", "ok", "fails"] as const) {
    state.listing = listing;
    expect(await prepareCloudEnvironment(other, f.backend.dependencies)).toMatchObject({ state: "ready", environmentId: "asenvcfg_account-b" });
    expect(f.backend.configs.get("asenvcfg_account-b")!.install_script).toBe(full); expect(begun()).toBe(1);
  }
});
