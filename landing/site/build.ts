/*
 * Builds the landing into landing/site/dist/, a static site with no server:
 *
 *   LANDING_MEDIA_DIR=<folder with the films> bun landing/site/build.ts
 *   bun landing/site/build.ts --no-films     # tests and CI: the poster, no player
 *
 * The page itself is plain HTML, CSS and classic scripts. The demo inside it
 * is the real Delegatus Viewer: demo/demo.tsx is bundled for the browser with
 * the product's own components, and the product's stylesheet
 * (src/app/globals.css) is compiled through Tailwind the way the Viewer's build
 * compiles it, then pinned to the dark palette. A `"use server"` module becomes
 * an async stub answering an empty record, as Next replaces it in a client
 * bundle, so no server code reaches the page.
 *
 * The hero's films stay out of Git. media/film.json names each one with its
 * size and SHA-256; the build reads them from LANDING_MEDIA_DIR, refuses a
 * missing or different file, and writes them to dist/media/ under a name that
 * carries the start of the hash, as it does the committed captions, so a new
 * film never meets an old cache. film-data.js tells the page those names, the
 * chapter starts and each chapter's narration, read from the captions.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import tailwind from "@tailwindcss/postcss";
import postcss from "postcss";

import { costumeSvg } from "@/components/brand/roleCostumes";
import { taskIconNodes } from "@/lib/tasks/taskIconNodes";
import { ROLE_FRAME_BOOT_SCRIPT } from "@/lib/roleFrames";

import { copyDemoAudio, DEMO_LOOP_ASSET_SOURCE, LOOP_ASSET_MODULE } from "./audioAssets";
import { chapterText, hashedName, readCues } from "./filmData";

const here = path.dirname(new URL(import.meta.url).pathname);
const repo = path.resolve(here, "../..");
const dist = path.join(here, "dist");
process.chdir(repo);

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(path.join(dist, "demo"), { recursive: true });
fs.mkdirSync(path.join(dist, "brand"), { recursive: true });

/* The films, their captions and the Board pictures (media/film.json), first,
   so a missing or different film stops the build before anything else runs. */
const films = writeFilmData(process.argv.includes("--no-films"));

/* The task icons the demo's cards draw, which the Viewer asks a route for. */
const ICONS = ["file-text", "key-round", "repeat", "book-open", "list-ordered", "receipt-text", "layout-grid", "calculator", "wifi-off", "gauge", "shield-check", "download", "scroll-text", "mail", "archive", "activity", "database", "timer"];
fs.writeFileSync(path.join(here, "demo/taskIcons.json"), `${JSON.stringify(await taskIconNodes(ICONS))}\n`);

const SERVER_DIRECTIVE = /^\s*(?:\/\/[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*["']use server["']/;
const bundle = await Bun.build({
  entrypoints: [path.join(here, "demo/demo.tsx")],
  outdir: path.join(dist, "demo"),
  target: "browser",
  minify: process.env.DEMO_DEBUG !== "1",
  naming: "[name].[ext]",
  define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
  plugins: [{
    name: "server-action-stubs",
    setup(build) {
      build.onLoad({ filter: /\/src\/.*\.tsx?$/ }, (args) => {
        if (args.path.endsWith(LOOP_ASSET_MODULE)) return { contents: DEMO_LOOP_ASSET_SOURCE, loader: "ts" };
        const source = fs.readFileSync(args.path, "utf8");
        const loader = args.path.endsWith(".tsx") ? "tsx" : "ts";
        if (!SERVER_DIRECTIVE.test(source)) return { contents: source, loader };
        const names = [...source.matchAll(/^export\s+(?:async\s+)?(?:function\s*\*?|const|let)\s+(\w+)/gm)].map((match) => match[1]);
        return { contents: names.map((name) => `export async function ${name}() { return {}; }`).join("\n"), loader: "ts" };
      });
    },
  }],
});
if (!bundle.success) {
  for (const log of bundle.logs) console.error(log);
  process.exit(1);
}

/* The product's stylesheet, always in its dark palette: the demo sits on a dark page. */
const globals = path.join(repo, "src/app/globals.css");
const compiled = await postcss([tailwind()]).process(fs.readFileSync(globals, "utf8"), { from: globals });
fs.writeFileSync(path.join(dist, "demo/viewer.css"), compiled.css.replaceAll("(prefers-color-scheme: dark)", "all").replaceAll("(prefers-color-scheme:dark)", "all"));

fs.writeFileSync(path.join(dist, "demo/index.html"), `<!doctype html>
<html lang="en" class="h-full antialiased" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<title>Delegatus demo</title>
<script>${ROLE_FRAME_BOOT_SCRIPT}</script>
<link rel="stylesheet" href="viewer.css">
<style>html,body{background:var(--color-canvas)}</style>
</head>
<body class="h-dvh overflow-hidden font-sans text-[15px]">
<div id="root" style="height:100dvh;display:flex;flex-direction:column"></div>
<script type="module" src="demo.js"></script>
</body>
</html>
`);

/* The page, with its repository-relative references rewritten to local copies. */
for (const file of ["index.html", "styles.css", "copy.js", "film.js", "mascot.js", "main.js"]) {
  let text = fs.readFileSync(path.join(here, file), "utf8");
  for (const match of text.matchAll(/\.\.\/\.\.\/public\/brand\/([\w-]+(?:\/[\w-]+)*\.\w+)/g)) {
    fs.mkdirSync(path.dirname(path.join(dist, "brand", match[1]!)), { recursive: true });
    fs.copyFileSync(path.join(repo, "public/brand", match[1]!), path.join(dist, "brand", match[1]!));
  }
  text = text.split("../../public/brand/").join("brand/");
  fs.writeFileSync(path.join(dist, file), text);
}

/* The orchestrator's costume avatar, which the hero's seat and chat draw. It comes
   from the product's own drawing, so it follows the product on every build. */
fs.writeFileSync(path.join(dist, "brand/role-orchestrator.svg"), costumeSvg("orchestrator"));

/* The sounds the demo's Viewer requests at the site root. Without them every
   request answers 404 and the browser console fills with errors. */
const audio = copyDemoAudio(repo, dist);

const size = (file: string) => `${Math.round(fs.statSync(path.join(dist, file)).size / 1024)} KB`;
console.log(`landing/site/dist: demo.js ${size("demo/demo.js")}, viewer.css ${size("demo/viewer.css")}, ${audio.length} audio files, ${films}`);

type FilmEntry = { file: string; sha256: string; bytes: number; duration: number; chapters: number[]; captions: string };

function sha256(file: string): string {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  const chunk = Buffer.alloc(1 << 20);
  try {
    for (let read; (read = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0;) hash.update(chunk.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function writeFilmData(withoutFilms: boolean): string {
  const mediaSource = path.join(here, "media");
  const manifest = JSON.parse(fs.readFileSync(path.join(mediaSource, "film.json"), "utf8")) as Record<"en" | "uk", FilmEntry>;
  const folder = process.env.LANDING_MEDIA_DIR;
  const fail = (why: string) => {
    console.error(`landing build: ${why}
Set LANDING_MEDIA_DIR to the folder that holds ${Object.values(manifest).map((film) => film.file).join(" and ")} as landing/site/media/film.json describes them,
or build with --no-films for tests and CI (the page then shows the poster and no player).`);
    process.exit(1);
  };
  if (!withoutFilms && !folder) fail("LANDING_MEDIA_DIR is not set.");
  fs.mkdirSync(path.join(dist, "media"), { recursive: true });
  const data: Record<string, unknown> = {};
  let bytes = 0;
  for (const lang of ["en", "uk"] as const) {
    const film = manifest[lang];
    let src: string | null = null;
    if (!withoutFilms) {
      const source = path.resolve(folder!, film.file);
      if (!fs.existsSync(source)) fail(`${source} does not exist.`);
      const size = fs.statSync(source).size;
      if (size !== film.bytes) fail(`${source} has ${size} bytes; film.json expects ${film.bytes}.`);
      const digest = sha256(source);
      if (digest !== film.sha256) fail(`${source} has SHA-256 ${digest}; film.json expects ${film.sha256}.`);
      src = `media/${hashedName(film.file, digest)}`;
      fs.copyFileSync(source, path.join(dist, src));
      bytes += size;
    }
    const vtt = fs.readFileSync(path.join(mediaSource, film.captions), "utf8");
    const captions = `media/${hashedName(film.captions, createHash("sha256").update(vtt).digest("hex"))}`;
    fs.writeFileSync(path.join(dist, captions), vtt);
    const board = `board-${lang}.svg`;
    fs.copyFileSync(path.join(mediaSource, board), path.join(dist, board));
    data[lang] = { src, captions, duration: film.duration, chapters: film.chapters, transcript: chapterText(readCues(vtt), film.chapters) };
  }
  fs.writeFileSync(path.join(dist, "film-data.js"), `// Written by landing/site/build.ts from media/film.json and the captions.
window.DLG = window.DLG || {};
window.DLG.film = ${JSON.stringify(data, null, 2)};
`);
  return withoutFilms ? "no films (--no-films)" : `films ${Math.round(bytes / 1024 / 1024)} MB`;
}
