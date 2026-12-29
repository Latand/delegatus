import type { NextConfig } from "next";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } from "next/constants";
import { MAX_ATTACHMENT_JSON_BYTES } from "./src/lib/filePolicy";

/* DELEGATUS_STANDALONE and DELEGATUS_DEV_ORIGINS fold into the LLV_ names
   read below (docs/design/rename-delegatus.md §5). */
import "./bin/envAlias.mjs";

const DefinePlugin = createRequire(import.meta.url)("next/dist/compiled/webpack/webpack").webpack.DefinePlugin;

const nextConfig: NextConfig = {
  // The first microphone press can install the audio processor from the
  // already loaded client bundle. The public file also serves restrictive CSPs.
  env: { NEXT_PUBLIC_DICTATION_WORKLET_SOURCE: readFileSync(join(__dirname, "public/audio/dictation-capture.js"), "utf8") },
  // Conditional standalone output keeps `bun run build && bun start` warning-free while packaging can still opt in.
  output: process.env.LLV_STANDALONE === "1" ? "standalone" : undefined,
  // Dev-only: hosts allowed to reach dev resources cross-origin (Tailscale/LAN preview).
  allowedDevOrigins: process.env.LLV_DEV_ORIGINS ? process.env.LLV_DEV_ORIGINS.split(",") : undefined,
  images: { unoptimized: true },
  experimental: {
    proxyClientMaxBodySize: MAX_ATTACHMENT_JSON_BYTES,
  },
  outputFileTracingExcludes: {
    "*": ["node_modules/@img/**", "node_modules/sharp/**"],
  },
  outputFileTracingIncludes: {
    "/api/memory-profile/publication": [
      "scripts/privacy-publication-gate.ts", "scripts/privacy-known-value-fingerprints.json",
      "scripts/generate-privacy-known-value-fingerprints.ts", "scripts/privacy-{safe-path,text-preparation,markup,fingerprint-cache,generator-runtime}.ts",
      "src/lib/environmentIsolation.ts", "src/lib/privacy/{canonicalText,mailbox,staticDetectors}.ts", "node_modules/entities/**/*",
    ],
    "/*": [
      "src/lib/accounts/protocol/*/stable.json",
      "src/lib/accounts/protocol/*/experimental.json",
      "src/lib/runtime/attemptTempAllocationWorker.ts",
      ".next/server/file-scanner-worker.js",
      ".next/server/files-response-worker.js",
      ".next/server/evidence-html-worker.js",
      ".next/server/task-page-worker.js",
      ".next/server/resource-collector-worker.js",
      ".next/server/account-migration-controller-worker.js",
      ".next/server/account-removal-worker.js",
      ".next/server/provision-toolchain-worker.js",
      ".next/server/state-backup-worker.js",
      ".next/server/role-memory-delivery-index-worker.js",
      ".next/server/worktree-sweep-worker.js",
      ".next/server/archive-list-worker.js",
      ".next/server/retention-worker.js",
      ".next/server/self-update-work-worker.js",
      ".next/server/transcript-search-index-worker.js",
      ".next/server/transcript-search-query-worker.js",
      ".next/server/relay-attachment-stage-worker.js",
      ".next/server/relay-lease-worker.js",
      ".next/server/relay-pdf-validation-worker.js",
      ".next/server/seat-tick-journal-worker.js",
      ".next/server/registry-directory-worker.js",
      ".next/server/mcp-task-worker.js",
      ".next/server/memory-import-worker.js",
      ".next/server/voice-tools-probe-worker.js",
      ".next/server/transfer-worker.js",
      ".next/server/chunks/**",
    ],
  },
  webpack(config, { isServer, nextRuntime, dev }) {
    if (!isServer) {
      // The server holds both languages; the browser downloads the one on screen.
      // By file path: Next resolves the "@/" paths before it reads this list.
      config.resolve ??= {};
      config.resolve.alias = { ...config.resolve.alias, [`${join(__dirname, "src/lib/i18n/dictionaries")}$`]: join(__dirname, "src/lib/i18n/dictionaries.browser.ts") };
    }
    if (isServer && nextRuntime === "nodejs" && !dev) {
      // Embed provenance in the server bundle at build time. The launcher
      // expectation is runtime input and must never define what build answers.
      let revision: string | null = null;
      try {
        const value = execFileSync("git", ["rev-parse", "HEAD"], { cwd: __dirname, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        if (/^[a-f0-9]{40}$/.test(value)) revision = value;
      } catch { /* packaged source may not carry .git */ }
      if (!revision) {
        try {
          const value = JSON.parse(readFileSync(join(__dirname, "package.json"), "utf8")).gitHead;
          if (typeof value === "string" && /^[a-f0-9]{40}$/.test(value)) revision = value;
        } catch { /* an unversioned build cannot prove checkout readiness */ }
      }
      config.plugins ??= [];
      config.plugins.push(new DefinePlugin({
        __DELEGATUS_BUILD_REVISION__: JSON.stringify(revision),
      }));
    }
    if (isServer && nextRuntime === "nodejs") {
      // Bundled, ws's optional `bufferutil` peer resolves to an empty module,
      // so every client frame of 48 bytes or more threw `b.mask is not a
      // function` and the Codex socket transport could not write. Required at
      // runtime, Bun serves its own `ws` and Node the installed package, which
      // masks in JavaScript when `bufferutil` is absent. A CommonJS external
      // keeps the importing modules synchronous; `serverExternalPackages`
      // emits `import("ws")` and turns every importer into an async module.
      // The provenance verifier also runs under Node and resolves its installed graph.
      config.externals = [...[config.externals ?? []].flat(), { ws: "commonjs ws", "@sigstore/bundle": "commonjs @sigstore/bundle", "@sigstore/tuf": "commonjs @sigstore/tuf", "@sigstore/verify": "commonjs @sigstore/verify" }];
      const originalEntry = config.entry;
      config.entry = async () => ({
        ...(typeof originalEntry === "function" ? await originalEntry() : originalEntry),
        "file-scanner-worker": "./src/lib/fileScanner.worker.ts",
        "files-response-worker": "./src/lib/filesResponse.worker.ts",
        "evidence-html-worker": "./src/lib/artifact/evidenceHtml.worker.ts",
        "task-page-worker": "./src/lib/taskPage.worker.ts",
        "resource-collector-worker": "./src/lib/resourceCollector.worker.ts",
        "account-migration-controller-worker": "./src/lib/accountMigrationController.worker.ts",
        "account-removal-worker": "./src/lib/accountRemoval.worker.ts",
        "provision-toolchain-worker": "./src/lib/pipelines/provisionToolchain.worker.ts",
        "state-backup-worker": "./src/lib/stateBackup.worker.ts",
        "role-memory-delivery-index-worker": "./src/lib/roleMemoryDeliveryIndex.worker.ts",
        "worktree-sweep-worker": "./src/lib/worktreeSweep.worker.ts",
        "archive-list-worker": "./src/lib/archiveList.worker.ts",
        "retention-worker": "./src/lib/retention.worker.ts",
        "memory-import-worker": "./src/lib/memoryImport.worker.ts",
        "voice-tools-probe-worker": "./src/lib/voiceTools/probe.worker.ts",
        "transfer-worker": "./src/lib/transfer/transfer.worker.ts",
        "self-update-work-worker": "./src/lib/selfUpdateWork.worker.ts",
        "transcript-search-index-worker": "./src/lib/transcriptSearchIndex.worker.ts",
        "transcript-search-query-worker": "./src/lib/transcriptSearchQuery.worker.ts",
        "relay-attachment-stage-worker": "./src/lib/externalRelay/attachmentStage.worker.ts",
        "relay-lease-worker": "./src/lib/externalRelay/relayLease.worker.ts",
        "relay-pdf-validation-worker": "./src/lib/externalRelay/pdfValidation.worker.ts",
        "registry-directory-worker": "./src/lib/agent/registryDirectory.worker.ts",
        "seat-tick-journal-worker": "./src/lib/monitor/seatTickJournal.worker.ts",
        // The shared MCP graph imports App Router APIs, including after().
        "mcp-task-worker": { import: "./src/lib/mcpTask.worker.ts", layer: "rsc" },
      });
    }
    return config;
  },
};

export default function configureNext(phase: string): NextConfig {
  if (phase === PHASE_DEVELOPMENT_SERVER) {
    // Bun can exit tsc before its large --showConfig stdout pipe is flushed.
    // Read the same project through the installed TypeScript API at startup.
    return { ...nextConfig, experimental: { ...nextConfig.experimental, useTypeScriptCli: false } };
  }
  if (phase === PHASE_PRODUCTION_BUILD) {
    // Every build entry point loads this config before Next launches TypeScript.
    // Preserve unrelated Node options and any larger caller-supplied heap.
    const options = process.env.NODE_OPTIONS ?? "";
    const limits = [...options.matchAll(/(?:^|\s)["']?--max[-_]old[-_]space[-_]size(?:=|\s+)["']?(\d+)/g)];
    const heap = Math.max(11264, ...limits.map(match => Number(match[1])));
    process.env.NODE_OPTIONS = `${options} --max-old-space-size=${heap}`.trim();
    // Keep the full repository check in tsconfig.json for development and gates.
    return { ...nextConfig,
      // Heavy gates have a three-CPU quota. Next otherwise sees the host's
      // online CPUs and starts 23 page-data workers in each lane. Leave one
      // CPU for their coordinator and bound their aggregate memory demand.
      experimental: {
        ...nextConfig.experimental,
        cpus: 2,
        // Avoid retaining both string and Buffer copies of generated Webpack sources.
        webpackMemoryOptimizations: true,
        ...(process.env.LLV_GATE_FULL_TYPES === process.cwd() ? { useTypeScriptCli: true } : {}),
      },
      // Runtime gates use Next's freshly generated route/page validators in
      // the single full-project check. Ordinary/hosted builds keep their scope.
      typescript: {
        tsconfigPath: process.env.LLV_GATE_FULL_TYPES === process.cwd() ? "tsconfig.json" : "tsconfig.production.json",
        // A pull request's runtime build leaves types to its required
        // `typecheck` check, which types the whole repository against
        // `next typegen` output. Every other build keeps its own pass.
        ...(process.env.LLV_NEXT_BUILD_TYPES === "off" ? { ignoreBuildErrors: true } : {}),
      },
    };
  }
  return nextConfig;
}
