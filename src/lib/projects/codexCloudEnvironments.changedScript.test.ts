import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { approvals, binding, bunRoot, declarationTestContext, environmentId, script } from "./codexCloudEnvironments.declarations.fixture";
import { deriveRepositorySetup, type RepositorySetupFiles } from "./cloudEnvironmentSetup";

// The declarations change while an approval runs, or after one completed: the
// earlier receipt neither withdraws the ready version nor blocks the next approval.
const { fixture, restart, cleanup } = declarationTestContext();
afterEach(cleanup);

const minute = 60_000, rootScript = deriveRepositorySetup(bunRoot).installScript;
const waiting = "Additional setup postponed (the repository's declarations changed during an earlier approval): Python 3.12 on the system PATH";
type Options = NonNullable<Parameters<typeof fixture>[0]>;
async function readyOnRoot(create: boolean) {
  const files: RepositorySetupFiles = { ...bunRoot }, options: Options = { create, setupFiles: files };
  const f = fixture(options);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  const before = approvals(f);
  return { f, files, options, started: () => approvals(f) - before };
}
/** An approval for Python 3.14 still runs when the repository asks for 3.12. */
async function changedWhileRunning(create = false) {
  const ready = await readyOnRoot(create), { f, files, options } = ready;
  files[".python-version"] = "3.14\n"; options.pending = true;
  expect(await f.prepare()).toMatchObject({ state: "pending" });
  files[".python-version"] = "3.12\n"; f.advance(2000);
  const first = f.backend.calls.findLast(call => call.path.includes("/v1/environment-operations/"))!.path;
  const fetch = f.backend.dependencies.fetch;
  /** Replaces what the provider says about the first operation only. */
  const firstAnswers = (body: Record<string, unknown>, status = 200) => {
    f.backend.dependencies.fetch = async (url, init) => {
      const response = await fetch(url, init);
      return url.endsWith(first) ? Response.json({ ...await response.json(), ...body }, { status }) : response;
    };
  };
  return { ...ready, firstAnswers };
}
type Running = Awaited<ReturnType<typeof changedWhileRunning>>;

const endings: Record<string, (running: Running) => void> = {
  "whose setup failed while it says RUNNING": ({ options }) => { options.operationPhaseFailed = true; },
  "that cannot be found": ({ firstAnswers }) => firstAnswers({ error: { code: "not_found" } }, 404),
  "without a GitHub connection": ({ options }) => { options.missingConnector = true; },
  "that never ends": ({ f }) => f.advance(10 * minute),
  "that ends as FAILED": ({ firstAnswers }) => firstAnswers({ state: "FAILED" }),
};
for (const create of [false, true]) for (const [name, end] of Object.entries(endings))
  test(`${create ? "created" : "adopted"}: an approval ${name} after its script changed keeps the ready version, and the new script gets one`, async () => {
    const running = await changedWhileRunning(create), { f, files, options, started } = running;
    end(running);
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    expect(binding(f)).toMatchObject({ state: "ready", code: null, reason: waiting });
    expect(started()).toBe(1); expect(script(f)).toBe(rootScript);
    Object.assign(options, { pending: false, operationPhaseFailed: false, missingConnector: false });
    for (let visit = 0; visit < 2; visit++) {
      expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
      expect(started()).toBe(2); expect(script(f)).toBe(deriveRepositorySetup(files).installScript); expect(binding(f).reason).toBeNull();
    }
  });

test("a new script that fails as well is left out like any other", async () => {
  const { f, options, started } = await changedWhileRunning(); options.operationPhaseFailed = true;
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId }); expect(binding(f).reason).toBe(waiting);
  for (let visit = 0; visit < 2; visit++) {
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    expect(started()).toBe(2); expect(binding(f).reason).toBe("Additional setup left out after its approval failed: Python 3.12 on the system PATH");
  }
});

test("a script that only drops a step says the older setup stays until it is approved", async () => {
  const { f, files, options, started } = await readyOnRoot(false);
  files["web/bun.lock"] = ""; files["api/bun.lock"] = ""; expect(await f.prepare()).toMatchObject({ state: "ready" });
  files[".python-version"] = "3.14\n"; options.pending = true;
  expect(await f.prepare()).toMatchObject({ state: "pending" });
  delete files[".python-version"]; delete files["web/bun.lock"]; options.operationPhaseFailed = true; f.advance(2000);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId }); expect(started()).toBe(2);
  expect(binding(f).reason).toBe("Older setup stays in place until its replacement is approved (the repository's declarations changed during an earlier approval): bun install --frozen-lockfile (web)");
});

test("an operation still running for an earlier script is waited for, and its success leads to the new one", async () => {
  const { f, files, options, started } = await changedWhileRunning();
  expect(await f.prepare()).toMatchObject({ state: "pending" }); expect(started()).toBe(1);
  options.pending = false; f.advance(2000);
  expect(await f.prepare()).toMatchObject({ state: "pending" }); f.advance(2000);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(started()).toBe(2); expect(script(f)).toBe(deriveRepositorySetup(files).installScript);
});

/** A declaration that is made, withdrawn and made again. */
const changes: Record<string, [made: (files: RepositorySetupFiles) => void, withdrawn: (files: RepositorySetupFiles) => void]> = {
  "a nested lockfile": [files => { files["web/bun.lock"] = ""; }, files => { delete files["web/bun.lock"]; }],
  "another root pin": [files => { files[".bun-version"] = "1.4.1"; }, files => { files[".bun-version"] = "1.4.0"; }],
};
for (const create of [false, true]) for (const [name, [make, withdraw]] of Object.entries(changes)) {
  test(`${create ? "created" : "adopted"}: ${name} withdrawn and made again during its approval keeps that one approval`, async () => {
    const { f, files, options, started } = await readyOnRoot(create); options.pending = true;
    for (const change of [make, withdraw, make]) { change(files); expect(await f.prepare()).toMatchObject({ state: "pending" }); expect(started()).toBe(1); f.advance(2000); }
    options.pending = false;
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    expect(started()).toBe(1); expect(script(f)).toBe(deriveRepositorySetup(files).installScript); expect(binding(f).reason).toBeNull();
  });
  test(`${create ? "created" : "adopted"}: ${name} withdrawn during its approval leaves the version in use once that approval ends`, async () => {
    const { f, files, options, started } = await readyOnRoot(create); options.pending = true;
    for (const change of [make, withdraw]) { change(files); expect(await f.prepare()).toMatchObject({ state: "pending" }); f.advance(2000); }
    // Whether the setup fails or the window ends, nothing more is approved.
    if (create) options.operationPhaseFailed = true; else f.advance(10 * minute);
    for (let visit = 0; visit < 2; visit++) {
      expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
      expect(binding(f)).toMatchObject({ code: null, reason: null }); expect(started()).toBe(1); expect(script(f)).toBe(rootScript);
    }
  });
}

const keys = (f: Running["f"]) => new Set(f.backend.calls.filter(call => call.path.endsWith("/approve/begin")).map(call => call.body.idempotency_key)).size;
for (const create of [false, true]) test(`${create ? "created" : "adopted"}: a script changed while the request for another one waits for its reply starts no second approval`, async () => {
  const { f, files, options } = await readyOnRoot(create), before = keys(f), fetch = f.backend.dependencies.fetch;
  const accepted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(); let held = false;
  f.backend.dependencies.fetch = async (url, init) => {
    const response = await fetch(url, init);
    if (!held && url.endsWith("/approve/begin")) { held = true; accepted.resolve(); await release.promise; }
    return response;
  };
  files["web/bun.lock"] = ""; options.pending = true; const first = f.prepare(); await accepted.promise;
  try { files[".python-version"] = "3.12\n"; expect(await f.prepare()).toMatchObject({ state: "pending" }); } finally { release.resolve(); }
  expect(await first).toMatchObject({ state: "pending" }); expect(keys(f)).toBe(before + 1);
  options.pending = false; f.advance(2000); expect(await f.prepare()).toMatchObject({ state: "pending" }); f.advance(2000);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(keys(f)).toBe(before + 2); expect(script(f)).toBe(deriveRepositorySetup(files).installScript);
});

const begin = `/v1/environment-configs/${environmentId}/drafts/draft-fixture/approve/begin`;
test("a request whose reply was lost with the process is asked for again before a changed or withdrawn script", async () => {
  const { f, files, options, started } = await readyOnRoot(false);
  files["web/bun.lock"] = ""; options.pending = true; await restart(f, begin);
  delete files["web/bun.lock"]; expect(await restart(f)).toMatchObject({ state: "pending" }); f.advance(2000);
  files["web/bun.lock"] = ""; expect(await restart(f)).toMatchObject({ state: "pending" });
  expect(started()).toBe(2); expect(keys(f)).toBe(1);
  options.pending = false; f.advance(2000);
  expect(await restart(f)).toMatchObject({ state: "ready", environmentId }); expect(keys(f)).toBe(1);
}, 30_000);

test("a lost request that cannot be asked for again keeps the ready version and gives way to the new script", async () => {
  const { f, files } = await readyOnRoot(false), fetch = f.backend.dependencies.fetch;
  files["web/bun.lock"] = ""; await restart(f, begin); files[".python-version"] = "3.12\n";
  f.backend.dependencies.fetch = async (url, init) => url.endsWith("/approve/begin") ? Response.json({}, { status: 409 }) : fetch(url, init);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId }); expect(script(f)).toBe(rootScript);
  f.backend.dependencies.fetch = fetch;
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId }); expect(script(f)).toBe(deriveRepositorySetup(files).installScript);
}, 30_000);

test("a root pin that changes during a failing approval is approved on the next attempt", async () => {
  const { f, files, options, started } = await changedWhileRunning();
  files[".bun-version"] = "1.4.1"; options.operationPhaseFailed = true;
  // No ready version carries the new root setup, so there is none to publish.
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("approval_failed") });
  Object.assign(options, { pending: false, operationPhaseFailed: false }); f.advance(2000);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(started()).toBe(2); expect(script(f)).toBe(deriveRepositorySetup(files).installScript);
});

const withdrawals: Record<string, (f: Running["f"]) => Promise<void>> = {
  "a renewed sign-in": async f => { fs.writeFileSync(path.join(f.input.account.home, "auth.json"), "{}"); },
  "a failed snapshot read": async f => {
    const read = f.backend.dependencies.repositorySetup;
    f.backend.dependencies.repositorySetup = async () => { throw new Error("provider unavailable"); };
    expect(await f.prepare()).toMatchObject({ state: "unavailable" });
    f.backend.dependencies.repositorySetup = read; f.advance(2000);
  },
};
for (const create of [true, false]) for (const [name, withdraw] of Object.entries(withdrawals))
  test(`${create ? "created" : "adopted and repaired once"}: ${name} before a new declaration does not complete the old operation again`, async () => {
    const { f, files, started } = await readyOnRoot(create);
    // The provider completes an operation once and has no draft afterwards.
    const fetch = f.backend.dependencies.fetch, completed = new Set(f.backend.calls.filter(call => call.path.endsWith("/approve/complete")).map(call => call.body.operation_id));
    if (create) delete f.backend.configs.get(environmentId)!.draft;
    f.backend.dependencies.fetch = async (url, init) => {
      if (!url.endsWith("/approve/complete")) return fetch(url, init);
      const operation = JSON.parse(String(init!.body)).operation_id;
      if (completed.has(operation)) return Response.json({}, { status: 400 });
      completed.add(operation); const response = await fetch(url, init), answer = await response.json();
      delete f.backend.configs.get(environmentId)!.draft; return Response.json(answer);
    };
    if (!create) { files[".python-version"] = "3.14\n"; expect(await f.prepare()).toMatchObject({ state: "ready" }); }
    const before = started();
    await withdraw(f); files["web/bun.lock"] = "";
    for (let visit = 0; visit < 2; visit++) {
      expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
      expect(started()).toBe(before + 1); expect(script(f)).toBe(deriveRepositorySetup(files).installScript); expect(binding(f).reason).toBeNull();
    }
  });
