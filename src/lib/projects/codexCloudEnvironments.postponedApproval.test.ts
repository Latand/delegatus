import { afterEach, expect, test } from "bun:test";
import { approvals, binding, bunRoot, declarationTestContext, environmentId, script, writes } from "./codexCloudEnvironments.declarations.fixture";
import { deriveRepositorySetup, type RepositorySetupFiles } from "./cloudEnvironmentSetup";
import { setCodexCloudEnvironmentId } from "./settings";

// An approval that ends without a verdict on the script: the ready version
// stays published, the reason names the cause, and the approval resumes.
const { fixture, restart, cleanup } = declarationTestContext();
afterEach(cleanup);

const web = { "web/bun.lock": "" }, step = "bun install --frozen-lockfile (web)", minute = 60_000;
const rootScript = deriveRepositorySetup(bunRoot).installScript, fullScript = deriveRepositorySetup({ ...bunRoot, ...web }).installScript;
type Options = NonNullable<Parameters<typeof fixture>[0]>;
type Answer = (url: string, init: RequestInit | undefined) => Response | undefined;
/** Ready on the root setup alone, and then the nested lockfile is declared. */
async function repairDue() {
  const files: RepositorySetupFiles = { ...bunRoot }, options: Options = { setupFiles: files };
  const f = fixture(options);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  Object.assign(files, web);
  const fetch = f.backend.dependencies.fetch;
  return { f, files, options,
    answer: (answer: Answer) => { f.backend.dependencies.fetch = async (url, init) => answer(url, init) ?? fetch(url, init); },
    recover: () => { f.backend.dependencies.fetch = fetch; },
    config: () => f.backend.configs.get(environmentId)!,
    /** The tries of a window come first, two and four seconds apart. */
    twoTries: async (code: string) => {
      for (const wait of [2000, 4000]) {
        expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining(code) });
        expect(binding(f).retryAt - f.input.now()).toBe(wait); f.advance(wait);
      }
    },
    keptBecause: async (cause: string, started: number) => {
      expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
      expect(binding(f)).toMatchObject({ state: "ready", code: null, reason: expect.stringContaining(step) });
      expect(binding(f).reason).toStartWith("Additional setup postponed ("); expect(binding(f).reason).toContain(cause);
      expect(approvals(f)).toBe(started); expect(script(f)).toBe(rootScript);
    },
    installed: async (started: number) => {
      expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
      expect(script(f)).toBe(fullScript); expect(approvals(f)).toBe(started); expect(binding(f).reason).toBeNull();
    } };
}
const notFound = () => Response.json({ error: { code: "not_found" } }, { status: 404 });

const causes: [name: string, code: string, started: number, during: (options: Options) => Answer | void, after: (options: Options) => void][] = [
  ["an operation that cannot be found", "repository_access_missing", 1, () => url => url.includes("/v1/environment-operations/") ? notFound() : undefined, () => {}],
  ["a setup runtime that is gone while the operation runs", "configuration_invalid", 1, options => { options.pending = true; options.runtimeStatus = "missing"; }, options => { options.pending = false; delete options.runtimeStatus; }],
  ["a refused draft change", "catalog_incomplete", 0, () => (_url, init) => init?.method === "PATCH" ? Response.json({}, { status: 422 }) : undefined, () => {}],
  // A draft that is gone is replaced within the attempt, so here every replacement is gone too.
  ["drafts that cannot be found", "environment_missing", 0, () => url => /\/drafts\/draft-fixture(-\d+)?$/.test(url) ? notFound() : undefined, () => {}],
  ["a missing account connection", "github_connector_not_configured", 1, options => { options.missingConnector = true; }, options => { options.missingConnector = false; }],
];
for (const [name, code, started, during, after] of causes) test(`${name} keeps the ready version after three tries, and the approval resumes`, async () => {
  const { f, options, answer, recover, twoTries, keptBecause, installed } = await repairDue();
  const response = during(options); if (response) answer(response);
  await twoTries(code); await keptBecause(code, started);
  // Until the approval resumes nothing is written at the provider; a try that fails again withdraws nothing.
  f.advance(15 * minute - 1); const before = writes(f);
  await keptBecause(code, started); expect(writes(f)).toBe(before);
  f.advance(1); await keptBecause(code, started);
  after(options); recover(); f.advance(15 * minute);
  await installed(1);
}, 30_000);

test("the tries and the postponed approval survive a restart", async () => {
  const { f, options } = await repairDue(); options.missingConnector = true;
  for (const [wait, state] of [[2000, "unavailable"], [4000, "unavailable"], [15 * minute - 1, "ready"], [1, "ready"]] as const) {
    expect(await restart(f)).toMatchObject({ state }); expect(approvals(f)).toBe(1); f.advance(wait);
  }
  options.missingConnector = false;
  expect(await restart(f)).toMatchObject({ state: "ready", environmentId });
  expect(script(f)).toBe(fullScript); expect(approvals(f)).toBe(1);
}, 30_000);

test("three tries far apart keep the ready version too", async () => {
  const { f, options, keptBecause } = await repairDue(); options.missingConnector = true;
  for (let visit = 0; visit < 2; visit++) { expect(await f.prepare()).toMatchObject({ state: "unavailable" }); f.advance(60 * minute); }
  await keptBecause("github_connector_not_configured", 1);
});

test("a ready version that could not be read back after the last try is published on the next visit", async () => {
  const { f, options, answer, recover, twoTries, keptBecause } = await repairDue(); options.missingConnector = true;
  await twoTries("github_connector_not_configured");
  let reads = 0;
  // Every read of the configuration after the operation's is the read-back.
  answer(url => url.includes("/v1/environment-operations/") ? (reads++, undefined) : reads && url.endsWith(`/v1/environment-configs/${environmentId}`) ? Response.json({}, { status: 500 }) : undefined);
  expect(await f.prepare()).toMatchObject({ state: "unavailable" }); expect(reads).toBe(1);
  recover(); f.advance(2000);
  await keptBecause("github_connector_not_configured", 1);
});

// What fails before the provider can be read says nothing about the approval.
const unreadable = {
  "snapshot read": f => { const read = f.backend.dependencies.repositorySetup; f.backend.dependencies.repositorySetup = async () => { throw new Error("provider unavailable"); };
    return () => { f.backend.dependencies.repositorySetup = read; }; },
  "sign-in check": f => { const authenticate = f.backend.dependencies.authenticate; f.backend.dependencies.authenticate = async () => { throw new Error("provider unavailable"); };
    return () => { f.backend.dependencies.authenticate = authenticate; }; },
} satisfies Record<string, (f: ReturnType<typeof fixture>) => () => void>;
/** A postponed approval that resumed and runs again. */
async function resumed() {
  const due = await repairDue(), { f, options, twoTries, keptBecause } = due; options.missingConnector = true;
  await twoTries("github_connector_not_configured"); await keptBecause("github_connector_not_configured", 1);
  Object.assign(options, { missingConnector: false, pending: true }); f.advance(15 * minute);
  expect(await f.prepare()).toMatchObject({ state: "pending" }); f.advance(2000);
  return due;
}
for (const [name, fail] of Object.entries(unreadable)) test(`one failed ${name} during a resumed approval is retried within seconds`, async () => {
  const { f, options, keptBecause, installed } = await resumed(), recover = fail(f);
  expect(await f.prepare()).toMatchObject({ state: "unavailable" });
  expect(binding(f).retryAt - f.input.now()).toBe(2000); f.advance(2000); recover();
  await keptBecause("github_connector_not_configured", 1);
  options.pending = false; await installed(1);
}, 30_000);

test("reads that keep failing during a resumed approval have three tries and the cooldown", async () => {
  const { f } = await resumed(); unreadable["snapshot read"](f);
  for (const wait of [2000, 4000, 15 * minute]) {
    expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("repository_setup_unavailable") });
    expect(binding(f).retryAt - f.input.now()).toBe(wait); f.advance(wait);
  }
}, 30_000);

test("a failed read in place of an approval's third try does not cool the ready version down", async () => {
  const { f, options, twoTries, keptBecause, installed } = await repairDue(); options.missingConnector = true;
  await twoTries("github_connector_not_configured"); const recover = unreadable["snapshot read"](f);
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("repository_setup_unavailable") });
  expect(binding(f).retryAt - f.input.now()).toBe(2000); f.advance(2000); recover();
  // What stopped the approval is named, not the read that failed after it.
  expect(await restart(f)).toMatchObject({ state: "ready", environmentId });
  expect(binding(f).reason).toContain("github_connector_not_configured"); expect(approvals(f)).toBe(1);
  await keptBecause("github_connector_not_configured", 1);
  options.missingConnector = false; f.advance(15 * minute); await installed(1);
}, 30_000);

test("an operator's draft is named while it blocks, and one approval starts once it is gone", async () => {
  const { config, keptBecause, installed } = await repairDue();
  const draft = { id: "draft-fixture", revision: 1, base_version_id: "version-two", install_script: "echo operator-draft\n" };
  Object.assign(config(), { draft, environment_id: "ccarenv_setup" });
  for (let visit = 0; visit < 3; visit++) await keptBecause("Operator draft installScript preserved", 0);
  expect(config().draft).toEqual({ ...draft });
  delete config().draft;
  await installed(1); await installed(1);
}, 30_000);

test("a draft the operator edits before its approval and then discards is replaced by another", async () => {
  const { config, answer, recover, keptBecause, installed } = await repairDue();
  // The edit lands between the draft's creation and the change to its script.
  answer(url => { if (url.endsWith("/drafts/draft-fixture")) (config().draft as Record<string, unknown>).install_script = "echo edited\n"; return undefined; });
  await keptBecause("Operator draft installScript preserved", 0); recover();
  await keptBecause("Operator draft installScript preserved", 0);
  delete config().draft;
  answer(url => url.endsWith("/drafts/draft-fixture") && !config().draft ? notFound() : undefined);
  await installed(1);
}, 30_000);

test("a draft whose creation stays unconfirmed is not created twice", async () => {
  const { f, answer, twoTries, keptBecause } = await repairDue(); let posts = 0;
  answer((url, init) => init?.method === "POST" && url.endsWith("/drafts") ? (posts++, Response.json({}, { status: 500 })) : undefined);
  await twoTries("setup_uncertain");
  for (let visit = 0; visit < 2; visit++) { await keptBecause("setup_uncertain", 0); f.advance(15 * minute); }
  expect(posts).toBe(1);
}, 30_000);

test("a refused draft creation is repeated once access returns", async () => {
  const { f, answer, recover, installed } = await repairDue();
  answer((url, init) => init?.method === "POST" && url.endsWith("/drafts") ? Response.json({}, { status: 403 }) : undefined);
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("access_refused") }); recover(); f.advance(2000);
  await installed(1);
});

test("a preparation stopped before its operation started is ready on the first visit after its window", async () => {
  const { f, answer, recover, keptBecause, installed } = await repairDue();
  const controller = new AbortController(), signal = f.input.signal; f.input.signal = controller.signal;
  answer((_url, init) => { if (init?.method === "PATCH") controller.abort(new Error("stage cancelled")); return undefined; });
  await expect(f.prepare()).rejects.toThrow(); expect(binding(f).state).toBe("approving");
  f.input.signal = signal; recover(); f.advance(11 * minute);
  await keptBecause("setup_deadline_exceeded", 0); f.advance(15 * minute);
  await installed(1);
});

test("a changed script does not wait for the postponed one", async () => {
  const { f, files, answer, recover, twoTries, keptBecause } = await repairDue();
  answer((_url, init) => init?.method === "PATCH" ? Response.json({}, { status: 422 }) : undefined);
  await twoTries("catalog_incomplete"); await keptBecause("catalog_incomplete", 0); recover();
  delete files["web/bun.lock"]; files[".python-version"] = "3.14\n";
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(approvals(f)).toBe(1); expect(script(f)).toBe(deriveRepositorySetup(files).installScript); expect(binding(f).reason).toBeNull();
});

test("an approval interrupted by a selection starts afresh once the selection is cleared", async () => {
  const { f, options, installed } = await repairDue(); options.pending = true;
  expect(await f.prepare()).toMatchObject({ state: "pending" });
  setCodexCloudEnvironmentId(f.input.project, environmentId);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  setCodexCloudEnvironmentId(f.input.project, ""); options.pending = false;
  await installed(2);
});
