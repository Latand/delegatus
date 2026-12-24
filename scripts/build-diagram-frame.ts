import fs from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

/*
 * Builds the diagram render frame's renderer (src/diagram-frame/renderer.ts)
 * as an ES module with its chunks, and writes the fixed manifest of files the
 * frame may request (docs/investigations/intelligent-ui.md, section 3).
 *
 *   bun scripts/build-diagram-frame.ts <outdir>
 *
 * Mermaid bundles ELK as a dynamically imported chunk. The frame locks the
 * layout to dagre, so ELK is never requested, but a bundler still emits the
 * chunk; elkjs is EPL-2.0, so it is replaced by an empty module here and the
 * manifest records that no emitted file carries it.
 */

export interface DiagramFrameManifest {
  entry: string;
  files: { name: string; bytes: number; gzip: number }[];
  totalBytes: number;
  totalGzip: number;
  elk: { stubbed: true; filesMentioningElkWorker: string[] };
}

export async function buildDiagramFrame(outdir: string): Promise<DiagramFrameManifest> {
  fs.rmSync(outdir, { recursive: true, force: true });
  fs.mkdirSync(outdir, { recursive: true });
  const build = await Bun.build({
    entrypoints: [path.resolve(import.meta.dir, "../src/diagram-frame/renderer.ts")],
    outdir,
    target: "browser",
    format: "esm",
    splitting: true,
    minify: true,
    naming: { entry: "renderer.js", chunk: "chunk-[hash].js", asset: "asset-[hash].[ext]" },
    plugins: [{
      name: "no-elk",
      setup(builder) {
        builder.onResolve({ filter: /^elkjs(\/|$)/ }, () => ({ path: "elkjs-stub", namespace: "llv-stub" }));
        builder.onLoad({ filter: /.*/, namespace: "llv-stub" }, () => ({ contents: "export default class ELK { layout() { throw new Error('ELK is not shipped'); } }", loader: "js" }));
      },
    }],
  });
  if (!build.success) throw new Error(`diagram frame build failed: ${build.logs.map(String).join("\n")}`);
  const files = fs.readdirSync(outdir).filter((name) => name.endsWith(".js")).sort().map((name) => {
    const bytes = fs.readFileSync(path.join(outdir, name));
    return { name, bytes: bytes.length, gzip: gzipSync(bytes, { level: 9 }).length };
  });
  const manifest: DiagramFrameManifest = {
    entry: "renderer.js",
    files,
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    totalGzip: files.reduce((sum, file) => sum + file.gzip, 0),
    elk: { stubbed: true, filesMentioningElkWorker: files.filter((file) => fs.readFileSync(path.join(outdir, file.name), "utf8").includes("org.eclipse.elk")).map((file) => file.name) },
  };
  fs.writeFileSync(path.join(outdir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

if (import.meta.main) {
  const outdir = process.argv[2];
  if (!outdir) throw new Error("usage: bun scripts/build-diagram-frame.ts <outdir>");
  const manifest = await buildDiagramFrame(path.resolve(outdir));
  console.log(`${manifest.files.length} files, ${manifest.totalBytes} bytes, ${manifest.totalGzip} gzip; ELK mentions: ${manifest.elk.filesMentioningElkWorker.length}`);
}
