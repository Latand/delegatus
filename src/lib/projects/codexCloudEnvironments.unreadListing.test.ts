import { afterEach, expect, test } from "bun:test";
import { approvals, binding, bunRoot, declarationTestContext, declared, environmentId, everything, full, hosted, repository, script, writes } from "./codexCloudEnvironments.declarations.fixture";
import { deriveRepositorySetup } from "./cloudEnvironmentSetup";
import { setCodexCloudEnvironmentId } from "./settings";

const { fixture, cleanup } = declarationTestContext();
afterEach(cleanup);

for (const failure of ["fails", "truncated"] as const) {
  test(`automatic: a listing that ${failure} after it worked starts no approval`, async () => {
    const f = fixture({ installScript: deriveRepositorySetup(bunRoot).installScript, setupFiles: bunRoot });
    const state: Parameters<typeof repository>[1] = { listing: "ok" }; repository(f, state);
    for (const listing of ["ok", failure, "ok", failure] as const) {
      state.listing = listing;
      expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
      expect(script(f)).toBe(full); expect(approvals(f)).toBe(1);
      if (listing === "ok") expect(binding(f).reason).toBeNull();
      else expect(binding(f).reason).toContain("Lockfiles in subdirectories could not be read");
    }
    // "None found" is an answer: the step goes away once.
    Object.assign(state, { listing: "ok", nested: [] });
    expect(await f.prepare()).toMatchObject({ state: "ready" });
    expect(script(f)).not.toContain('(cd "web"'); expect(approvals(f)).toBe(2);
  });

  for (const installed of ["root", "full"] as const) test(`selected: a listing that ${failure} never refuses the ${installed} script`, async () => {
    const f = fixture({ installScript: installed === "full" ? full : deriveRepositorySetup(bunRoot).installScript, setupFiles: bunRoot });
    setCodexCloudEnvironmentId(f.input.project, environmentId);
    const state: Parameters<typeof repository>[1] = { listing: failure }; repository(f, state);
    for (const listing of [failure, "ok", failure, "ok"] as const) {
      state.listing = listing;
      expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    }
    expect(writes(f)).toBe(0);
  });
}

test("a first preparation with an unavailable listing adopts the nested steps already in the environment", async () => {
  const f = fixture({ installScript: full, setupFiles: bunRoot }); repository(f, { listing: "fails" });
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(writes(f)).toBe(0); expect(script(f)).toBe(full);
});

test("a root pin that changes while the listing is unavailable is repaired once and keeps the nested steps", async () => {
  const f = fixture({ installScript: full, setupFiles: bunRoot });
  const state: Parameters<typeof repository>[1] = { listing: "ok" }; repository(f, state);
  expect(await f.prepare()).toMatchObject({ state: "ready" });
  const changed = deriveRepositorySetup({ ...bunRoot, ".bun-version": "1.4.1", "web/bun.lock": "" }).installScript;
  for (const listing of ["fails", "ok"] as const) {
    Object.assign(state, { listing, bun: "1.4.1" });
    expect(await f.prepare()).toMatchObject({ state: "ready" });
    expect(script(f)).toBe(changed); expect(approvals(f)).toBe(1);
  }
});

for (const create of [false, true]) test(`a listing that fails during a pending ${create ? "creation" : "repair"} keeps its one approval`, async () => {
  const options = { create, pending: true, setupFiles: bunRoot, ...(create ? {} : { installScript: deriveRepositorySetup(bunRoot).installScript }) };
  const f = fixture(options);
  const state: Parameters<typeof repository>[1] = { listing: "ok" }; repository(f, state);
  expect(await f.prepare()).toMatchObject({ state: "pending" });
  state.listing = "fails"; f.advance(2001);
  expect(await f.prepare()).toMatchObject({ state: "pending" });
  options.pending = false; f.advance(2001);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  state.listing = "ok";
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(script(f)).toBe(full); expect(approvals(f)).toBe(1);
});

test("a repair interrupted before its draft holds the script still approves the full script during an outage", async () => {
  const f = fixture({ setupFiles: bunRoot, installScript: deriveRepositorySetup(bunRoot).installScript });
  const state: Parameters<typeof hosted>[1] = { files: bunRoot }; hosted(f, state);
  expect(await f.prepare()).toMatchObject({ state: "ready" });
  const fetch = f.backend.dependencies.fetch; let refuse = true;
  f.backend.dependencies.fetch = async (url, init) => refuse && init?.method === "PATCH" ? Response.json({}, { status: 500 }) : fetch(url, init);
  state.files = everything;
  expect(await f.prepare()).toMatchObject({ state: "unavailable" });
  refuse = false; state.broken = "listing"; f.advance(2001);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(script(f)).toBe(deriveRepositorySetup(everything).installScript); expect(approvals(f)).toBe(1);
});

for (const broken of ["directory", "python", "rust"] as const) test(`a repository whose only setup could not be read (${broken}) is retried, not refused for having none`, async () => {
  const name = declared[broken], files = { [name]: everything[name]! };
  const f = fixture({ installScript: deriveRepositorySetup(files).installScript, setupFiles: files });
  const state: Parameters<typeof hosted>[1] = { files, broken }; hosted(f, state);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  f.backend.configs.get(environmentId)!.install_script = "";
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(script(f)).toBe(deriveRepositorySetup(files).installScript);
  const fresh = fixture({ create: true, setupFiles: files }); hosted(fresh, state);
  expect(await fresh.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("repository_setup_unavailable") });
  expect(writes(fresh)).toBe(0);
  state.broken = undefined; fresh.advance(2001);
  expect(await fresh.prepare()).toMatchObject({ state: "ready" });
});
