import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Next traces route imports. Launcher bundles and public URLs also need their
// complete runtime inputs, independently of the files its tracer discovers.
export async function assembleStandaloneRuntime(root, standalone) {
  for (const directory of ["bin", "public", "vendor"]) {
    await cp(join(root, directory), join(standalone, directory), { recursive: true });
  }
  const bundles = join(standalone, "dist");
  await mkdir(bundles, { recursive: true });
  await cp(join(root, "dist/gate"), join(bundles, "gate"), { recursive: true });
  // The installed CLI and standalone launchers share one pair of bundles.
  // Keep the nested entry paths for workers and spawned agents. Copying both
  // bundles twice puts the tarball over the 2.9.0 updater's 64 MiB ceiling.
  for (const bundle of ["mcp-server.mjs", "runtime-host.mjs"]) {
    await writeFile(join(bundles, bundle), `import "../../${bundle}";\n`);
  }
  // A broad Next trace can copy the checkout's .gitignore here. npm applies
  // that nested file even though package.json includes the outer dist tree,
  // dropping .next and dist (including MCP's bundle) from the tarball. This
  // deployment needs those generated trees and traced dependencies. Preserve
  // the checkout's other exclusions, including local configuration files.
  // The diagram renderer is built into public/ and ignored in the checkout too.
  // Broad traces can also collect the compiler cache; keep it out of npm.
  const ignored = await readFile(join(root, ".gitignore"), "utf8");
  // A trace can also pull in checkout-only scripts, fixtures and configs.
  // Install the server, its bundles and assets. Keep data under src/ and
  // scripts/ but only the entry points that run outside the webpack graph.
  const runtime = `
/*
!/package.json
!/server.js
!/server.bun.js
!/bin/
!/vendor/
!/public/
!/dist/
!/.next/
!/node_modules/
!/public/diagram-frame/dist/
/.next/cache/
!/src/
/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,py,sh}
!/src/lib/runtime/attemptTempAllocationWorker.ts
!/scripts/
/scripts/*
!/scripts/privacy-known-value-fingerprints.json
!/scripts/privacy-publication-gate.ts
!/scripts/whisper_transcribe.py
!/scripts/gate-slot.sh
`;
  await writeFile(join(standalone, ".npmignore"), ignored + runtime);
  // Older briefs name this path. Keep a single implementation of admission.
  await mkdir(join(standalone, "scripts"), { recursive: true });
  await writeFile(join(standalone, "scripts/gate-slot.sh"),
    '#!/usr/bin/env bash\nexec bash "$(dirname "$0")/../dist/gate/gate-slot.sh" "$@"\n', { mode: 0o755 });
}
