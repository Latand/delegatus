import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { PHASE_PRODUCTION_BUILD } from "next/constants";

import configureNext from "../../next.config";

/*
 * What a phone downloads before its first card is every module the board's page
 * reaches through static imports. The parts below are downloaded when they are
 * needed instead, through `import()`. One static import anywhere brings a whole
 * part back, so this reads the import graph and names the chain that did it.
 */
const LATE: Record<string, readonly string[]> = {
  languages: ["src/lib/i18n/en.ts", "src/lib/i18n/uk.ts"],
  dialogs: [
    "src/components/mobile/MobileProjectSheet.tsx",
    "src/components/settings/SettingsWindow.tsx",
    "src/components/onboarding/OnboardingDialog.tsx",
    "src/components/selfUpdate/SelfUpdateDialog.tsx",
    "src/components/roleMemory/LearnedRules.tsx",
    "src/components/links/LinkedSettingsDialog.tsx",
    "src/components/externalRelay/ExternalRelaySettingsDialog.tsx",
    "src/components/externalRelay/ExternalRelaySection.tsx",
    "src/components/AccountsPanel.tsx",
    "src/components/prototypeReview/PrototypeReview.tsx",
    "src/components/laneReview/LaneReviewSheet.tsx",
    "src/components/laneReview/LaneReviewPhoneSheet.tsx",
    "src/components/pipelines/PipelineTemplatePicker.tsx",
  ],
  telegram: [
    "src/components/TelegramPanel.tsx",
    "src/components/TelegramAccount.tsx",
    "src/components/TelegramReports.tsx",
    "src/components/settings/TelegramSection.tsx",
  ],
  "file preview": [
    "src/components/preview/ArtifactBody.tsx",
    "src/components/preview/DocumentPanes.tsx",
    "src/components/preview/TextPane.tsx",
    "src/components/preview/ImagePane.tsx",
  ],
  album: [
    "src/components/taskAlbum/TaskAlbum.tsx",
    "src/components/taskAlbum/TaskFiles.tsx",
  ],
  conversation: [
    "src/components/LogFeed.tsx",
    "src/components/feed/parse.ts",
    "src/components/feed/timeline/Timeline.tsx",
    "src/components/ConversationComposer.tsx",
    "src/components/RuntimePill.tsx",
    "src/components/conversation/OutboxBubbles.tsx",
    "src/hooks/useBridgeReportRelay.ts",
  ],
  voice: [
    "src/components/voiceCompanion/VoiceCompanion.tsx",
    "src/components/voiceCompanion/PhoneVoiceCompanion.tsx",
    "src/lib/voiceCompanion/liveAdapter.ts",
    "src/components/voice/VoicePipHost.tsx",
  ],
};

const root = path.resolve(import.meta.dir, "../..");
const ENTRIES = ["src/app/page.tsx", "src/app/layout.tsx", "src/components/Viewer.tsx"];

/* The browser build's own replacements (`next.config.ts`). */
const alias = (() => {
  const config = { resolve: { alias: {} as Record<string, string> } };
  configureNext(PHASE_PRODUCTION_BUILD).webpack!(config as never, { isServer: false, dev: false } as never);
  return config.resolve.alias;
})();

function resolveImport(specifier: string, from: string): string | null {
  const base = specifier.startsWith("@/") ? path.join(root, "src", specifier.slice(2))
    : specifier.startsWith(".") ? path.resolve(path.dirname(from), specifier) : null;
  if (!base) return null;
  const replaced = alias[`${base}$`];
  if (replaced) return replaced;
  return [base, ...[".ts", ".tsx", "/index.ts", "/index.tsx"].map((end) => base + end)].find((file) => fs.existsSync(file) && fs.statSync(file).isFile()) ?? null;
}

const transpilers = { ".ts": new Bun.Transpiler({ loader: "ts" }), ".tsx": new Bun.Transpiler({ loader: "tsx" }) };

/** Every module of the first load, with the module that first reached it. Type-only imports are erased. */
function firstLoad(entries = ENTRIES): Map<string, string | null> {
  const reachedFrom = new Map<string, string | null>(entries.map((entry) => [path.join(root, entry), null]));
  for (const file of reachedFrom.keys()) {
    const transpiler = transpilers[path.extname(file) as keyof typeof transpilers];
    if (!transpiler) continue;
    for (const found of transpiler.scanImports(fs.readFileSync(file, "utf8"))) {
      const target = found.kind === "dynamic-import" ? null : resolveImport(found.path, file);
      if (target && !reachedFrom.has(target)) reachedFrom.set(target, file);
    }
  }
  return reachedFrom;
}

const loaded = firstLoad();
function chain(file: string): string {
  const steps: string[] = [];
  for (let at: string | null | undefined = file; at; at = loaded.get(at)) steps.unshift(path.relative(root, at));
  return steps.join(" -> ");
}

test("the first phone links need neither the dashboard nor the full catalog client", () => {
  const boot = firstLoad(ENTRIES.slice(0, 2));
  expect(boot.has(path.join(root, "src/components/ViewerStart.tsx"))).toBe(true);
  for (const file of ["src/components/Viewer.tsx", "src/hooks/useFiles.ts", "src/components/mobile/MobileKanban.tsx"]) {
    expect(boot.has(path.join(root, file)), file).toBe(false);
  }
});

test("starting the dashboard in steps only evaluates modules the dashboard already imports", () => {
  const loader = path.join(root, "src/components/loadDashboard.ts");
  const dashboard = firstLoad(["src/components/Viewer.tsx"]);
  const steps = transpilers[".ts"].scanImports(fs.readFileSync(loader, "utf8"))
    .filter(found => found.kind === "dynamic-import");
  expect(steps.length).toBeGreaterThan(1);
  for (const step of steps) {
    const file = resolveImport(step.path, loader);
    expect(file && dashboard.has(file), step.path).toBe(true);
  }
});

test("the walk sees the board", () => {
  expect(loaded.has(path.join(root, "src/components/Viewer.tsx"))).toBe(true);
  expect(loaded.has(path.join(root, "src/components/mobile/MobileKanban.tsx"))).toBe(true);
});

for (const [name, files] of Object.entries(LATE)) {
  test(`the first load leaves out: ${name}`, () => {
    for (const file of files) expect(fs.existsSync(path.join(root, file)), `${file} moved: name its new place here`).toBe(true);
    expect(files.map((file) => path.join(root, file)).filter((file) => loaded.has(file)).map(chain)).toEqual([]);
  });
}
