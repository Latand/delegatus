import { afterEach, expect, test } from "bun:test";
import { approvals, binding, bunRoot, declarationTestContext, declared, environmentId, everything, hosted, script, without, writes, type Broken } from "./codexCloudEnvironments.declarations.fixture";
import { deriveRepositorySetup } from "./cloudEnvironmentSetup";
import { setCodexCloudEnvironmentId } from "./settings";

const { fixture, cleanup } = declarationTestContext();
afterEach(cleanup);

for (const broken of Object.keys(declared) as Broken[]) {
  for (const selected of [false, true]) test(`${selected ? "selected" : "automatic"}: a failed read (${broken}) keeps the ready script until a complete read removes the step`, async () => {
    const complete = deriveRepositorySetup(everything).installScript;
    const f = fixture({ installScript: complete, setupFiles: bunRoot });
    if (selected) setCodexCloudEnvironmentId(f.input.project, environmentId);
    const state: Parameters<typeof hosted>[1] = { files: everything }; hosted(f, state);
    // The first preparation already meets the outage.
    for (const next of [broken, undefined, broken] as const) {
      state.broken = next;
      expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
      expect(script(f)).toBe(complete); expect(writes(f)).toBe(0);
      if (next) expect(binding(f).reason).toContain("could not be read"); else expect(binding(f).reason).toBeNull();
    }
    Object.assign(state, { files: without(declared[broken]), broken: undefined });
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    expect(approvals(f)).toBe(selected ? 0 : 1);
    if (!selected) expect(script(f)).toBe(deriveRepositorySetup(state.files).installScript);
  });

  test(`automatic: a failed read (${broken}) follows the script the provider runs now, not an older saved one`, async () => {
    const f = fixture({ installScript: deriveRepositorySetup(without(declared[broken])).installScript, setupFiles: bunRoot });
    const state: Parameters<typeof hosted>[1] = { files: without(declared[broken]) }; hosted(f, state);
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    const current = deriveRepositorySetup(everything).installScript;
    f.backend.configs.get(environmentId)!.install_script = current;
    Object.assign(state, { files: everything, broken });
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    expect(script(f)).toBe(current); expect(writes(f)).toBe(0);
  });

  test(`a failed read (${broken}) during a pending repair keeps the script under approval`, async () => {
    const options = { pending: true, setupFiles: bunRoot, installScript: deriveRepositorySetup(bunRoot).installScript };
    const f = fixture(options);
    const state: Parameters<typeof hosted>[1] = { files: everything }; hosted(f, state);
    expect(await f.prepare()).toMatchObject({ state: "pending" });
    state.broken = broken; options.pending = false; f.advance(2001);
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    expect(script(f)).toBe(deriveRepositorySetup(everything).installScript); expect(approvals(f)).toBe(1);
  });
}
