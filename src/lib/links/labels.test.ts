import { afterAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-link-labels-"));
const previous = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = root;
const { labelHolder, labelKey, labelRefusalText, settleLabel } = await import("./labels");
const { atomicWrite, readGrants, readPeers, writeGrants, writePeers } = await import("./state");
const { refreshGrantLabel, refreshPeerLabel } = await import("./protocol");

const id = (head: string) => `${head}-0000-4000-8000-000000000000`;
const SELF = id("aaaaaaaa"), PEER = id("bbbbbbbb"), OTHER = id("cccccccc");
const peer = (install: string, label: string) => ({ id: install, install, label, url: "http://127.0.0.1:1", token: "t", grantId: randomUUID(),
  store: randomUUID(), state: "active" as const, lastCall: null, error: null });
const grant = (install: string, label: string) => ({ id: install, install, label, hash: "fixture", scopes: ["board:sync" as const], created: 1,
  lastUsed: null, requests: 0, movedAt: null, flushedAt: null });

beforeEach(() => {
  atomicWrite(path.join(root, "links/self.json"), { v: 1, installId: SELF, label: "depot", publicUrl: null, check: null });
  writePeers({ v: 1, peers: [peer(PEER, "Harbor")] });
  writeGrants({ v: 1, codes: [], grants: [grant(OTHER, "Quarry")] });
});
afterAll(() => {
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

test("labels compare without letter case, surrounding or repeated spaces", () => {
  expect(labelKey("  Main \t Depot ")).toBe(labelKey("main depot"));
  expect(labelKey("ДЕПО")).toBe(labelKey("депо"));
  expect(labelKey("depot 1")).not.toBe(labelKey("depot 2"));
});

test("a clash names the other machine: this one, a peer or a grant, never the machine itself", () => {
  expect(labelHolder(" DEPOT ", PEER)).toBe("depot (aaaaaaaa)");
  expect(labelHolder("harbor", OTHER)).toBe("Harbor (bbbbbbbb)");
  expect(labelHolder("quarry", null)).toBe("Quarry (cccccccc)");
  expect(labelHolder("HARBOR", PEER)).toBeNull();
  expect(labelHolder("Lighthouse", PEER)).toBeNull();
  expect(labelHolder("  ", PEER)).toBeNull();
  // A revoked link keeps its row and gives its name up.
  writePeers({ v: 1, peers: [{ ...peer(PEER, "Harbor"), state: "revoked" }] });
  expect(labelHolder("harbor", OTHER)).toBeNull();
  expect(labelRefusalText("label-taken", "depot (aaaaaaaa)")).toContain("depot (aaaaaaaa)");
  expect(labelRefusalText("unreachable", undefined)).toBeNull();
});

test("a sync takes the peer's own name, and around a clash keeps a distinct label or adds the short id", () => {
  const row = (label: string) => ({ install: PEER, label });
  expect(settleLabel(row("Harbor"), "Lighthouse")).toEqual({ label: "Lighthouse" });
  expect(settleLabel(row("Harbor"), "Harbor")).toBeNull();
  const kept = settleLabel(row("Harbor"), "DEPOT");
  expect(kept).toEqual({ label: "Harbor", labelClash: { reported: "DEPOT", holder: "depot (aaaaaaaa)" } });
  expect(settleLabel({ install: PEER, ...kept! }, "DEPOT")).toBeNull();
  const suffixed = settleLabel(row("Depot"), "Depot");
  expect(suffixed).toMatchObject({ label: "Depot (bbbbbbbb)" });
  expect(settleLabel({ install: PEER, ...suffixed! }, "Depot")).toBeNull();
  // A name crosses once, so the refused one is taken as soon as it is free.
  writeGrants({ v: 1, codes: [], grants: [] });
  expect(settleLabel({ install: PEER, label: "Harbor", labelClash: { reported: "Quarry", holder: "Quarry (cccccccc)" } }, undefined)).toEqual({ label: "Quarry" });
  // The clash ends with the peer's new name.
  expect(settleLabel({ install: PEER, ...suffixed! }, "Lighthouse")).toEqual({ label: "Lighthouse" });
  expect(settleLabel(row("x"), "n".repeat(300))!.label).toHaveLength(100);
});

test("a peer that reports nothing usable keeps its label, and an old clash still ends", () => {
  for (const reported of [undefined, 7, "", " \n ", "x".repeat(401)]) {
    expect(settleLabel({ install: PEER, label: "Harbor" }, reported)).toBeNull();
    const healed = settleLabel({ install: PEER, label: "Depot" }, reported);
    expect(healed).toEqual({ label: "Depot (bbbbbbbb)", labelClash: { reported: "Depot", holder: "depot (aaaaaaaa)" } });
    expect(settleLabel({ install: PEER, ...healed! }, reported)).toBeNull();
  }
});

test("both sides of a link store the settled label and write nothing when it stands", () => {
  const files = ["peers", "grants"].map((name) => path.join(root, `links/${name}.json`));
  refreshPeerLabel(PEER, "Lighthouse");
  refreshGrantLabel(OTHER, "LIGHTHOUSE");
  expect(readPeers().peers[0]).toMatchObject({ label: "Lighthouse" });
  expect(readGrants().grants[0]).toMatchObject({ label: "Quarry", labelClash: { reported: "LIGHTHOUSE", holder: "Lighthouse (bbbbbbbb)" } });
  const inodes = files.map((file) => fs.statSync(file).ino);
  refreshPeerLabel(PEER, "Lighthouse");
  refreshGrantLabel(OTHER, "LIGHTHOUSE");
  expect(files.map((file) => fs.statSync(file).ino)).toEqual(inodes);
  refreshGrantLabel(OTHER, "Mill");
  expect(readGrants().grants[0]!.label).toBe("Mill");
  expect(readGrants().grants[0]).not.toHaveProperty("labelClash");
});
