import fs from "node:fs";
import path from "node:path";
import { gateToolingFiles } from "./gate-tooling";

const root = process.cwd();
const output = path.resolve(process.argv[2] ?? path.join(root, "dist/gate"));
fs.mkdirSync(output, { recursive: true });
for (const [entry, name] of [
  // Ship the same credential-free native queue/app-server fixture CI exercises.
  ["src/lib/runtime/nativeCodexQueue.test.ts", "codex-probe.test.ts"],
  ["scripts/codex-update.ts", "codex-update.ts"],
  // The standalone tool's audit path depends on the state owner and config
  // resolver. Keep those imports in the single file copied to an agent.
  ["bin/forge-app-token.mjs", "forge-app-token.mjs"],
]) {
  const result = await Bun.build({ entrypoints: [path.join(root, entry)], target: "bun", format: "esm", naming: name, outdir: output, external: ["bun:test"] });
  if (!result.success) throw new AggregateError(result.logs, `Could not bundle ${name}`);
}
// In the npm install, memory publication invokes this entry relative to
// the standalone server. Bundle its lazy imports as well as the static ones.
if (process.argv[3]) {
  const name = "privacy-publication-gate.ts";
  const result = await Bun.build({ entrypoints: [path.join(root, "scripts", name)], target: "bun", format: "esm", naming: name, outdir: process.argv[3] });
  if (!result.success) throw new AggregateError(result.logs, `Could not bundle ${name}`);
}
for (const name of gateToolingFiles) {
  if (!name.endsWith(".ts")) {
    fs.copyFileSync(path.join(root, "scripts", name), path.join(output, name));
    continue;
  }
  const result = await Bun.build({ entrypoints: [path.join(root, "scripts", name)], target: "bun", format: "esm", naming: name, outdir: output });
  if (!result.success) throw new AggregateError(result.logs, `Could not bundle ${name}`);
}
// The remote gate runner's client sits beside the wrapper that starts it; the
// client uploads its sibling serve.ts with every run.
const runner = path.join(output, "gate-runner");
fs.mkdirSync(runner, { recursive: true });
const client = await Bun.build({ entrypoints: [path.join(root, "scripts/gate-runner/client.ts")], target: "bun", format: "esm", naming: "client.ts", outdir: runner });
if (!client.success) throw new AggregateError(client.logs, "Could not bundle gate-runner/client");
fs.copyFileSync(path.join(root, "scripts/gate-runner/serve.ts"), path.join(runner, "serve.ts"));
console.log("Built namespace-aware gate tooling");
