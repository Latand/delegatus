import { discardUnsupportedApiCredentials } from "@/lib/environmentIsolation";

interface ViewerRuntimeModule {
  registerViewerRuntime(): Promise<void>;
}

export async function registerNodeViewerRuntime(
  loadRuntime: () => Promise<ViewerRuntimeModule>,
): Promise<void> {
  discardUnsupportedApiCredentials();
  const { registerViewerRuntime } = await loadRuntime();
  await registerViewerRuntime();
}

/*
 * Thin Next.js instrumentation shim. This entry is compiled by EVERY dev
 * compiler — including the pages fallback compiler, which has no node:-scheme
 * support — so it must not reach any node: builtin, statically or dynamically,
 * outside the branch below. Webpack substitutes `process.env.NEXT_RUNTIME` per
 * compiler and prunes the statically-false branch at parse time (an early
 * `return` does NOT prune — dev builds run no minifier DCE), which is what
 * keeps `@/lib/viewerInstrumentation`'s node imports out of the fallback
 * compile. Regression symptom when broken: `UnhandledSchemeError: Reading from
 * "node:fs" …` at dev boot and a 500 on every request (local QA /api/files).
 */

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs" && !process.env.NEXT_PHASE?.includes("build")) {
    // A package that cannot start the MCP task worker cannot acquire
    // release authority, start controllers or publish readiness.
    if (process.env.LLV_PACKAGED_WORKER_FAILED === "1") return;
    /* A Node runtime outside the build phase is the serving Viewer, the
       process that owns the state-mutating startup steps (#1905). The claim is
       made here, before the runtime module loads, so a Viewer started by any
       route — the launcher, `next start`, the container, `next dev` — resolves
       the operator's state dir, while the build phase that skips this branch
       never does. `LLV_STATE_OWNER` is a plain env name rather than the
       imported constant because this shim must reach no other module. */
    /* DELEGATUS_* folds into LLV_* before the claim reads it (rename-delegatus.md
       §5); a Viewer started by the launcher inherits an already folded
       environment, and this covers `next start` and the container. */
    await import("../bin/envAlias.mjs");
    if (!process.env.LLV_STATE_OWNER) process.env.LLV_STATE_OWNER = "viewer";
    /* The serving Viewer may read its state databases through a memory map
       when `LLV_SQLITE_MMAP_MB` asks (`src/lib/sqliteMemoryMap.ts`). The
       flag that allows it is set here, on the global
       object and before the runtime module opens a database, because this
       shim must reach no other module; worker processes never run it. */
    (globalThis as typeof globalThis & { __llvSqliteMemoryMap?: boolean }).__llvSqliteMemoryMap = true;
    const { installProcessAttribution } = await import("@/lib/processAttribution");
    installProcessAttribution();
    await registerNodeViewerRuntime(() => import("@/lib/viewerInstrumentation"));
  }
}
