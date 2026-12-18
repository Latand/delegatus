import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cloneFileCallBudgetMs } from "./cloneToolBudget";
import { cloneUploadTiming } from "./cloneSend";
import { DOCUMENT_MAX_BYTES } from "@/lib/telegram/bot/contracts";
import { clonePairing } from "./clone.fixture";
import { externalRelayFile, writeRelayFile } from "./store";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "clone-tool-budget-")), prior = process.env.LLV_STATE_DIR;
afterAll(() => { if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior; fs.rmSync(root, { recursive: true, force: true }); });
test("file waiting extends only for an active advertised pairing and never creates settings", () => {
  process.env.LLV_STATE_DIR = root;
  const file = externalRelayFile("relays"), relay = clonePairing("https://example.invalid");
  expect(cloneFileCallBudgetMs()).toBeNull(); expect(fs.existsSync(file)).toBe(false);
  const save = () => writeRelayFile(file, { v: 1, installId: "fixture-install", label: "Fixture", relays: [relay], pending: [] });
  save(); expect(cloneFileCallBudgetMs()).toBeNull();
  relay.features = ["clone_send_methods"]; save(); expect(cloneFileCallBudgetMs()).toBe(480000);
  relay.paused = true; save(); expect(cloneFileCallBudgetMs()).toBeNull();
  fs.writeFileSync(file, "invalid"); expect(cloneFileCallBudgetMs()).toBeNull();
});

test("both upload attempts of the largest file fit inside the file tool budget with room for the answer", () => {
  process.env.LLV_STATE_DIR = path.join(root, "largest");
  const relay = clonePairing("https://example.invalid");
  relay.features = ["clone_send_methods"];
  writeRelayFile(externalRelayFile("relays"), { v: 1, installId: "fixture-install", label: "Fixture", relays: [relay], pending: [] });
  const budget = cloneFileCallBudgetMs()!;
  // The largest file plus the multipart framing and its 64 KiB message part.
  for (const bytes of [8_060_000, DOCUMENT_MAX_BYTES + 70_000]) {
    const { attemptMs, totalMs } = cloneUploadTiming(bytes);
    // One attempt covers Relay's 120 s file claim and the body at 700 kB/s.
    expect(attemptMs).toBeGreaterThanOrEqual(120_000 + bytes / 700);
    expect(totalMs).toBe(attemptMs * 2);
    // The Viewer control hop and the MCP answer keep at least a minute.
    expect(budget - totalMs).toBeGreaterThanOrEqual(60_000);
  }
  expect(cloneUploadTiming(null)).toEqual({ attemptMs: 20_000, totalMs: 25_000 });
});
