import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { codexCliVersion, readCodexCliVersion, setCodexCliVersionForTest, versionHasPersistent } from "./codexCliPersistent";
import { accountsWithoutPersistent, launchPersistentRefusal, persistentRefusal, usableCodexCatalog } from "./codexPersistent";

let restoreCli: () => void;
beforeEach(() => { restoreCli = setCodexCliVersionForTest("0.180.0"); });
afterEach(() => restoreCli());

test("each account's own catalog decides, and a refusal names the model and no account", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-persistent-catalog-"));
  try {
    const account = (id: string, models: unknown) => {
      const home = path.join(root, id);
      fs.mkdirSync(home);
      if (models) fs.writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({ models }));
      return { id, home };
    };
    const row = (...efforts: string[]) => [{ slug: "gpt-6.3-astra", supported_reasoning_levels: efforts.map(effort => ({ effort })) }];
    const lists = account("account-lists", row("low", "ultra", "persistent"));
    const older = account("account-older", row("low", "ultra"));
    const unread = account("account-unread", null);
    const model = "gpt-6.3-astra";
    expect(accountsWithoutPersistent([lists, older, unread], model)).toEqual([older.id, unread.id]);
    expect(persistentRefusal([older, lists], "codex", model, "persistent")).toBeNull();
    expect(persistentRefusal([older], "codex", model, "ultra")).toBeNull();
    for (const accounts of [[older], [unread], [older, unread], []]) {
      const refusal = persistentRefusal(accounts, "codex", model, "persistent");
      expect(refusal).toContain(model);
      expect(refusal).not.toContain("account-");
    }
    expect(persistentRefusal([lists], "codex", "gpt-6.2-sol", "persistent")).toContain("gpt-6.2-sol");
    expect(persistentRefusal([lists], "claude", "opus", "persistent")).toContain("opus");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("the CLI that will run decides beside the catalog, whichever of the two is older", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "llv-persistent-cli-"));
  const model = "gpt-6.3-astra";
  const catalog = (...efforts: string[]) => fs.writeFileSync(path.join(home, "models_cache.json"),
    JSON.stringify({ models: [{ slug: model, supported_reasoning_levels: efforts.map(effort => ({ effort })) }] }));
  const cli = (version: string) => { restoreCli(); restoreCli = setCodexCliVersionForTest(version); };
  const refusal = () => persistentRefusal([{ id: "one", home }], "codex", model, "persistent");
  const offered = () => usableCodexCatalog(home)[0]!.efforts;
  try {
    // A newer CLI wrote the catalog, and then an older one was installed.
    catalog("high", "ultra", "persistent", "a longer advertising row");
    cli("0.176.9");
    expect(accountsWithoutPersistent([{ id: "one", home }], model)).toEqual(["one"]);
    expect(refusal()).toContain(model);
    expect(refusal()).toContain("0.176.9");
    expect(offered()).not.toContain("persistent");
    expect(offered()).toContain("ultra");
    // The reverse: the CLI has the mode and the account's catalog does not list it.
    catalog("high", "ultra");
    cli("0.180.0");
    expect(refusal()).toContain("catalog");
    expect(offered()).not.toContain("persistent");
    // The pair that works.
    catalog("high", "persistent");
    expect(refusal()).toBeNull();
    expect(offered()).toContain("persistent");
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("a launch asks the executable again; an unreadable version has no persistent mode", async () => {
  let version: string | null = "0.177.0";
  restoreCli();
  restoreCli = setCodexCliVersionForTest(() => version);
  expect(await readCodexCliVersion()).toBe("0.177.0");
  version = "0.170.0";
  expect(await readCodexCliVersion()).toBe("0.177.0");
  expect(await readCodexCliVersion({ fresh: true })).toBe("0.170.0");
  expect(codexCliVersion()).toBe("0.170.0");
  version = null;
  expect(versionHasPersistent(await readCodexCliVersion({ fresh: true }))).toBeFalse();
  for (const [value, has] of [["0.176.9", false], ["0.177.0", true], ["0.177.1", true], ["0.180.0", true], ["1.0.0", true], ["unknown", false]] as const) expect(versionHasPersistent(value)).toBe(has);
});

test.skipIf(process.platform === "win32")("a slow executable is asked once for everybody and holds up nothing else", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-persistent-slow-"));
  const binary = path.join(root, "codex"), asked = path.join(root, "asked");
  fs.writeFileSync(binary, `#!/bin/sh\necho x >> "${asked}"\nsleep 1\necho "codex-cli 0.180.0"\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(root, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-6.3-astra", supported_reasoning_levels: [{ effort: "persistent" }] }] }));
  const account = { id: "one", home: root };
  restoreCli();
  restoreCli = setCodexCliVersionForTest(null);
  try {
    // Never asked: a choice is left to the launch, and a command is not built on a guess.
    expect(codexCliVersion({ binary })).toBeUndefined();
    expect(persistentRefusal([account], "codex", "gpt-6.3-astra", "persistent", { binary })).toBeNull();
    expect(persistentRefusal([account], "codex", "gpt-6.3-astra", "persistent", { binary, known: true })).toContain("gpt-6.3-astra");
    const launches = Promise.all([1, 2, 3].map(() => launchPersistentRefusal([account], "codex", "gpt-6.3-astra", "persistent", binary)));
    // A stop or a steer that arrives meanwhile is a turn of this loop.
    let longest = 0, settled = false;
    void launches.then(() => { settled = true; });
    for (let last = performance.now(); !settled;) {
      await new Promise(resolve => setTimeout(resolve, 10));
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }
    expect(await launches).toEqual([null, null, null]);
    expect(longest).toBeLessThan(500);
    expect(fs.readFileSync(asked, "utf8").trim().split("\n")).toHaveLength(1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
