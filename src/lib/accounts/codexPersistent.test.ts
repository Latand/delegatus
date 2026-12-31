import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountsWithoutPersistent, persistentRefusal } from "./codexPersistent";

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
