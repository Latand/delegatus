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
  for (const bundle of ["mcp-server.mjs", "runtime-host.mjs", "gate"]) {
    await cp(join(root, "dist", bundle), join(bundles, bundle), { recursive: true });
  }
  // A broad Next trace can copy the checkout's .gitignore here. npm applies
  // that nested file even though package.json includes the outer dist tree,
  // dropping .next and dist (including MCP's bundle) from the tarball. This
  // deployment needs those generated trees and traced dependencies. Preserve
  // the checkout's other exclusions, including local configuration files.
  // The diagram renderer is built into public/ and ignored in the checkout too.
  // Broad traces can also collect the compiler cache; keep it out of npm.
  const ignored = await readFile(join(root, ".gitignore"), "utf8");
  // The trace includes source alternatives to webpack workers and checkout
  // scripts whose imports are only present in the bundles. Keep data files,
  // the standalone allocation helper and the publication gate's source graph.
  const runtime = `
!/dist/
!/.next/
!/node_modules/
!/public/diagram-frame/dist/
/.next/cache/
/src/**/*.{ts,tsx,js,mjs,cjs}
!/src/lib/runtime/attemptTempAllocationWorker.ts
!/src/lib/environmentIsolation.ts
!/src/lib/privacy/{canonicalText,mailbox,staticDetectors}.ts
/scripts/**/*.{ts,tsx,js,mjs,cjs,sh}
!/scripts/generate-privacy-known-value-fingerprints.ts
!/scripts/generate-privacy-placeholders.ts
!/scripts/privacy-{publication-gate,safe-path,text-preparation,markup,fingerprint-cache,generator-runtime,literal-matcher}.ts
!/scripts/gate-slot.sh
`;
  await writeFile(join(standalone, ".npmignore"), ignored + runtime);
  // Older briefs name this path. Keep a single implementation of admission.
  await mkdir(join(standalone, "scripts"), { recursive: true });
  await writeFile(join(standalone, "scripts/gate-slot.sh"),
    '#!/usr/bin/env bash\nexec bash "$(dirname "$0")/../dist/gate/gate-slot.sh" "$@"\n', { mode: 0o755 });
}
