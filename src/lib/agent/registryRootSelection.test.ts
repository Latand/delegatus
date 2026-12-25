import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { liveRootSession } from "@/lib/root/adopt";
import { normalizeRegistry } from "./registry";
import { SqliteAgentRegistryStore } from "./sqliteRegistryStore";

test("root selection keeps configured precedence and stable ties with archived conversations", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "root-index-"));
  const at = "2026-10-12T10:00:00.000Z";
  const conversations = Object.fromEntries(Array.from({ length: 60 }, (_, i) => {
    const id = "conversation_entry" + i;
    const generation = {
      id: "session" + i, path: "/sessions/" + i, createdAt: at,
      launchProfile: { ...emptyLaunchProfile(), role: i === 6 || i === 15 ? "root" : "worker" },
    };
    return [id, { id, createdAt: at, updatedAt: at, engine: "codex", generations: [generation] }];
  }));
  const initialSnapshot = normalizeRegistry({ version: 2, entries: {}, receipts: {}, conversations });
  let rows = 0;
  const store = new SqliteAgentRegistryStore(path.join(dir, "registry.sqlite"), {
    initialSnapshot, normalize: normalizeRegistry,
    onRowPayloadRead(collection, count) { if (collection === "conversations") rows += count; },
  });
  try {
    await store.prepareRecoveryIndexes();
    expect(store.archiveInactive(100)).toBeGreaterThan(0);
    for (const configuredRootId of ["conversation_entry3", "conversation_missing", null]) {
      rows = 0;
      const source = store.readRootSource(configuredRootId, value => value);
      expect(liveRootSession(source)).toEqual(liveRootSession({
        configuredRootId, conversations: Object.values(initialSnapshot.conversations),
      }));
      expect(source.conversations.map(row => row.id)).toEqual([
        configuredRootId === "conversation_entry3" ? configuredRootId : "conversation_entry15",
      ]);
      expect(rows).toBeLessThanOrEqual(2);
    }
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
