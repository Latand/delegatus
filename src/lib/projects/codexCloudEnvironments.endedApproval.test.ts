import { afterEach, expect, test } from "bun:test";
import { approvals, binding, bunRoot, declarationTestContext, environmentId, script } from "./codexCloudEnvironments.declarations.fixture";
import { deriveRepositorySetup, type RepositorySetupFiles } from "./cloudEnvironmentSetup";

const { fixture, cleanup } = declarationTestContext();
afterEach(cleanup);

const web = { "web/bun.lock": "" }, minute = 60_000;
const leftOut = "Additional setup left out after its approval failed: bun install --frozen-lockfile (web)";
const rootScript = deriveRepositorySetup(bunRoot).installScript, fullScript = deriveRepositorySetup({ ...bunRoot, ...web }).installScript;
type Options = NonNullable<Parameters<typeof fixture>[0]>;
async function readyOnRoot() {
  const files: RepositorySetupFiles = { ...bunRoot }, options: Options = { setupFiles: files };
  const f = fixture(options);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  return { f, files, options };
}
type Ready = Awaited<ReturnType<typeof readyOnRoot>>;
/** Published on the root setup, and not approved again on the next visit. */
async function keptReady({ f }: Ready, started: number) {
  for (let visit = 0; visit < 2; visit++) {
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    expect(binding(f)).toMatchObject({ state: "ready", code: null, reason: leftOut });
    expect(approvals(f)).toBe(started); expect(script(f)).toBe(rootScript);
  }
}

test("a setup that failed while its operation still says RUNNING keeps the ready version", async () => {
  const ready = await readyOnRoot(); Object.assign(ready.files, web);
  Object.assign(ready.options, { pending: true, operationPhaseFailed: true });
  await keptReady(ready, 1);
});

test("an approval that does not end inside its window keeps the ready version", async () => {
  const ready = await readyOnRoot(); Object.assign(ready.files, web); ready.options.pending = true;
  expect(await ready.f.prepare()).toMatchObject({ state: "pending" });
  ready.f.advance(9 * minute); expect(await ready.f.prepare()).toMatchObject({ state: "pending" });
  ready.f.advance(minute); await keptReady(ready, 1);
});

test("an approval that succeeded while nobody looked is completed after its window", async () => {
  const { f, files, options } = await readyOnRoot(); Object.assign(files, web); options.pending = true;
  expect(await f.prepare()).toMatchObject({ state: "pending" });
  options.pending = false; f.advance(60 * minute);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(script(f)).toBe(fullScript); expect(approvals(f)).toBe(1); expect(binding(f).reason).toBeNull();
});

test("a failure whose ready version cannot be read back is remembered until it can", async () => {
  const ready = await readyOnRoot(), { f } = ready; Object.assign(ready.files, web); ready.options.failedApprovals = 99;
  const fetch = f.backend.dependencies.fetch;
  f.backend.dependencies.fetch = async (url, init) => approvals(f) && url.endsWith(`/v1/environment-configs/${environmentId}`) ? Response.json({}, { status: 500 }) : fetch(url, init);
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("approval_failed") });
  f.backend.dependencies.fetch = fetch; f.advance(2000);
  await keptReady(ready, 1);
});

test("a ready version that stays unreadable after a failure keeps the three tries and the cooldown", async () => {
  const ready = await readyOnRoot(), { f } = ready; Object.assign(ready.files, web); ready.options.failedApprovals = 99;
  const fetch = f.backend.dependencies.fetch, waits: number[] = [];
  f.backend.dependencies.fetch = async (url, init) => approvals(f) && url.endsWith(`/v1/environment-configs/${environmentId}`) ? Response.json({}, { status: 500 }) : fetch(url, init);
  for (let visit = 0; visit < 6; visit++) {
    expect(await f.prepare()).toMatchObject({ state: "unavailable" });
    waits.push(binding(f).retryAt - f.input.now()); f.advance(waits.at(-1)!);
  }
  expect(waits).toEqual([2000, 4000, 15 * minute, 2000, 4000, 15 * minute]);
  f.backend.dependencies.fetch = fetch;
  await keptReady(ready, 1);
});

test("a missing account connection keeps its own reason and the approval resumes once it is back", async () => {
  const { f, files, options } = await readyOnRoot(); Object.assign(files, web); options.missingConnector = true;
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("github_connector_not_configured") });
  options.missingConnector = false; f.advance(2000);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(script(f)).toBe(fullScript); expect(approvals(f)).toBe(1);
});

test("authority withdrawn while the ready version is read back publishes nothing", async () => {
  const { f, files, options } = await readyOnRoot(); Object.assign(files, web); options.failedApprovals = 99;
  const fetch = f.backend.dependencies.fetch; let current = true;
  f.input.assertCurrent = () => { if (!current) throw new Error("authority withdrawn"); };
  f.backend.dependencies.fetch = async (url, init) => {
    const response = await fetch(url, init);
    if (approvals(f) && url.endsWith(`/v1/environment-configs/${environmentId}`)) current = false;
    return response;
  };
  await expect(f.prepare()).rejects.toThrow("authority withdrawn");
  expect(binding(f)).toMatchObject({ state: "unavailable", code: "approval_failed" });
});

// Without a ready version that carries the current root setup, the root setup is approved alone.
for (const running of [false, true]) for (const origin of ["a new environment", "a changed root pin"] as const) test(`${origin} beside a nested lockfile that fails ${running ? "while its operation says RUNNING" : "its operation"} becomes ready on the root setup alone`, async () => {
  const root = origin === "a new environment" ? { ...bunRoot } : { ...bunRoot, ".bun-version": "1.4.1" }, setupFiles = { ...root, ...web };
  const options: Options = { setupFiles, ...(running ? { pending: true, operationPhaseFailed: true } : { failedApprovals: 1 }), ...(origin === "a new environment" ? { create: true } : { installScript: rootScript }) };
  const f = fixture(options);
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("approval_failed") });
  expect(approvals(f)).toBe(1); Object.assign(options, { pending: false, operationPhaseFailed: false }); f.advance(2000);
  for (let visit = 0; visit < 2; visit++) {
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    expect(script(f)).toBe(deriveRepositorySetup(root).installScript); expect(approvals(f)).toBe(2); expect(binding(f).reason).toBe(leftOut);
  }
});

test("a changed root pin whose approval never ends gets the root setup alone after the cooldown", async () => {
  const root = { ...bunRoot, ".bun-version": "1.4.1" }, options: Options = { setupFiles: { ...root, ...web }, installScript: rootScript, pending: true };
  const f = fixture(options);
  expect(await f.prepare()).toMatchObject({ state: "pending" }); f.advance(10 * minute);
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("setup_deadline_exceeded") });
  options.pending = false; f.advance(15 * minute);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(script(f)).toBe(deriveRepositorySetup(root).installScript); expect(approvals(f)).toBe(2); expect(binding(f).reason).toBe(leftOut);
});

test("a changed root pin whose approvals all fail keeps the three tries and the cooldown", async () => {
  const f = fixture({ setupFiles: { ...bunRoot, ".bun-version": "1.4.1", ...web }, installScript: rootScript, failedApprovals: 99 });
  // The full script once, then the root setup alone in a window of its own.
  for (const [wait, started] of [[2000, 1], [2000, 2], [4000, 3], [15 * minute, 4], [2000, 5]] as const) {
    expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("approval_failed") });
    expect(approvals(f)).toBe(started); expect(binding(f).retryAt - f.input.now()).toBe(wait); f.advance(wait);
  }
});

test("a repository without a root setup still needs every step it declares", async () => {
  const f = fixture({ setupFiles: { ".python-version": "3.14\n" }, installScript: deriveRepositorySetup({ "rust-toolchain": "1.85.0\n" }).installScript, failedApprovals: 99 });
  for (let visit = 0; visit < 2; visit++) { expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("approval_failed") }); f.advance(4000); }
});
