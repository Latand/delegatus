import { afterEach, expect, test } from "bun:test";
import { binding, bunRoot, damage, declarationTestContext, environmentId, everything, hosted, script, writes, type Fixture } from "./codexCloudEnvironments.declarations.fixture";
import { deriveRepositorySetup, unavailable } from "./cloudEnvironmentSetup";
import { setCodexCloudEnvironmentId } from "./settings";

const { fixture, cleanup } = declarationTestContext();
afterEach(cleanup);

const extraFiles = { "web/bun.lock": "nested", ".delegatus/apt-packages": "packages", ".python-version": "python", "rust-toolchain.toml": "rust" } as const;
test("every way a response can be damaged is a failed read of whichever declaration it concerns", async () => {
  const complete = deriveRepositorySetup(everything).installScript;
  for (const how of Object.keys(damage)) for (const [file, kind] of Object.entries(extraFiles)) {
    if (kind === "nested" && ["invalid Base64", "content cut short"].includes(how)) continue; // its body is never read
    const reader = { backend: { dependencies: {} } } as unknown as Fixture; hosted(reader, { files: everything, damaged: { how, file } });
    const files = await reader.backend.dependencies.repositorySetup!("sample/project", "main", () => {});
    expect(files, `${how}: ${file}`).toHaveProperty([unavailable[kind]]);
    expect(deriveRepositorySetup(files, complete).installScript, `${how}: ${file}`).toBe(complete);
  }
});
for (const selected of [false, true]) for (const [how, file] of [["an entry without its mode", "web/bun.lock"], ["an entry without its mode", ".python-version"], ["invalid Base64", ".python-version"], ["content cut short", ".python-version"]] as const)
  test(`${selected ? "selected" : "automatic"}: ${how} for ${file} keeps the ready script`, async () => {
    const complete = deriveRepositorySetup(everything).installScript, f = fixture({ installScript: complete, setupFiles: bunRoot });
    if (selected) setCodexCloudEnvironmentId(f.input.project, environmentId);
    const state: Parameters<typeof hosted>[1] = { files: everything }; hosted(f, state);
    for (const damaged of [{ how, file }, undefined, { how, file }]) {
      state.damaged = damaged;
      expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
      expect(script(f)).toBe(complete); expect(writes(f)).toBe(0);
      if (damaged) expect(binding(f).reason).toContain("could not be read"); else expect(binding(f).reason).toBeNull();
    }
  });
