import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import path from "node:path";
import { deriveRepositorySetup } from "./cloudEnvironmentSetup";
import { readCloudEnvironmentBindings } from "./codexCloudEnvironments";
import { cloudEnvironmentTestContext } from "./codexCloudEnvironments.fixture";

const { fixture, restart, cleanup } = cloudEnvironmentTestContext();
afterEach(cleanup);
const row = (f: ReturnType<typeof fixture>) => readCloudEnvironmentBindings(f.input.project).bindings[0]!;
const created = (f: ReturnType<typeof fixture>) => f.backend.configs.get("asenvcfg_account-a")!;
const beginPath = (draft = "draft-fixture") => `/v1/environment-configs/asenvcfg_account-a/drafts/${draft}/approve/begin`;
const begins = (f: ReturnType<typeof fixture>) => f.backend.calls.filter(call => call.path.endsWith("approve/begin"));
const keys = (f: ReturnType<typeof fixture>) => begins(f).map(call => call.body.idempotency_key);

// Receipts of older releases. `main` and the first version of this branch kept
// the created script's hash while they began an operation for another one, and
// a publication by the ready flag looks exactly like a proven one.
const scriptHash = (script: unknown) => createHash("sha256").update(String(script)).digest("hex");
type Setup = Record<string, unknown>;
function rewriteReceipt(change: (setup: Setup) => Setup, state?: string) {
  const db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  try {
    const { value } = db.query("SELECT value_json AS value FROM state_rows WHERE collection = 'codex_cloud_environments'").get() as { value: string };
    const binding = JSON.parse(value), setup = change(binding.setup);
    delete setup.approval; delete setup.approvalRequired;
    db.query("UPDATE state_rows SET value_json = ? WHERE collection = 'codex_cloud_environments'").run(JSON.stringify({ ...binding, ...(state ? { state } : {}), setup }));
  } finally { db.close(); }
}

for (const older of ["main, approval pending", "this branch, approval pending", "main, published", "this branch, published"]) {
  test(`an upgrade never publishes a script on another script's approval (${older})`, async () => {
    const setupFiles: Record<string, string> = { ".bun-version": "1.4.0", "bun.lock": "" };
    const options = { create: true, pending: true, setupFiles };
    const f = fixture(options);
    await restart(f, "/v1/environment-configs");
    const first = scriptHash(created(f).install_script);
    setupFiles[".bun-version"] = "1.4.1";
    expect(await f.prepare()).toMatchObject({ state: "pending" });
    const published = older.endsWith("published");
    rewriteReceipt(setup => ({ ...setup, intent: "command-fixture", scriptHash: first, ...(published ? { configurationRevision: 1 } : {}),
      ...(published && older.startsWith("this branch") ? { approvedScriptHash: first } : {}) }), published ? "ready" : undefined);
    // Back to the first script, whose version reads ready; the second script's
    // operation succeeds, and the provider refuses every completion.
    created(f).latest_ready_version_id = created(f).version_id;
    setupFiles[".bun-version"] = "1.4.0"; f.advance(2001);
    const fetch = f.backend.dependencies.fetch;
    options.pending = false;
    f.backend.dependencies.fetch = (url, init) => new URL(url).pathname.endsWith("approve/complete")
      ? Promise.resolve(Response.json({}, { status: 409 })) : fetch(url, init);
    expect(await f.prepare()).toMatchObject({ state: "pending" });
    expect(row(f)).toMatchObject({ state: "approving", validatedAt: null, retries: 0 });
    // Its own approval has to succeed; while that one runs nothing is published.
    options.pending = true; f.advance(2001);
    expect(await restart(f)).toMatchObject({ state: "pending" });
    expect(row(f).validatedAt).toBeNull();
    options.pending = false; f.advance(2001);
    expect(await f.prepare()).toMatchObject({ state: "ready" });
    expect(begins(f).map(call => call.body.expected_revision)).toEqual([2, 3]);
    expect(new Set([...keys(f), "command-fixture"]).size).toBe(3);
  });
}

test("a key that an older release sent is never reused, because it can name an earlier script", async () => {
  const setupFiles: Record<string, string> = { ".bun-version": "1.4.0", "bun.lock": "" };
  const f = fixture({ create: true, setupFiles });
  await restart(f, beginPath());
  // The older release then patched the draft and sent the same key again; that reply was lost too.
  setupFiles[".bun-version"] = "1.4.1";
  Object.assign(created(f).draft as Setup, { install_script: deriveRepositorySetup(setupFiles).installScript, revision: 2 });
  rewriteReceipt(setup => ({ ...setup, draftRevision: 2 }));
  expect(await restart(f)).toMatchObject({ state: "ready" });
  expect(begins(f).map(call => call.body.expected_revision)).toEqual([1, 2]);
  expect(new Set(keys(f)).size).toBe(2);
});

test("an environment published before the record existed is approved once more, then stays ready", async () => {
  const options = { create: true, pending: false };
  const f = fixture(options);
  expect(await f.prepare()).toMatchObject({ state: "ready" });
  rewriteReceipt(setup => ({ ...setup, intent: "command-fixture", approvedScriptHash: scriptHash(created(f).install_script) }));
  options.pending = true; f.advance(2 * 24 * 60 * 60_000);
  expect(await restart(f)).toMatchObject({ state: "pending" });
  // Its old window closed at publication; the verification has a full one.
  expect(row(f)).toMatchObject({ state: "approving", validatedAt: null, retries: 0, deadlineAt: f.input.now() + 10 * 60_000 });
  options.pending = false; f.advance(2001);
  expect(await f.prepare()).toMatchObject({ state: "ready" });
  expect(await restart(f)).toMatchObject({ state: "ready" });
  expect(begins(f)).toHaveLength(2);
});
