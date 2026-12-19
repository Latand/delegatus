import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { autoMergeSetting, batchPublicationEnabled, bridgeReportsSetting, codexCloudEnvironmentId, publicationModeSetting, setPublicationMode, mergeOnReviewSetting, reportTelegramChoice, resetProjectSettingsForTests, setCodexCloudEnvironmentId, setMergeOnReview, setReportTelegram, setPipelineStageRuntime, pipelineStageRuntimeSetting } from "./settings";
import { persistProjectAliases } from "./aliases";

let directory: string;
let previous: string | undefined;
beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "project-settings-"));
  process.env.LLV_STATE_DIR = directory;
  resetProjectSettingsForTests();
});
afterEach(() => {
  if (previous === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previous;
  resetProjectSettingsForTests();
  fs.rmSync(directory, { recursive: true, force: true });
});

const NOW = "2026-10-01T00:00:00Z";

test("runtime attribution survives decoding, aliases and other settings writers; legacy values stay readable", () => {
  const file = path.join(directory, "project-settings.json");
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, projects: {
    legacy: { pipelineStageRuntime: "codex-cloud" },
    mixed: { pipelineStageRuntime: "local", pipelineStageRuntimeAudit: { runtime: "codex-cloud", changedAt: NOW, changedBy: "conversation_other" } },
  } }));
  expect(pipelineStageRuntimeSetting("legacy")).toEqual({ runtime: "codex-cloud", changedAt: null, changedBy: null });
  expect(pipelineStageRuntimeSetting("mixed")).toEqual({ runtime: "local", changedAt: null, changedBy: null });
  expect(setPipelineStageRuntime("project", "codex-cloud", "conversation_seat", NOW)).toBe(true);
  setMergeOnReview("project", true, "operator", NOW);
  resetProjectSettingsForTests();
  expect(pipelineStageRuntimeSetting("project")).toEqual({ runtime: "codex-cloud", changedAt: NOW, changedBy: "conversation_seat" });
  expect(persistProjectAliases([{ source: "old-runtime", target: "project", displayName: "Fixture" }])).toBe(true);
  expect(pipelineStageRuntimeSetting("old-runtime")).toEqual(pipelineStageRuntimeSetting("project"));
  expect(setPipelineStageRuntime("old-runtime", "local", "operator", NOW)).toBe(true);
  expect(pipelineStageRuntimeSetting("project")).toEqual({ runtime: "local", changedAt: NOW, changedBy: "operator" });
});

test("switches and report destinations are copied on every read and after writes", () => {
  setMergeOnReview("project", true, "operator", NOW);
  setReportTelegram("project", { chat: "team", name: "Widgets" }, "operator", NOW);
  const first = mergeOnReviewSetting("project");
  expect(mergeOnReviewSetting("project")).not.toBe(first);
  first.enabled = false;
  expect(mergeOnReviewSetting("project").enabled).toBe(true);
  const destination = reportTelegramChoice("project")!;
  expect(reportTelegramChoice("project")).not.toBe(destination);
  destination.chat = null;
  expect(reportTelegramChoice("project")?.chat).toBe("team");
});

test("absent, malformed and invalid entries retain the domain defaults and source", () => {
  expect(mergeOnReviewSetting("project")).toEqual({ enabled: false, changedAt: null, changedBy: null });
  expect(bridgeReportsSetting("project")).toEqual({ enabled: true, changedAt: null, changedBy: null });
  expect(reportTelegramChoice("project")).toBeNull();
  const file = path.join(directory, "project-settings.json");
  fs.writeFileSync(file, "{malformed");
  expect(mergeOnReviewSetting("project").enabled).toBe(false);
  expect(fs.readFileSync(file, "utf8")).toBe("{malformed");
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, projects: {
    project: { mergeOnReview: { enabled: "yes" }, codexCloudEnvironmentId: 3 },
    valid: { mergeOnReview: { enabled: true, changedAt: NOW, changedBy: "operator" } },
  } }));
  expect(mergeOnReviewSetting("project").enabled).toBe(false);
  expect(codexCloudEnvironmentId("project")).toBe("");
  expect(mergeOnReviewSetting("valid").enabled).toBe(true);
});

test("a same-size same-mtime replacement changes settings without a reset", () => {
  const file = path.join(directory, "project-settings.json");
  const replacement = path.join(directory, "replacement.json");
  const body = (id: string) => JSON.stringify({ schemaVersion: 1, projects: { project: { codexCloudEnvironmentId: id } } });
  const stamp = new Date(NOW);
  fs.writeFileSync(file, body("cloud-a"));
  fs.utimesSync(file, stamp, stamp);
  expect(codexCloudEnvironmentId("project")).toBe("cloud-a");
  fs.writeFileSync(replacement, body("cloud-b"));
  fs.utimesSync(replacement, stamp, stamp);
  fs.renameSync(replacement, file);
  expect(codexCloudEnvironmentId("project")).toBe("cloud-b");
});

test("legacy Cloud choices use canonical then sorted predecessor precedence, including an explicit clear", () => {
  expect(setCodexCloudEnvironmentId("repo-z", "asenvcfg_z")).toBe(true);
  expect(setCodexCloudEnvironmentId("repo-a", "asenvcfg_a")).toBe(true);
  expect(setCodexCloudEnvironmentId("repo-foreign", "asenvcfg_foreign")).toBe(true);
  expect(persistProjectAliases([
    { source: "repo-z", target: "repo-middle", displayName: "Fixture" },
    { source: "repo-middle", target: "repo-current", displayName: "Fixture" },
    { source: "repo-a", target: "repo-current", displayName: "Fixture" },
  ])).toBe(true);
  for (const project of ["repo-z", "repo-middle", "repo-a", "repo-current"]) expect(codexCloudEnvironmentId(project)).toBe("asenvcfg_a");
  expect(codexCloudEnvironmentId("repo-foreign")).toBe("asenvcfg_foreign");
  expect(setCodexCloudEnvironmentId("repo-current", "asenvcfg_current")).toBe(true);
  for (const project of ["repo-z", "repo-middle", "repo-a", "repo-current"]) expect(codexCloudEnvironmentId(project)).toBe("asenvcfg_current");
  expect(setCodexCloudEnvironmentId("repo-z", "")).toBe(true);
  for (const project of ["repo-z", "repo-middle", "repo-a", "repo-current"]) expect(codexCloudEnvironmentId(project)).toBe("");
});

test("a stored githubCiDecides choice reads as the publication mode with its audit, and the next write migrates the key", () => {
  const file = path.join(directory, "project-settings.json");
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, projects: {
    "repo-legacy-batch": { githubCiDecides: { enabled: true, changedAt: NOW, changedBy: "operator" } },
    "repo-legacy-full": { githubCiDecides: { enabled: false, changedAt: NOW, changedBy: "member-a" } },
    "repo-both": { githubCiDecides: { enabled: true, changedAt: NOW, changedBy: "operator" }, batchPublication: { enabled: false, changedAt: "2026-10-02T00:00:00Z", changedBy: "conversation_seat" } },
    "repo-malformed": { githubCiDecides: { enabled: "yes", changedAt: NOW, changedBy: "operator" } },
  } }));
  expect(publicationModeSetting("repo-legacy-batch")).toEqual({ mode: "batch", changedAt: NOW, changedBy: "operator" });
  expect(publicationModeSetting("repo-legacy-full")).toEqual({ mode: "full", changedAt: NOW, changedBy: "member-a" });
  expect(publicationModeSetting("repo-both")).toEqual({ mode: "full", changedAt: "2026-10-02T00:00:00Z", changedBy: "conversation_seat" });
  expect(publicationModeSetting("repo-malformed")).toEqual({ mode: "full", changedAt: null, changedBy: null });
  expect(publicationModeSetting("repo-absent")).toEqual({ mode: "full", changedAt: null, changedBy: null });

  expect(setMergeOnReview("repo-other", true, "operator", NOW)).not.toBeNull();
  const stored = JSON.parse(fs.readFileSync(file, "utf8")).projects;
  expect(stored["repo-legacy-batch"]).toEqual({ batchPublication: { enabled: true, changedAt: NOW, changedBy: "operator" } });
  expect(stored["repo-both"]).toEqual({ batchPublication: { enabled: false, changedAt: "2026-10-02T00:00:00Z", changedBy: "conversation_seat" } });
  resetProjectSettingsForTests();
  expect(publicationModeSetting("repo-legacy-batch")).toEqual({ mode: "batch", changedAt: NOW, changedBy: "operator" });

  /* A write that changes nothing keeps the earlier audit. */
  expect(setPublicationMode("repo-legacy-batch", "batch", "conversation_seat", "2026-10-03T00:00:00Z")).toEqual({ mode: "batch", changedAt: NOW, changedBy: "operator" });
  expect(setPublicationMode("repo-legacy-batch", "full", "conversation_seat", "2026-10-03T00:00:00Z")).toEqual({ mode: "full", changedAt: "2026-10-03T00:00:00Z", changedBy: "conversation_seat" });
  expect(setPublicationMode("repo-legacy-batch", "other" as never, "conversation_seat")).toBeNull();
  expect(batchPublicationEnabled("repo-legacy-batch")).toBe(false);
});

test("batch publication holds the merge runner off and leaving it restarts the merge switch's clock", () => {
  const project = "repo-batch-merge";
  const T1 = "2026-10-01T00:00:00.000Z", T2 = "2026-10-02T00:00:00.000Z", T3 = "2026-10-03T00:00:00.000Z";
  expect(autoMergeSetting(project)).toEqual({ enabled: false, changedAt: null, changedBy: null });
  setMergeOnReview(project, true, "operator", T1);
  expect(autoMergeSetting(project)).toEqual({ enabled: true, changedAt: T1, changedBy: "operator" });
  setPublicationMode(project, "batch", "conversation_seat", T2);
  expect(autoMergeSetting(project)).toEqual({ enabled: false, changedAt: T1, changedBy: "operator", batchPublication: true });
  expect(mergeOnReviewSetting(project)).toEqual({ enabled: true, changedAt: T1, changedBy: "operator" });
  setPublicationMode(project, "full", "operator", T3);
  expect(autoMergeSetting(project)).toEqual({ enabled: true, changedAt: T3, changedBy: "operator" });
  setMergeOnReview(project, false, "operator", T3);
  setPublicationMode(project, "batch", "operator", "2026-10-04T00:00:00.000Z");
  /* Off on its own: the runner's reason stays the switch, never batch publication. */
  expect(autoMergeSetting(project)).toEqual({ enabled: false, changedAt: T3, changedBy: "operator" });
});
