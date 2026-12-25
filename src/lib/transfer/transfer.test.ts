import { seedForgeCommitAccount } from "@/test-helpers/forgeCommitAccount";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { Database } from "bun:sqlite";

import * as roleStore from "@/lib/memory/roleStore";
import { leaveSeatLessons, roleMemoryCollection } from "@/lib/memory/roleStore";
import { readRoleMemoryPanel, type PanelVersion } from "@/lib/memory/rolePanel";
import type { RoleMemoryRule } from "@/lib/memory/roleTypes";
import { ruleFactsDatabase } from "@/lib/memory/roleViewSource";
import type { PanelChangeEntry } from "@/lib/memory/ruleChanges";
import { closeStateWriterConnections, initializeStateCollections } from "@/lib/state/sqliteStateStore";
import { readOperatorSettings, updateOperatorSettings } from "@/lib/operator/settings";
import { importCollection } from "@/lib/memory/importStore";
import { loadRoleDefinitions, loadRoleRegistrySnapshot, saveRoleMapping } from "@/lib/roles/store";
import { memorySource } from "@/lib/memory/source";
import { bridgeReportsEnabled, mergeOnReviewEnabled, setBridgeReports, setMergeOnReview } from "@/lib/projects/settings";
import { ensureLegacyCollectionsImported } from "@/lib/state/legacyCollections";

import { decodeBundle, encodeBundle } from "./bundle";
import { exportTransferBundle, TransferSecretError } from "./exporter";
import { applyTransferImport, previewTransferImport, readImportRecords, readTransferReport, TransferImportError } from "./importer";
import type { BundleProject } from "./types";
import { engineMemoryNotImported, type TransferWorkerResponse } from "./workerProtocol";
import { installEnv, makeInstall, MOVED_FROM, NOW, readInstall, RELAY_CREDENTIAL, REPOSITORY, SECRET_SHAPED_VALUE, seedSource, treeDigest, within, type Install } from "./transfer.fixture";

/* The round trip between two isolated installs (docs/design/install-memory-transfer.md
   §7 slice 1): export from one, dry run and apply on the other, then every
   store's own reader on the target agrees with the source. Runs in one
   process, so `--preload ./src/lib/state/minimumSqlite.preload.ts` runs the
   whole path on the minimum macOS SQLite. */

let parent: string;
let source: Install;
let seeded: Awaited<ReturnType<typeof seedSource>>;
let bundle: Buffer;

const exportFrom = (install: Install, options: Parameters<typeof exportTransferBundle>[0] = {}) => within(install, async () => {
  const { projectAliasSnapshot, recordedProjectRemotes } = await import("@/lib/projects/aliases");
  const aliases = projectAliasSnapshot();
  return exportTransferBundle({
    now: new Date(NOW), exportId: "export-1", product: "test",
    env: { LLV_LANG: "uk", LLV_TOKEN: "access-key-value-never-exported", DELEGATUS_AGENT_CPU: "2-5", LLV_STATE_OWNER: "viewer", PATH: "/bin" },
    projects: { aliases: aliases.aliases, displayNames: aliases.displayNames, remotes: recordedProjectRemotes() },
    engineMemoryNotImported: async () => ({ code: "engine_memory_not_imported" as const, files: 3 }),
    ...options,
  });
});

async function freshTarget(name: string): Promise<Install> {
  const target = makeInstall(parent, name);
  fs.mkdirSync(path.join(target.root, "work", "beta-here"), { recursive: true });
  await within(target, () => ensureLegacyCollectionsImported(() => {}));
  return target;
}

const mappingFor = (target: Install) => ({ [seeded.folderKey]: path.join(target.root, "work", "beta-here") });

/** One transfer step in a worker process of its own: what a restarted Viewer reads. */
async function inWorker(install: Install, request: unknown): Promise<TransferWorkerResponse | null> {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "transfer.worker.ts")], {
    env: { ...process.env, ...installEnv(install), HOME: install.home, NODE_ENV: "test" }, stdin: "pipe", stdout: "pipe", stderr: "inherit",
  });
  child.stdin.write(JSON.stringify(request));
  child.stdin.end();
  const [, text] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  const line = text.trim().split("\n").at(-1);
  return line ? JSON.parse(line) as TransferWorkerResponse : null;
}

beforeAll(async () => {
  parent = fs.mkdtempSync(path.join(os.tmpdir(), "transfer-roundtrip-"));
  source = makeInstall(parent, "source");
  seeded = await seedSource(source);
  bundle = (await exportFrom(source)).bytes;
}, 120_000);

afterAll(() => { fs.rmSync(parent, { recursive: true, force: true }); });

describe("export", () => {
  test("carries the chosen sections with canonical project keys and no credential", async () => {
    const decoded = await decodeBundle(bundle);
    expect(decoded.header.sections.map(section => section.name)).toEqual([
      "memory.role", "memory.profile", "memory.settings", "memory.calls", "settings.seat", "settings.roles", "settings.limits",
      "settings.projects", "settings.operator", "settings.voice", "settings.forge", "settings.relay", "settings.telegram",
    ]);
    const plain = zlib.gunzipSync(bundle).toString("utf8");
    expect(plain).not.toContain(MOVED_FROM);
    expect(plain).not.toContain(RELAY_CREDENTIAL);
    expect(plain).not.toContain("access-key-value-never-exported");
    expect(plain).not.toContain(source.root);
    expect(decoded.records.some(record => record.k.startsWith("rows:role_memory|q:"))).toBe(false);
    const projects: BundleProject[] = [
      { key: seeded.folderKey, kind: "folder", displayName: "beta" },
      { key: REPOSITORY, kind: "repository", displayName: "alpha", remote: "forge.example.test/owner/alpha" },
    ];
    expect(decoded.header.projects).toEqual(projects.sort((a, b) => a.key.localeCompare(b.key)));
    expect(decoded.header.environment).toEqual([{ name: "LLV_AGENT_CPU", value: "2-5" }, { name: "LLV_LANG", value: "uk" }, { name: "LLV_TOKEN" }]);
    expect(decoded.header.notices).toEqual([{ code: "engine_memory_not_imported", files: 3 }]);
    const role = decoded.header.sections.find(section => section.name === "memory.role")!;
    expect(Object.keys(role.summary.scopes as object)).toContain("machine");
  });

  test("stops on a lesson that holds a secret-shaped string and names its section and key", async () => {
    const other = makeInstall(parent, "secret-source");
    const seededSecret = await seedSource(other, { secretLesson: true });
    const failure = await exportFrom(other).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(TransferSecretError);
    expect((failure as TransferSecretError).section).toBe("memory.role");
    expect((failure as TransferSecretError).key).toBe(`r:${seededSecret.ruleIds.at(-1)}`);
    expect((failure as Error).message).not.toContain(SECRET_SHAPED_VALUE);
    // Leaving the section out exports the rest.
    expect((await exportFrom(other, { sections: ["settings.operator"] })).sections).toEqual([{ name: "settings.operator", records: 4 }]);
  }, 60_000);

  test("names engine memory never imported, and after the switch to Delegatus memory the files added since; carries neither", async () => {
    const other = makeInstall(parent, "engine-memory");
    await within(other, () => ensureLegacyCollectionsImported(() => {}));
    const memories = path.join(other.home, ".codex", "memories");
    fs.mkdirSync(memories, { recursive: true });
    const summary = "A summary the import took in.\n";
    fs.writeFileSync(path.join(memories, "memory_summary.md"), summary);
    // Never switched: every engine memory file is outside Delegatus memory.
    expect(await within(other, () => engineMemoryNotImported())).toEqual({ code: "engine_memory_not_imported", files: 1 });

    // Switched and settled: the import's manifest holds the summary's bytes, so nothing is missing.
    const importId = "import_transfer-test";
    const backup = path.join(other.state, "backups", "engine-memory", importId);
    fs.mkdirSync(backup, { recursive: true });
    const sha256 = crypto.createHash("sha256").update(summary).digest("hex");
    fs.writeFileSync(path.join(backup, "manifest.json"), JSON.stringify({ schemaVersion: 1, importId, createdAt: NOW, files: [
      { file: ".codex/memories/memory_summary.md", copy: "stores/x/memory_summary.md", engine: "codex", kind: "codex_summary", size: summary.length, modifiedAt: NOW, sha256, home: path.join(other.home, ".codex"), project: null, loadedAtStart: true },
    ] }));
    await within(other, () => importCollection(true)!.boundedPatch(2, tx => tx.put({ kind: "import", id: importId, state: "ready", at: NOW, previous: null, backup, files: 1, candidates: 0, parts: 0 } as never)));
    fs.writeFileSync(path.join(other.state, "memory-source.json"), JSON.stringify({ schemaVersion: 1, source: "delegatus", phase: "active", changedAt: NOW, importId, importStartedAt: NOW, flippedAt: NOW, drainedAt: NOW }));
    expect(await within(other, () => engineMemoryNotImported())).toBeNull();

    // An engine writes a new memory file after the switch: it is named, with the action that imports it.
    const later = "A note an engine wrote after the switch.\n";
    fs.writeFileSync(path.join(memories, "MEMORY.md"), later);
    expect(await within(other, () => engineMemoryNotImported())).toEqual({ code: "engine_memory_not_imported", files: 1, since: "import" });
    const exported = await exportFrom(other, { sections: ["memory.settings"], exportId: "engine-memory", engineMemoryNotImported });
    const decoded = await decodeBundle(exported.bytes);
    expect(decoded.header.notices).toEqual([{ code: "engine_memory_not_imported", files: 1, since: "import" }]);
    const plain = zlib.gunzipSync(exported.bytes).toString("utf8");
    expect(plain).not.toContain(later.trim());
    expect(plain).not.toContain(summary.trim());
  }, 60_000);
});

test("install transfer carries the attribution preference and keeps the forge account local", async () => {
  const from = await freshTarget("commit-attribution-source");
  const to = await freshTarget("commit-attribution-target");
  await within(from, () => updateOperatorSettings({ commitAttribution: false }, NOW));
  seedForgeCommitAccount(from.state);
  const { bytes } = await exportFrom(from, { sections: ["settings.operator"] });
  const plan = await within(to, () => previewTransferImport(bytes));
  await within(to, () => applyTransferImport({ bundleSha256: plan.bundleSha256, revisions: plan.revisions }));
  expect(await within(to, () => readOperatorSettings().commitAttribution)).toEqual({ value: false, changedAt: NOW });
  expect(fs.existsSync(path.join(to.state, "forge-commit-account.json"))).toBe(false);
});

describe("round trip into an empty install", () => {
  test("dry run counts every record and writes nothing; apply makes the target read like the source", async () => {
    const target = await freshTarget("empty-target");
    const before = treeDigest(target.root);
    const plan = await within(target, () => previewTransferImport(bundle, { mappings: mappingFor(target) }));
    // The dry run writes only the staged bundle.
    expect(Object.keys(treeDigest(target.root)).filter(file => !(file in before))).toEqual([expect.stringMatching(/transfer\/staged\/[0-9a-f]{64}\.dlgt$/)]);
    for (const section of plan.sections) expect(section.new + section.same + section.conflict + section.skipped).toBe(section.records);
    expect(plan.sections.flatMap(section => section.conflicts)).toEqual([]);
    // Read once and never handed to an asymmetric matcher, which can rewrite the fields it matched.
    const mappedFolder = { ...plan.projects.find(project => project.key === seeded.folderKey)! };
    expect(mappedFolder.state).toBe("mapped");
    expect(mappedFolder.target).toMatch(/^dir-[0-9a-f]{32}$/);
    expect(mappedFolder.target).not.toBe(seeded.folderKey);
    expect(plan.redo.map(item => item.code)).toEqual(expect.arrayContaining(["api_keys", "relay_pairing", "subscription_consent", "machine_worker_limit", "environment", "forge_app_credential"]));

    const { report } = await within(target, () => applyTransferImport({ bundleSha256: plan.bundleSha256, revisions: plan.revisions, mappings: mappingFor(target) }));
    expect(report.complete).toBe(true);
    expect(report.sections.every(section => section.balanced)).toBe(true);
    expect(report.scopes.length).toBeGreaterThanOrEqual(4);
    for (const scope of report.scopes) expect(scope.target).toEqual(scope.source);

    const targetFolderKey = mappedFolder.target!;
    const sourceView = await readInstall(source, seeded);
    const targetView = await readInstall(target, seeded);
    const folderScopes = (view: typeof sourceView, key: string) => Object.fromEntries(Object.entries(view.scopes).map(([scope, figures]) => [scope.replace(key, "FOLDER"), figures]));
    expect(folderScopes(targetView, targetFolderKey)).toEqual(folderScopes(sourceView, seeded.folderKey));
    expect(targetView.rules).toBe(sourceView.rules);
    expect(targetView.requests).toBe(0);
    expect(targetView.folderCanonical).toBe(targetFolderKey);
    expect(targetView.curationLastAt).toBe(NOW);
    expect(targetView.profile).toBe("model-a");
    expect(targetView.shared).toBe(true);
    expect(targetView.seat).toBe("Watch the merge queue.");
    expect(targetView.workerLimits.projects[REPOSITORY]?.value).toBe(5);
    expect(targetView.workerLimits.machine).toBeNull();
    expect(targetView.mergeOnReview).toBe(true);
    expect(targetView.manual).toEqual([{ project: targetFolderKey, displayName: "beta" }]);
    expect(targetView.operator.locale?.value).toBe("uk");
    expect(targetView.operator.timeZone?.value).toBe("Europe/Kyiv");
    expect(targetView.memoryCap).toBe(3);
    expect(targetView.tts).toBe("elevenlabs");
    expect(targetView.transcribe).toBe("soniox");
    expect(targetView.forge).toEqual(["owner/alpha"]);
    // Charges stay with the source; the subscription consent is confirmed here.
    const companion = JSON.parse(fs.readFileSync(path.join(target.state, "voice-companion.json"), "utf8"));
    expect(companion.settings).toEqual({ enabled: true, monthlyCapUsd: 12, backend: "codex", callMemory: true });
    expect(companion.charges).toEqual({});
    expect(fs.existsSync(path.join(target.state, "subscription-api-consent.json"))).toBe(false);
    // Machine-scope rules arrive uncurated, first for the next curation pass (Q2).
    const machine = await within(target, async () => (await import("@/lib/memory/roleStore")).activeRules("machine"));
    expect(machine.every(rule => rule.curatedAt === undefined)).toBe(true);
    // The import record keeps the pending relay target and the confirmed alias.
    const [record] = await within(target, () => readImportRecords());
    expect(record!.pending.map(item => item.part)).toEqual(expect.arrayContaining(["pending:relay-targets", "pending:subscription-consent", "pending:machine-worker-limit"]));
    expect(record!.aliases).toEqual([{ source: seeded.folderKey, target: targetFolderKey, origin: "transfer" }]);
    expect(fs.readFileSync(path.join(target.state, "role-memory", "known-values.txt"), "utf8")).toContain("Keep public text free of identities.");

    // The same bundle again: recognised, and everything already there.
    const again = await within(target, () => previewTransferImport(bundle, {}));
    expect(again.previousImport?.importId).toBe(record!.importId);
    const remembered = again.projects.find(project => project.key === seeded.folderKey)!;
    expect([remembered.state, remembered.target]).toEqual(["remembered", targetFolderKey]);
    for (const section of again.sections) expect(section.new).toBe(0);
  }, 120_000);
});

describe("the same bundle again", () => {
  test("leaves every record that arrived as this install now holds it, and applies what was skipped before", async () => {
    const target = await freshTarget("replay-target");
    // First without the folder mapping: the hand-made project waits for its folder.
    const first = await within(target, () => previewTransferImport(bundle, {}));
    expect(first.sections.find(section => section.name === "settings.projects")!.skippedReasons["manual-project-without-folder"]).toBe(1);
    await within(target, () => applyTransferImport({ bundleSha256: first.bundleSha256, revisions: first.revisions }));
    // This install edits a rule that arrived.
    await within(target, () => leaveSeatLessons({ source: { origin: "seat", project: REPOSITORY, roleId: "orchestrator", fixRound: false, conversationId: "c-here" }, now: "2026-10-23T00:00:00.000Z",
      lessons: [], rewrite: { id: seeded.ruleIds[0]!, rule: "Run every heavy check through the shared slot wrapper.", why: "The agent scope has a memory cap." } }));
    const rows = () => within(target, () => {
      const collection = roleMemoryCollection()!;
      return { count: collection.snapshot().length, rule: collection.get(`r:${seeded.ruleIds[0]}`) };
    });
    const edited = await rows();

    for (const round of [1, 2]) {
      const again = await within(target, () => previewTransferImport(bundle, { mappings: mappingFor(target) }));
      const role = again.sections.find(section => section.name === "memory.role")!;
      expect([role.new, role.same, role.conflict, role.skipped === role.records]).toEqual([0, 0, 0, true]);
      expect(role.skippedReasons).toEqual({ "already-imported": role.records });
      const projects = again.sections.find(section => section.name === "settings.projects")!;
      // The hand-made project that waited is planned now that its folder is mapped, once.
      expect(projects.new).toBe(round === 1 ? 1 : 0);
      const { report } = await within(target, () => applyTransferImport({ bundleSha256: again.bundleSha256, revisions: again.revisions, mappings: mappingFor(target) }));
      expect(report.complete).toBe(true);
      const after = await rows();
      expect(after.count).toBe(edited.count);
      expect(after.rule).toEqual(edited.rule);
    }
    const mapped = (await within(target, () => previewTransferImport(bundle, { mappings: mappingFor(target) }))).projects.find(project => project.key === seeded.folderKey)!.target!;
    expect((await readInstall(target, seeded)).manual).toEqual([{ project: mapped, displayName: "beta" }]);
  }, 120_000);
});

describe("into a populated install", () => {
  test("keeps the target's values, stores a differing rule text as a version, and appends with a transfer entry", async () => {
    const target = await freshTarget("populated-target");
    const first = await within(target, () => previewTransferImport(bundle, { mappings: mappingFor(target) }));
    await within(target, () => applyTransferImport({ bundleSha256: first.bundleSha256, revisions: first.revisions, mappings: mappingFor(target) }));
    // The target changes after the first import: a setting and a new lesson.
    await within(target, () => {
      setMergeOnReview(REPOSITORY, false, "operator", "2026-10-23T00:00:00.000Z");
      leaveSeatLessons({ source: { origin: "seat", project: REPOSITORY, roleId: "orchestrator", fixRound: false, conversationId: "c-target" }, now: "2026-10-23T00:00:00.000Z",
        lessons: [{ scope: "project", rule: "A rule only the target learned.", why: "Target side." }] });
    });
    // The source rewrites one of the rules both share, and learns a new one.
    const sourceAgain = makeInstall(parent, "source-again");
    fs.cpSync(source.root, sourceAgain.root, { recursive: true });
    const rewriteId = seeded.ruleIds[0]!;
    await within(sourceAgain, () => {
      leaveSeatLessons({ source: { origin: "seat", project: REPOSITORY, roleId: "orchestrator", fixRound: false, conversationId: "c2" }, now: "2026-10-24T00:00:00.000Z",
        lessons: [], rewrite: { id: seeded.ruleIds[2]!, rule: "Read the newest answer before every action.", why: "Later answers replace earlier ones." } });
      leaveSeatLessons({ source: { origin: "seat", project: REPOSITORY, roleId: "orchestrator", fixRound: false, conversationId: "c2" }, now: "2026-10-24T00:00:00.000Z",
        lessons: [{ scope: "project", rule: "A second source lesson.", why: "Source side." }] });
    });
    void rewriteId;
    const OUR_TEXT = "Read the newest operator answer before any action.";
    // Here the shared rule was worded anew and settled by a curator before the import.
    const ours = seeded.ruleIds[2]!, own = await within(target, () => {
      const collection = roleMemoryCollection()!;
      leaveSeatLessons({ source: { origin: "seat", project: REPOSITORY, roleId: "orchestrator", fixRound: false, conversationId: "c-target" }, now: "2026-10-23T12:00:00.000Z",
        lessons: [], rewrite: { id: ours, rule: OUR_TEXT, why: "An owner@example.com answer was missed." } });
      collection.boundedPatch(2, tx => { const row = tx.get(`r:${ours}`) as RoleMemoryRule; tx.put({ ...row, check: { at: "2026-10-23T13:00:00.000Z", through: "", pass: "curate_fixture", wording: row.versions!.at(-1)!, decision: "keep", why: "The address is an example." } }); });
      return collection.get(`r:${ours}`) as RoleMemoryRule;
    });
    expect(own.versions).toHaveLength(1);
    const facts = () => within(target, () => ruleFactsDatabase().query("SELECT worded_at, wording, marked FROM role_memory_rule_facts WHERE rule_id=?").get(ours));
    const factsBefore = await facts();
    expect(factsBefore).toEqual({ worded_at: "2026-10-23T12:00:00.000Z", wording: own.versions![0]!, marked: 0 });
    const second = (await exportFrom(sourceAgain, { exportId: "export-2" })).bytes;
    const plan = await within(target, () => previewTransferImport(second, {}));
    const settings = plan.sections.find(section => section.name === "settings.projects")!;
    const settingConflict = settings.conflicts.find(conflict => conflict.key === `map:project-settings|${REPOSITORY}`)!;
    expect(settingConflict.action).toBe("kept-target");
    // §4.5: both versions of a setting, with their kind and time, before anything is applied.
    expect(settingConflict.source).toMatchObject({ kind: "object", value: { mergeOnReview: { enabled: true } } });
    expect(settingConflict.target).toMatchObject({ kind: "object", value: { mergeOnReview: { enabled: false, changedAt: "2026-10-23T00:00:00.000Z" } } });
    const role = plan.sections.find(section => section.name === "memory.role")!;
    const ruleConflict = role.conflicts.find(conflict => conflict.key === `rows:role_memory|r:${seeded.ruleIds[2]}`)!;
    expect(ruleConflict).toEqual({
      key: `rows:role_memory|r:${seeded.ruleIds[2]}`, action: "stored-as-version",
      source: { kind: "rule", origin: "seat", state: "active", at: "2026-10-24T00:00:00.000Z", text: "Read the newest answer before every action." },
      target: { kind: "rule", origin: "seat", state: "active", at: expect.any(String), text: OUR_TEXT },
    });
    // The dry run wrote nothing: the target still holds its own text.
    expect(await within(target, async () => (await import("@/lib/memory/roleStore")).roleMemoryCollection()!.get(`r:${seeded.ruleIds[2]}`))).toMatchObject({ rule: OUR_TEXT });
    const { report, ledger } = await within(target, () => applyTransferImport({ bundleSha256: plan.bundleSha256, revisions: plan.revisions }));
    // The import record keeps each conflict's decision, not the versions' content.
    expect(report.sections.find(section => section.name === "memory.role")!.conflicts).toEqual(expect.arrayContaining([{ key: `rows:role_memory|r:${seeded.ruleIds[2]}`, action: "stored-as-version" }]));
    expect(report.sections.every(section => section.balanced)).toBe(true);
    expect(report.scopes.filter(scope => !scope.ok)).toEqual([]);
    const view = await within(target, async () => {
      const store = await import("@/lib/memory/roleStore");
      const projectScope = store.projectScope(REPOSITORY);
      const { mergeOnReviewEnabled } = await import("@/lib/projects/settings");
      const collection = store.roleMemoryCollection()!;
      const scope = collection.get(`s:${projectScope}`);
      const rule = collection.get(`r:${seeded.ruleIds[2]}`);
      return { merge: mergeOnReviewEnabled(REPOSITORY), scope, rule, active: store.activeRules(projectScope).map(entry => entry.rule) };
    });
    expect(view.merge).toBe(false);
    expect(view.active).toEqual(expect.arrayContaining(["A rule only the target learned.", "A second source lesson."]));
    expect(view.scope?.kind === "scope" && view.scope.history.at(-1)?.by).toBe("transfer");
    expect(view.rule?.kind === "rule" && view.rule.rule).toBe(OUR_TEXT);
    const version = Object.keys(ledger.versions)[0]!;
    expect(ledger.versions[version]).toBe(seeded.ruleIds[2]);
    expect(view.rule?.kind === "rule" && view.rule.versions).toContain(version);
    // The words in force keep their day and the curator's decision, and the feed still says what each change left.
    expect(view.rule).toEqual({ ...own, versions: [version, ...own.versions!], importedVersions: 1 });
    expect(await facts()).toEqual(factsBefore);
    const read = <T>(kind: "changes" | "versions", rule: string) => within(target, async () => JSON.parse(await readRoleMemoryPanel(REPOSITORY, { kind, target: rule, cursor: "" })) as T);
    const reworded = async () => (await read<{ items: PanelChangeEntry[] }>("changes", "reworded")).items.flatMap(item => item.kind === "change" && item.change.id === ours ? [[item.change.before!.why, item.change.why]] : []);
    const told = [[expect.any(String), "An owner@example.com answer was missed."]];
    expect(await reworded()).toEqual(told);
    const versions = (await read<{ items: PanelVersion[] }>("versions", ours)).items;
    expect(versions.map(item => [item.id, !!item.imported])).toEqual([[own.versions![0]!, false], [version, true]]);
    // Built anew from the stored rules, the rows say the same; and the other text can still be taken.
    await within(target, async () => {
      closeStateWriterConnections();
      const file = path.join(target.state, "state.sqlite");
      { using peer = new Database(file); peer.exec("DROP TRIGGER role_memory_rule_entries_told"); }
      initializeStateCollections(file, []);
    });
    expect(await facts()).toEqual(factsBefore);
    expect(await reworded()).toEqual(told);
    const taken = await within(target, () => roleStore.revertRule(version, "2026-10-25T00:00:00.000Z"));
    expect([taken.rule, taken.versions!.length, taken.importedVersions]).toEqual(["Read the newest answer before every action.", 3, 1]);
    expect(await facts()).toMatchObject({ worded_at: "2026-10-25T00:00:00.000Z", wording: taken.versions!.at(-1)! });
  }, 120_000);
});

describe("apply refusals", () => {
  test("refuses when the target changed after the dry run, and writes nothing", async () => {
    const target = await freshTarget("moved-target");
    const plan = await within(target, () => previewTransferImport(bundle, { mappings: mappingFor(target) }));
    await within(target, () => setMergeOnReview(REPOSITORY, false, "operator", NOW));
    const before = treeDigest(target.state);
    const failure = await within(target, () => applyTransferImport({ bundleSha256: plan.bundleSha256, revisions: plan.revisions, mappings: mappingFor(target) })).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(TransferImportError);
    expect((failure as TransferImportError).code).toBe("target_changed");
    expect(treeDigest(target.state)).toEqual(before);
    expect(await within(target, () => readImportRecords())).toEqual([]);
  }, 60_000);

  test("never replaces a settings file that is there and does not parse", async () => {
    const target = await freshTarget("damaged-target");
    const damaged = path.join(target.state, "project-settings.json");
    fs.writeFileSync(damaged, "{ half a file");
    const plan = await within(target, () => previewTransferImport(bundle, { mappings: mappingFor(target) }));
    const planned = plan.sections.find(section => section.name === "settings.projects")!;
    expect(planned.skippedReasons["target-file-unreadable"]).toBe(1);
    expect(planned.skippedRecords).toEqual([{ key: expect.stringContaining(REPOSITORY), reason: "target-file-unreadable" }]);
    const { report } = await within(target, () => applyTransferImport({ bundleSha256: plan.bundleSha256, revisions: plan.revisions, mappings: mappingFor(target) }));
    expect(fs.readFileSync(damaged, "utf8")).toBe("{ half a file");
    // §5.1: once the staged bundle is gone, a restarted reader still names the record and why it did not arrive.
    expect(fs.readdirSync(path.join(target.state, "transfer", "staged"))).toEqual([]);
    const stored = await inWorker(target, { operation: "report", importId: report.importId });
    expect(stored?.ok).toBe(true);
    const section = (stored as { result: { sections: typeof report.sections } }).result.sections.find(entry => entry.name === "settings.projects")!;
    expect(section.skippedRecords).toEqual(planned.skippedRecords);
    expect(section.skippedReasons).toEqual({ "target-file-unreadable": 1 });
    expect([section.skipped, section.balanced]).toEqual([1, true]);
    expect(await within(target, () => readTransferReport(report.importId)?.report.sections.find(entry => entry.name === "settings.projects")?.skippedRecords)).toEqual(planned.skippedRecords);
  }, 60_000);

  test("never opens a linked, FIFO or oversized settings file: preview and apply skip each unread", async () => {
    const target = await freshTarget("unopened-target");
    const linked = path.join(target.state, "shared-memory-settings.json");
    const elsewhere = path.join(target.root, "elsewhere-shared.json");
    fs.writeFileSync(elsewhere, "{}\n");
    fs.symlinkSync(elsewhere, linked);
    const fifo = path.join(target.state, "asks-you-settings.json");
    expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
    const oversized = path.join(target.state, "operator-settings.json");
    fs.writeFileSync(oversized, "");
    fs.truncateSync(oversized, 64 * 1024 * 1024 + 1);
    const unread = new Set([linked, fifo, oversized, elsewhere]);
    const opened: string[] = [];
    const record = (file: unknown) => { if (typeof file === "string" && unread.has(file)) opened.push(file); };
    const original = { open: fs.openSync, read: fs.readFileSync };
    const open = spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => { record(file); return (original.open as (...args: unknown[]) => number)(file, ...rest); }) as typeof fs.openSync);
    const read = spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => { record(file); return (original.read as (...args: unknown[]) => unknown)(file, ...rest); }) as typeof fs.readFileSync);
    try {
      const plan = await within(target, () => previewTransferImport(bundle, { mappings: mappingFor(target) }));
      const reasons = (name: string) => plan.sections.find(section => section.name === name)!.skippedReasons["target-file-unreadable"];
      expect([reasons("memory.settings"), reasons("settings.operator")]).toEqual([1, 3]);
      expect(Object.entries(plan.revisions).filter(([store]) => /shared-memory-settings|asks-you-settings|operator-settings/.test(store)).map(([, revision]) => revision).sort())
        .toEqual(["unsupported:link", "unsupported:not-a-file", "unsupported:too-large"]);
      const { report } = await within(target, () => applyTransferImport({ bundleSha256: plan.bundleSha256, revisions: plan.revisions, mappings: mappingFor(target) }));
      expect(report.sections.every(section => section.balanced)).toBe(true);
    } finally {
      open.mockRestore();
      read.mockRestore();
    }
    expect(opened).toEqual([]);
    expect(fs.lstatSync(linked).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(fifo).isFIFO()).toBe(true);
    expect(fs.statSync(oversized).size).toBe(64 * 1024 * 1024 + 1);
  }, 120_000);

  test("never takes an oversized or linked settings file for an absent one: their bytes and choices stay", async () => {
    const target = await freshTarget("unsupported-target");
    // Over the 64 MiB read bound, holding a chosen language.
    const oversized = path.join(target.state, "operator-settings.json");
    const chosen = { schemaVersion: 1, locale: { value: "en", source: "chosen", changedAt: NOW } };
    const body = JSON.stringify(chosen);
    fs.writeFileSync(oversized, `${body.slice(0, -1)},"padding":"${" ".repeat(64 * 1024 * 1024)}"}`);
    // A link to a file elsewhere.
    const elsewhere = path.join(target.root, "elsewhere-asks.json");
    fs.writeFileSync(elsewhere, JSON.stringify({ schemaVersion: 1, enabled: false, capUsd: 7 }));
    fs.symlinkSync(elsewhere, path.join(target.state, "asks-you-settings.json"));
    const hash = (file: string) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    const before = { oversized: hash(oversized), elsewhere: hash(elsewhere) };

    const plan = await within(target, () => previewTransferImport(bundle, { mappings: mappingFor(target), replace: ["settings.operator"] }));
    const operator = plan.sections.find(section => section.name === "settings.operator")!;
    expect([operator.new, operator.skippedReasons["target-file-unreadable"]]).toEqual([0, 3]);
    const { report } = await within(target, () => applyTransferImport({ bundleSha256: plan.bundleSha256, revisions: plan.revisions, mappings: mappingFor(target), replace: ["settings.operator"] }));
    expect(report.sections.find(section => section.name === "settings.operator")!.balanced).toBe(true);
    expect({ oversized: hash(oversized), elsewhere: hash(elsewhere) }).toEqual(before);
    expect(fs.lstatSync(path.join(target.state, "asks-you-settings.json")).isSymbolicLink()).toBe(true);
    expect(await within(target, () => readOperatorSettings().locale?.value)).toBe("en");
  }, 120_000);

  test("refuses a bundle that was never previewed here and a mapping to a missing folder", async () => {
    const target = await freshTarget("unstaged-target");
    const unstaged = await within(target, () => applyTransferImport({ bundleSha256: "0".repeat(64), revisions: {} })).then(() => null, (error: unknown) => error);
    expect((unstaged as TransferImportError).code).toBe("not_staged");
    const badMapping = await within(target, () => previewTransferImport(bundle, { mappings: { [seeded.folderKey]: path.join(target.root, "absent") } })).then(() => null, (error: unknown) => error);
    expect((badMapping as TransferImportError).code).toBe("bad_mapping");
  }, 60_000);
});

test("a hostile bundle cannot name another file, a key outside its part, or a value its store would refuse", async () => {
  const target = await freshTarget("hostile-target");
  const hostile = encodeBundle({
    exportId: "hostile", createdAt: NOW, product: "test", projects: [], accounts: [], environment: [], notices: [],
    sections: [
      { name: "settings.voice", schema: 1, summary: {}, records: [
        { k: "text:voice-choices|token", v: "replaced-access-key" },
        { k: "text:voice-choices|../state/operator-spawn-capability", v: "x" },
        { k: "map:voice-settings|monthlyCapUsd", v: "lots" },
      ] },
      { name: "settings.operator", schema: 1, summary: {}, records: [{ k: "map:operator-settings|schemaVersion", v: 9 }] },
      { name: "settings.forge", schema: 1, summary: {}, records: [{ k: "set:forge-app-repositories|https://elsewhere", v: "https://elsewhere" }] },
      { name: "memory.settings", schema: 1, summary: {}, records: [{ k: "map:shared-memory-settings|not-a-project", v: "yes" }] },
      { name: "memory.role", schema: 1, summary: {}, records: [{ k: "rows:role_memory|r:forged", v: { kind: "rule", id: "other", rule: "x", scope: "machine" } }] },
    ],
  });
  const before = treeDigest(target.root);
  const plan = await within(target, () => previewTransferImport(hostile, {}));
  expect(plan.sections.map(section => [section.name, section.skipped, section.skippedReasons])).toEqual([
    ["settings.voice", 3, { "invalid-record": 3 }],
    ["settings.operator", 1, { "invalid-record": 1 }],
    ["settings.forge", 1, { "invalid-record": 1 }],
    ["memory.settings", 1, { "invalid-record": 1 }],
    ["memory.role", 1, { "invalid-record": 1 }],
  ]);
  await within(target, () => applyTransferImport({ bundleSha256: plan.bundleSha256, revisions: plan.revisions }));
  const changed = Object.entries(treeDigest(target.root)).filter(([file, hash]) => before[file] !== hash && !/\.sqlite(?:-wal|-shm)?$/.test(file) && !file.includes("/transfer/"));
  expect(changed).toEqual([]);
}, 60_000);

describe("settings and memory a target already has", () => {
  test("project settings merge per setting: a choice the target made stays, one it never made arrives", async () => {
    const other = makeInstall(parent, "fields-source");
    await within(other, async () => {
      await ensureLegacyCollectionsImported(() => {});
      setMergeOnReview(REPOSITORY, true, "operator", NOW);
      setBridgeReports(REPOSITORY, false, "operator", NOW);
    });
    const fields = (await exportFrom(other, { sections: ["settings.projects"], exportId: "fields" })).bytes;
    const target = await freshTarget("fields-target");
    await within(target, () => setMergeOnReview(REPOSITORY, false, "operator", NOW));
    const plan = await within(target, () => previewTransferImport(fields, {}));
    expect(plan.sections[0]!.conflicts.map(({ key, action }) => ({ key, action }))).toEqual([{ key: `map:project-settings|${REPOSITORY}`, action: "merged" }]);
    await within(target, () => applyTransferImport({ bundleSha256: plan.bundleSha256, revisions: plan.revisions }));
    expect(await within(target, () => [mergeOnReviewEnabled(REPOSITORY), bridgeReportsEnabled(REPOSITORY)])).toEqual([false, false]);
    // «Take the source's» replaces the differing choice too, and only for that section.
    const again = await within(target, () => previewTransferImport(fields, { replace: ["settings.projects"] }));
    await within(target, () => applyTransferImport({ bundleSha256: again.bundleSha256, revisions: again.revisions, replace: ["settings.projects"] }));
    expect(await within(target, () => [mergeOnReviewEnabled(REPOSITORY), bridgeReportsEnabled(REPOSITORY)])).toEqual([true, false]);
  }, 60_000);

  test("a settled memory source reaches a target that never chose, without an engine import there; a target's own choice stays", async () => {
    const other = makeInstall(parent, "memory-source");
    await within(other, () => ensureLegacyCollectionsImported(() => {}));
    fs.writeFileSync(path.join(other.state, "memory-source.json"), JSON.stringify({ schemaVersion: 1, source: "delegatus", phase: "active", changedAt: NOW, importId: "import_source", importStartedAt: NOW, flippedAt: NOW, drainedAt: NOW }));
    const settled = (await exportFrom(other, { sections: ["memory.settings"], exportId: "memory-source" })).bytes;

    const unchosen = await freshTarget("memory-source-unchosen");
    const plan = await within(unchosen, () => previewTransferImport(settled, {}));
    expect(plan.redo.map(item => item.code)).not.toContain("memory_source");
    await within(unchosen, () => applyTransferImport({ bundleSha256: plan.bundleSha256, revisions: plan.revisions }));
    expect(await within(unchosen, () => ({ choice: memorySource(), imports: importCollection()?.snapshot().length ?? 0 }))).toEqual({ choice: { choice: "delegatus", phase: "active" }, imports: 0 });

    const chosen = await freshTarget("memory-source-chosen");
    const own = JSON.stringify({ schemaVersion: 1, source: "engines", changedAt: NOW });
    fs.writeFileSync(path.join(chosen.state, "memory-source.json"), own);
    const kept = await within(chosen, () => previewTransferImport(settled, { replace: ["memory.settings"] }));
    expect(kept.sections[0]!.conflicts).toEqual([{ key: "text:memory-source|memory-source.json", action: "kept-target",
      source: { kind: "text", at: NOW, text: expect.stringContaining('"source":"delegatus"') }, target: { kind: "text", at: NOW, text: own } }]);
    await within(chosen, () => applyTransferImport({ bundleSha256: kept.bundleSha256, revisions: kept.revisions, replace: ["memory.settings"] }));
    expect(fs.readFileSync(path.join(chosen.state, "memory-source.json"), "utf8")).toBe(own);

    // A choice the source is still importing is the operator's to make here.
    fs.writeFileSync(path.join(other.state, "memory-source.json"), JSON.stringify({ schemaVersion: 1, source: "delegatus", phase: "importing", changedAt: NOW, importId: "import_source" }));
    const importing = (await exportFrom(other, { sections: ["memory.settings"], exportId: "memory-importing" })).bytes;
    const waiting = await freshTarget("memory-source-importing");
    const pending = await within(waiting, () => previewTransferImport(importing, {}));
    expect(pending.redo.find(item => item.code === "memory_source")?.detail).toBe("delegatus");
  }, 60_000);

  test("only the journals of closed calls travel: an ongoing call's and an uncited one stay", async () => {
    const other = makeInstall(parent, "calls-source");
    await within(other, () => ensureLegacyCollectionsImported(() => {}));
    const session = (id: string, closed: boolean) => ({ id, project: REPOSITORY, locale: "en", closed, generation: 1, createdAt: Date.parse(NOW), seq: 0, inputs: [], events: [], proposals: {} });
    fs.writeFileSync(path.join(other.state, "voice-companion.json"), JSON.stringify({ version: 1, settings: { enabled: true, monthlyCapUsd: 5, callMemory: true }, charges: {},
      sessions: { "call-closed": session("call-closed", true), "call-open": session("call-open", false) } }));
    const transcripts = path.join(other.state, "voice-companion", "transcripts");
    fs.mkdirSync(transcripts, { recursive: true });
    for (const name of ["call-closed", "call-open", "call-orphan"]) fs.writeFileSync(path.join(transcripts, `${name}.jsonl`), `{"text":"${name} journal"}\n`);
    const decoded = await decodeBundle((await exportFrom(other, { sections: ["memory.calls"], exportId: "calls" })).bytes);
    expect(decoded.records.map(record => record.k).sort()).toEqual(["map:voice-call-memory|callMemory", "map:voice-call-sessions|call-closed", "text:voice-call-journals|call-closed.jsonl"]);
    expect(JSON.stringify(decoded.records)).not.toMatch(/call-open journal|call-orphan journal/);
  }, 60_000);

  test("the header passes the same secret guard as the records, naming the field and never the value", async () => {
    const shaped = `${["api", "key"].join("_")} = ${SECRET_SHAPED_VALUE}`;
    const header = (options: Parameters<typeof exportTransferBundle>[0]) => exportFrom(source, { sections: ["settings.operator"], ...options }).then(() => null, (error: unknown) => error as TransferSecretError);
    const cases = [
      [{ env: { LLV_LANG: shaped } }, "environment LLV_LANG"],
      [{ projects: { aliases: {}, remotes: {}, displayNames: { [REPOSITORY]: shaped } }, sections: ["settings.projects"] as const }, `project ${REPOSITORY}`],
      [{ accounts: async () => ({ header: [{ engine: "codex" as const, id: "team", label: shaped, kind: "managed" as const, active: false, identity: null }], records: [] }), sections: ["accounts"] as const }, "account codex:team"],
    ] as const;
    for (const [options, field] of cases) {
      const failure = await header(options as Parameters<typeof exportTransferBundle>[0]);
      expect(failure).toBeInstanceOf(TransferSecretError);
      expect([failure!.section, failure!.key]).toEqual(["header", field]);
      expect(failure!.message).not.toContain(SECRET_SHAPED_VALUE);
    }
  }, 60_000);
});

void installEnv;

test("OpenAI service choices transfer with voice baselines and hold until the target receives its own key", async () => {
  const { chooseService, resolveService } = await import("@/lib/openaiServices/policy");
  const { writeKey } = await import("@/lib/keys/store");
  const { writeTtsBackend } = await import("@/lib/ttsBackend");
  const source = await freshTarget("services-source");
  const target = await freshTarget("services-target");
  const credential = ["sk", "proj", "v".repeat(48)].join("-");
  const bytes = await within(source, async () => {
    writeTtsBackend("soniox");
    await writeKey("openai", credential);
    await chooseService("read", "openai");
    await chooseService("memory", "openai");
    return (await exportFrom(source, { sections: ["settings.voice"], exportId: "services-transfer" })).bytes;
  });
  expect(zlib.gunzipSync(bytes).toString("utf8")).not.toContain(credential);
  await within(target, async () => {
    const plan = await previewTransferImport(bytes);
    await applyTransferImport({ bundleSha256: plan.bundleSha256, revisions: plan.revisions });
    expect(resolveService("read")).toMatchObject({ requested: "openai", effective: "soniox", held: true, available: false });
    expect(resolveService("memory")).toMatchObject({ requested: "openai", effective: "openrouter", held: true, available: false });
    await writeKey("openai", credential);
    expect(resolveService("read")).toMatchObject({ effective: "openai", held: false, available: true });
  });
});

describe("the saved role mapping of a settings import", () => {
  const AUDIT = "role-presets-audit.jsonl";
  const AGY = { engine: "antigravity" as const, model: "gemini-4-neon", effort: "high" };
  const ASTRA = { engine: "codex" as const, model: "gpt-6-astra", effort: "high" };
  const builderOf = (install: Install) => within(install, () => loadRoleDefinitions().find(role => role.id === "builder")!.config);
  const audit = (install: Install) => fs.existsSync(path.join(install.state, AUDIT))
    ? fs.readFileSync(path.join(install.state, AUDIT), "utf8").trim().split("\n").map(line => JSON.parse(line) as { actor: { kind: string }; rows: { row: string; before: unknown; after: unknown }[] })
    : [];

  async function rolesBundle(name: string): Promise<Buffer> {
    const other = makeInstall(parent, name);
    await within(other, async () => {
      await ensureLegacyCollectionsImported(() => {});
      saveRoleMapping({ builder: { config: AGY }, reviewer: { config: ASTRA } });
    });
    return (await exportFrom(other, { sections: ["settings.roles"], exportId: name })).bytes;
  }

  test("a row that moves a role onto Antigravity waits as pending; the others arrive with one audit record by the transfer", async () => {
    const roles = await rolesBundle("roles-source");
    const target = await freshTarget("roles-target");
    const own = { engine: "codex" as const, model: "gpt-6-sol", effort: "medium" };
    await within(target, () => saveRoleMapping({ builder: { config: own } }));
    const recordsBefore = audit(target).length;
    const plan = await within(target, () => previewTransferImport(roles, { replace: ["settings.roles"] }));
    const section = plan.sections.find(candidate => candidate.name === "settings.roles")!;
    expect(section.pending).toBe(1);
    expect(section.skippedReasons).toEqual(expect.objectContaining({ "pending:antigravity-confirmation": 1 }));
    expect(plan.redo).toContainEqual({ code: "role_antigravity_confirmation", count: 1, detail: "builder" });
    const { report } = await within(target, () => applyTransferImport({ bundleSha256: plan.bundleSha256, revisions: plan.revisions, replace: ["settings.roles"] }));
    expect(report.sections.find(candidate => candidate.name === "settings.roles")!.balanced).toBe(true);
    expect(await builderOf(target)).toEqual(own);
    expect(await within(target, () => loadRoleDefinitions().find(role => role.id === "reviewer")!.config)).toEqual(ASTRA);
    const written = audit(target).slice(recordsBefore);
    expect(written).toHaveLength(1);
    expect(written[0]!.actor.kind).toBe("transfer");
    expect(written[0]!.rows.map(row => row.row)).toEqual(["reviewer"]);
  }, 60_000);

  test("an import whose audit record cannot be stored is refused with nothing written", async () => {
    const roles = await rolesBundle("roles-audit-source");
    const target = await freshTarget("roles-audit-target");
    const plan = await within(target, () => previewTransferImport(roles, {}));
    fs.mkdirSync(path.join(target.state, AUDIT));
    const before = await within(target, () => loadRoleDefinitions());
    const failure = await within(target, () => applyTransferImport({ bundleSha256: plan.bundleSha256, revisions: plan.revisions })).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(TransferImportError);
    expect((failure as TransferImportError).code).toBe("role_audit_unavailable");
    expect(await within(target, () => loadRoleDefinitions())).toEqual(before);
    expect(await within(target, () => readImportRecords())).toEqual([]);
  }, 60_000);

  test("an import whose SQLite commit fails leaves the saved role mapping, the registry revision, the audit log and the import records as they were", async () => {
    const roles = await rolesBundle("roles-fault-source");
    const target = await freshTarget("roles-fault-target");
    const plan = await within(target, () => previewTransferImport(roles, {}));
    const registry = () => within(target, () => ({ roles: loadRoleDefinitions(), revision: loadRoleRegistrySnapshot().revision }));
    const before = await registry();
    const recordsBefore = audit(target).length;
    process.env.LLV_TRANSFER_TEST_FAULT = "sqlite";
    try {
      const failure = await within(target, () => applyTransferImport({ bundleSha256: plan.bundleSha256, revisions: plan.revisions })).then(() => null, (error: unknown) => error);
      expect(String((failure as Error)?.message)).toMatch(/injected SQLite failure/);
    } finally { delete process.env.LLV_TRANSFER_TEST_FAULT; }
    expect(await registry()).toEqual(before);
    expect(audit(target)).toHaveLength(recordsBefore);
    expect(await within(target, () => readImportRecords())).toEqual([]);
    /* The same bundle then lands, with one audit record. */
    const retry = await within(target, () => previewTransferImport(roles, {}));
    await within(target, () => applyTransferImport({ bundleSha256: retry.bundleSha256, revisions: retry.revisions }));
    expect(await within(target, () => loadRoleDefinitions().find(role => role.id === "reviewer")!.config)).toEqual(ASTRA);
    expect(audit(target).slice(recordsBefore)).toHaveLength(1);
  }, 60_000);
});
