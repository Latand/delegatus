import fs from "node:fs";
import path from "node:path";
import { gateToolingFiles } from "./gate-tooling";

const root = process.cwd();
const output = path.resolve(process.argv[2] ?? path.join(root, "dist/gate"));
fs.mkdirSync(output, { recursive: true });
// Ship the same credential-free native queue/app-server fixture CI exercises.
for (const [entry, name] of [["src/lib/runtime/nativeCodexQueue.test.ts", "codex-probe.test.ts"], ["scripts/codex-update.ts", "codex-update.ts"]]) {
  const result = await Bun.build({ entrypoints: [path.join(root, entry)], target: "bun", format: "esm", naming: name, outdir: output, external: ["bun:test"] });
  if (!result.success) throw new AggregateError(result.logs, `Could not bundle ${name}`);
}
// Publication transport runs this bundle beside its executable Git hook.
fs.cpSync(path.join(root, "scripts/publication-comparison-hooks"), path.join(output, "publication-comparison-hooks"), { recursive: true });
for (const name of [...gateToolingFiles, "verify-publication-comparison.ts"]) {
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
