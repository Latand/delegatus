/** Used only inside the private export of a registered browser driver. The
 * parent owns receipt storage. A normal test run has no capture channel. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from "playwright-core";
import { pictureStamp } from "@/lib/reportMedia/lookup";

const build = process.env.LLV_RENDER_BUILD;
type Server = { bundle: string };
const origins = new Map<string, Server>();
const casts = new WeakMap<CDPSession, { valid: () => Server | undefined; frames: { data: string; time: number }[] }>();

/** Register only servers the fixture builder or the production build started.
 * A recycled port gets a different identity. */
export function driverServer(base: string, inputs: () => readonly (string | Uint8Array)[]) {
  if (!build) return () => {};
  const origin = new URL(base).origin;
  const hash = createHash("sha256").update(build);
  const chunks = inputs();
  if (!chunks.length) throw new Error("missing renderer input");
  for (const chunk of chunks) hash.update(createHash("sha256").update(chunk).digest());
  const token = { bundle: hash.digest("hex") };
  if (origins.size >= 128) throw new Error("too many material servers");
  origins.set(origin, token);
  return () => { if (origins.get(origin) === token) origins.delete(origin); };
}

function emit(file: string, digest: string, producer: string, server: Server) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > 64 * 1024 * 1024) return;
  const row = { build, bundle: server.bundle, file: path.resolve(file), stamp: pictureStamp(stat), digest, producer };
  const bytes = Buffer.from(Buffer.from(JSON.stringify(row)).toString("base64") + "\n");
  for (let at = 0; at < bytes.length;) {
    const written = fs.writeSync(3, bytes, at, bytes.length - at);
    if (!written) throw new Error("material channel closed");
    at += written;
  }
}

// A video is hashed only after the recorder or encoder has closed its own
// fresh destination. The parent's second hash checks the actual exported file.
function finishVideo(temp: string, target: string, producer: string, server: Server) {
  const hash = createHash("sha256");
  const block = Buffer.alloc(256 * 1024);
  const fd = fs.openSync(temp, "r");
  try {
    if (fs.fstatSync(fd).size > 64 * 1024 * 1024) throw new Error("material video too large");
    for (;;) {
      const n = fs.readSync(fd, block, 0, block.length, null);
      if (!n) break;
      hash.update(block.subarray(0, n));
    }
  } finally { fs.closeSync(fd); }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.renameSync(temp, target);
  emit(target, hash.digest("hex"), producer, server);
}

function bindPage(page: Page) {
  let token: Server | undefined;
  let invalid = false;
  page.on("framenavigated", frame => {
    if (frame !== page.mainFrame() || frame.url() === "about:blank" && !token) return;
    const next = origins.get(new URL(frame.url()).origin);
    if (!next || token && token !== next) invalid = true;
    token = next;
  });
  const valid = () => !invalid && token && origins.get(new URL(page.url()).origin) === token ? token : undefined;
  const screenshot = page.screenshot.bind(page);
  page.screenshot = async options => {
    const started = valid();
    const bytes = await screenshot(options);
    if (started && started === valid() && options?.path) emit(options.path, createHash("sha256").update(bytes).digest("hex"), "screenshot", started);
    return bytes;
  };
  const video = page.video();
  if (video) {
    const save = video.saveAs.bind(video);
    video.saveAs = async target => {
      const started = valid();
      if (!started) return save(target);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "video-"));
      try {
        const file = path.join(dir, "recording.webm");
        await save(file);
        if (valid() !== started) throw new Error("recording changed origin");
        finishVideo(file, target, "playwright", started);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    };
  }
  return valid;
}

function bindContext(context: BrowserContext) {
  const pages = new WeakMap<Page, () => Server | undefined>();
  context.on("page", page => { pages.set(page, bindPage(page)); });
  const create = context.newCDPSession.bind(context);
  context.newCDPSession = async target => {
    const session = await create(target);
    const valid = pages.get(target as Page);
    if (valid) {
      const frames: { data: string; time: number }[] = [];
      casts.set(session, { frames, valid });
      let bytes = 0;
      session.on("Page.screencastFrame", event => {
        bytes += event.data.length;
        if (!valid() || bytes > 128 * 1024 * 1024 || frames.length >= 4096) {
          casts.delete(session);
          frames.length = 0;
        } else if (casts.has(session)) frames.push({ data: event.data, time: (event.metadata.timestamp ?? 0) * 1000 });
      });
    }
    return session;
  };
  for (const page of context.pages()) pages.set(page, bindPage(page));
  return context;
}

function bindBrowser(browser: Browser) {
  const open = browser.newContext.bind(browser);
  browser.newContext = async options => bindContext(await open(options));
  return browser;
}

const launch = async (...args: Parameters<typeof chromium.launch>) => bindBrowser(await chromium.launch(...args));
const connect = async (...args: Parameters<typeof chromium.connect>) => bindBrowser(await chromium.connect(...args));
const persistent = async (...args: Parameters<typeof chromium.launchPersistentContext>) =>
  bindContext(await chromium.launchPersistentContext(...args));
export const evidenceChromium = build ? new Proxy(chromium, {
  get: (target, key) => key === "launch" ? launch : key === "connect" ? connect : key === "launchPersistentContext" ? persistent : Reflect.get(target, key, target),
}) : chromium;

/** Only actual CDP frames from this session enter the private encoder. */
export async function encodeEvidenceCast(session: CDPSession, frameDir: string, target: string) {
  const encode = (input: string, output: string) => promisify(execFile)("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat",
    "-safe", "0", "-i", path.join(input, "frames.txt"), "-fps_mode", "passthrough", "-c:v", "libvpx-vp9", "-crf", "32", "-b:v", "0", output]);
  if (!build) { await encode(frameDir, target); return; }
  const cast = casts.get(session);
  casts.delete(session);
  const server = cast?.valid();
  if (!cast || !server || !cast.frames.length) throw new Error("unbound screencast");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-"));
  try {
    const lines = cast.frames.map((frame, i) => {
      fs.writeFileSync(path.join(dir, i + ".jpg"), Buffer.from(frame.data, "base64"));
      const duration = Math.max(0.001, ((cast.frames[i + 1]?.time ?? frame.time + 40) - frame.time) / 1000);
      return "file '" + i + ".jpg'\noption framerate 1000\nduration " + duration;
    });
    fs.writeFileSync(path.join(dir, "frames.txt"), lines.join("\n") + "\n");
    const file = path.join(dir, "cast.webm");
    await encode(dir, file);
    finishVideo(file, target, "screencast", server);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
