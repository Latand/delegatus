import { createHash } from "node:crypto";
import { stageMention } from "./mention";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { confirmedPicture, MATERIAL_HEADER } from "@/lib/artifact/materialSource";
import { NextRequest } from "next/server";

import { keptPictureProject, readablePlace } from "@/lib/artifact/localFile";

import { keptReportPicture, reportMediaRoot, reportMediaRows } from "./lookup";
import { recordTexts, writtenPicturePaths } from "./paths";
import { observePictures, keepReportPictures, reportMediaLimits, reportMediaTempRoots, reportPicturePaths, type ReportMediaLimits } from "./store";

const { GET: image } = await import("@/app/api/image/route");
const { GET: artifact } = await import("@/app/api/artifact/route");

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const OTHER_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const DAY = 86_400_000;
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "llv-report-media-")));
const saved = { home: process.env.HOME, cache: process.env.XDG_CACHE_HOME, state: process.env.LLV_STATE_DIR, roots: process.env.LLV_EVIDENCE_ROOTS, temp: process.env.LLV_REPORT_MEDIA_TEMP_ROOTS };
let checkout = "";
let elsewhere = "";
let temp = "";

/** A lane checkout the path routes serve, and a state directory beside it. */
beforeEach(() => {
  const root = fs.mkdtempSync(path.join(sandbox, "case-"));
  checkout = path.join(root, "lanes", "repo-pipeline-ab12cd34");
  elsewhere = path.join(root, "elsewhere");
  temp = path.join(root, "tmp");
  const state = path.join(root, "state");
  for (const dir of [checkout, elsewhere, temp, state]) fs.mkdirSync(dir, { recursive: true });
  /* The suite's own directories lie in the OS temp directory; the store is
     told which one stands for it. */
  process.env.LLV_REPORT_MEDIA_TEMP_ROOTS = temp;
  process.env.HOME = path.join(root, "home");
  process.env.XDG_CACHE_HOME = path.join(root, "cache");
  process.env.LLV_STATE_DIR = state;
  process.env.LLV_EVIDENCE_ROOTS = path.join(state, "evidence");
  known([checkout]);
});
afterEach(() => {
  for (const [name, value] of [["HOME", saved.home], ["XDG_CACHE_HOME", saved.cache], ["LLV_STATE_DIR", saved.state], ["LLV_EVIDENCE_ROOTS", saved.roots], ["LLV_REPORT_MEDIA_TEMP_ROOTS", saved.temp]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

function known(roots: string[]): void {
  fs.writeFileSync(path.join(process.env.LLV_STATE_DIR!, "project-catalog.json"),
    JSON.stringify({ files: Object.fromEntries(roots.map((root, at) => [`fixture-${at}`, { cwd: root, projectRoot: root }])) }));
}

function picture(name: string, bytes: Buffer = PNG, dir: string = checkout): string {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}

/** The lane ends: its checkout is removed and is no longer a known project. */
function retire(): void {
  fs.rmSync(checkout, { recursive: true, force: true });
  known([]);
}

async function served(file: string): Promise<{ status: number; bytes: Buffer }> {
  const response = await image(new NextRequest(`http://127.0.0.1:8898/api/image?path=${encodeURIComponent(file)}`, { headers: { host: "127.0.0.1" } }));
  return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
}

const limits = (over: Partial<ReportMediaLimits> = {}): ReportMediaLimits => ({ ...reportMediaLimits({}), ...over });
const storedFiles = () => fs.readdirSync(reportMediaRoot()).filter((name) => /^[a-f0-9]{64}\./.test(name));

for (const spelling of ["hidden", "alias", "temp-folder", "temp-alias", "served-in-temp"]) {
  test(`hidden path policy never keeps picture ${spelling}`, async () => {
    const hidden = picture(".hidden-kept.png");
    const alias = path.join(checkout, "alias.png");
    fs.symlinkSync(hidden, alias);
    const tempHidden = picture("x/.cache/p.png", PNG, temp);
    const tempAlias = path.join(temp, "alias.png");
    fs.symlinkSync(tempHidden, tempAlias);
    if (spelling === "served-in-temp") process.env.LLV_REPORT_MEDIA_TEMP_ROOTS = `${temp}:${checkout}`;
    const paths: Record<string, string> = { hidden, alias, "temp-folder": tempHidden, "temp-alias": tempAlias, "served-in-temp": hidden };
    expect(await keepReportPictures([paths[spelling]!], { now: 1000, projectOf: () => null })).toEqual([]);
    expect(reportMediaRows()).toEqual([]);
  });
}

test("a picture a report names still loads by its checkout path after the checkout is removed", async () => {
  const shot = picture(".artifacts/hint/390-uk.png");
  const unnamed = picture(".artifacts/hint/unnamed.png", OTHER_PNG);
  await keepReportPictures([`Verified on a phone. Screenshot: ${shot}\n\n![again](${shot})`]);
  retire();
  const kept = await served(shot);
  expect(kept.status).toBe(200);
  expect(kept.bytes.equals(PNG)).toBeTrue();
  /* A picture no report named was never copied. */
  expect((await served(unnamed)).status).not.toBe(200);
  expect(storedFiles()).toHaveLength(1);
});

test("without a report naming it, the picture is gone with the checkout", async () => {
  const shot = picture(".artifacts/hint/390-uk.png");
  retire();
  expect((await served(shot)).status).not.toBe(200);
});

test("paths are read bare, as link targets, as file URLs and from the home shorthand, and relative tails are left alone", () => {
  const home = process.env.HOME!;
  expect(reportPicturePaths([
    "see /a/one.png, (/a/two.JPG) and `file:///a/three.webp`.",
    "![x](~/shots/four.png) relative .artifacts/five.png and docs/six.png stay",
    ...recordTexts({ summary: "\"/a/one.png\"", verdict: { status: "pass", findings: [{ text: "line\n/a/seven.gif" }] }, n: 3 }),
    null, undefined, "/a/notes.txt /a/clip.mp4",
    "Screenshot:/a/colon.png",
    "web https://host.example/a/eight.png and //host.example/nine.png are no local paths; /a/ten.png.bak is no picture; /a/eleven.png.",
  ])).toEqual(["/a/one.png", "/a/two.JPG", "/a/three.webp", path.join(home, "shots/four.png"), "/a/seven.gif", "/a/colon.png", "/a/eleven.png"]);
});

test("a picture in a named temp root that a report names is kept after the directory is swept", async () => {
  const shot = picture("claude-run/images/3.png", PNG, temp);
  expect((await served(shot)).status).toBe(403);
  expect(await keepReportPictures([`Operator screenshot: ${shot}`])).toEqual([shot]);
  expect((await served(shot)).bytes.equals(PNG)).toBeTrue();
  fs.rmSync(temp, { recursive: true, force: true });
  const kept = await served(shot);
  expect(kept.status).toBe(200);
  expect(kept.bytes.equals(PNG)).toBeTrue();
});

test("a picture the path routes refuse and no temp root holds is never copied or served, whatever names it", async () => {
  const personal = picture("pictures/private.png", PNG, elsewhere);
  const linked = path.join(temp, "linked.png");
  fs.symlinkSync(personal, linked);
  expect((await served(personal)).status).toBe(403);
  expect(await keepReportPictures([`${personal} ${linked} ![x](${personal})`], { lane: "ab12cd34", laneFinishedAt: () => null })).toEqual([]);
  expect(fs.existsSync(reportMediaRoot())).toBeFalse();
  expect((await served(personal)).status).toBe(403);
  expect((await served(linked)).status).toBe(403);
  /* A kept copy is not preferred to a served file, and stands in for nothing
     the store was not allowed to copy. */
  expect(readablePlace(personal)).toBe(personal);
});

test("a non-picture under a picture's name, an oversized picture and a file of another store are not copied", async () => {
  const renamed = picture("notes.png", Buffer.from("plain text\n"));
  const large = picture("large.png", Buffer.concat([PNG, Buffer.alloc(4096)]));
  const fenced = picture("round/frame.png", PNG, path.join(process.env.LLV_STATE_DIR!, "prototype-reviews"));
  process.env.LLV_REPORT_MEDIA_TEMP_ROOTS = `${temp}:${process.env.LLV_STATE_DIR!}`;
  const linked = path.join(checkout, "linked.png");
  fs.symlinkSync(fenced, linked);
  expect(await keepReportPictures([`${renamed} ${large} ${fenced} ${linked} ${path.join(checkout, "absent.png")}`], { limits: limits({ fileBytes: 1024 }) })).toEqual([]);
  expect(fs.existsSync(reportMediaRoot()) ? storedFiles() : []).toEqual([]);
  expect(keptReportPicture(fenced)).toBeNull();
});

test("the store never exceeds its total size: the longest-unnamed pictures leave first", async () => {
  const sizes = [0, 1, 2, 3].map((n) => Buffer.concat([PNG, Buffer.alloc(1000, n + 1)]));
  const shots = sizes.map((bytes, n) => picture(`shot-${n}.png`, bytes));
  const cap = limits({ totalBytes: sizes[0]!.length * 2 + 10 });
  for (const [n, shot] of shots.entries()) await keepReportPictures([shot], { now: 1000 + n, limits: cap });
  expect(storedFiles()).toHaveLength(2);
  expect(storedFiles().reduce((sum, name) => sum + fs.statSync(path.join(reportMediaRoot(), name)).size, 0)).toBeLessThanOrEqual(cap.totalBytes);
  retire();
  expect((await Promise.all(shots.map(served))).map((answer) => answer.status === 200)).toEqual([false, false, true, true]);
});

test("a copy that belongs to no lane stays the whole retention after its picture is found gone, however late that is", async () => {
  const early = picture("early.png");
  const late = picture("late.png", OTHER_PNG);
  const start = 1_000_000;
  const tick = (day: number) => keepReportPictures([picture(`tick-${day}.png`, Buffer.concat([PNG, Buffer.alloc(8, day)]), temp)], { now: start + day * DAY });
  await keepReportPictures([`${early} ${late}`], { now: start });
  fs.rmSync(early);
  /* Gone on the first day; the store looks once the retention has passed
     since the mention, and counts the retention from that look. */
  await tick(6);
  await tick(8);
  expect(keptReportPicture(early)).not.toBeNull();
  await tick(14);
  expect(keptReportPicture(early)).not.toBeNull();
  await tick(16);
  expect(keptReportPicture(early)).toBeNull();
  /* Removed on the thirteenth day, just before a look would have aged it out. */
  expect(keptReportPicture(late)).not.toBeNull();
  fs.rmSync(late);
  await tick(17);
  await tick(23);
  expect(keptReportPicture(late)).not.toBeNull();
  await tick(25);
  expect(keptReportPicture(late)).toBeNull();
});

test("a lane's pictures stay while the lane runs and leave the retention after it finished", async () => {
  const shot = picture(".artifacts/lane.png");
  const start = 1_000_000;
  let finishedAt: number | null = null;
  const laneFinishedAt = (lane: string) => lane === "ab12cd34" ? finishedAt : undefined;
  await keepReportPictures([shot], { lane: "ab12cd34", now: start, laneFinishedAt });
  retire();
  /* Weeks into a running lane, a later write applies the limits. */
  await keepReportPictures([picture("x.png", OTHER_PNG, temp)], { now: start + 30 * DAY, laneFinishedAt });
  expect(keptReportPicture(shot)).not.toBeNull();
  finishedAt = start + 31 * DAY;
  await keepReportPictures([picture("y.png", OTHER_PNG, temp)], { now: start + 37 * DAY, laneFinishedAt });
  expect(keptReportPicture(shot)).not.toBeNull();
  await keepReportPictures([picture("z.png", OTHER_PNG, temp)], { now: start + 39 * DAY, laneFinishedAt });
  expect(keptReportPicture(shot)).toBeNull();
});

test("two paths with the same bytes share one copy, and a picture written again under its path is replaced", async () => {
  const first = picture("a.png");
  const second = picture("b.png");
  await keepReportPictures([`${first} ${second}`], { now: 1 });
  expect(storedFiles()).toHaveLength(1);
  fs.writeFileSync(first, OTHER_PNG);
  await keepReportPictures([first], { now: 2 });
  expect(reportMediaRows().map((row) => row.path).sort()).toEqual([first, second]);
  retire();
  expect((await served(first)).bytes.equals(OTHER_PNG)).toBeTrue();
  expect((await served(second)).bytes.equals(PNG)).toBeTrue();
});

test("the limits read their variables and fall back on a value that is no positive number", () => {
  expect(reportMediaLimits({})).toEqual({ totalBytes: 1024 ** 3, fileBytes: 16 * 1024 ** 2, retentionMs: 7 * DAY });
  expect(reportMediaLimits({ LLV_REPORT_MEDIA_MAX_BYTES: "5000", LLV_REPORT_MEDIA_MAX_FILE_BYTES: "100", LLV_REPORT_MEDIA_RETENTION_DAYS: "0.5" }))
    .toEqual({ totalBytes: 5000, fileBytes: 100, retentionMs: DAY / 2 });
  expect(reportMediaLimits({ LLV_REPORT_MEDIA_MAX_BYTES: "none", LLV_REPORT_MEDIA_RETENTION_DAYS: "-1" }).totalBytes).toBe(1024 ** 3);
});

test("a picture already kept as it is costs no second copy, and a status-only write of its text no write at all", async () => {
  const shot = picture("same.png");
  await keepReportPictures([shot], { now: 1_000 });
  const index = path.join(reportMediaRoot(), "index.json");
  const copy = keptReportPicture(shot)!;
  const stamps = () => [fs.statSync(index).ino, fs.statSync(copy).ino];
  const before = stamps();
  expect(await keepReportPictures([shot], { now: 2_000 })).toEqual([shot]);
  expect(stamps()).toEqual(before);
  /* Named again much later: the mention is recorded, the bytes are not copied again. */
  expect(await keepReportPictures([shot], { now: 1_000 + 2 * 3_600_000 })).toEqual([shot]);
  expect(fs.statSync(copy).ino).toBe(before[1]!);
  expect(reportMediaRows().find((row) => row.path === shot)!.at).toBe(1_000 + 2 * 3_600_000);
});

test("many named paths that may not be copied do not use up the pictures one record may add", async () => {
  const refused = Array.from({ length: 80 }, (_, n) => path.join(elsewhere, `refused-${n}.png`));
  const shot = picture("after-many.png");
  expect(await keepReportPictures([`${refused.join(" ")} ${shot}`])).toEqual([shot]);
});

test("a long run of slashes and punctuation is read in bounded time", () => {
  const started = performance.now();
  expect(writtenPicturePaths(["+/".repeat(60_000)])).toEqual([]);
  expect(writtenPicturePaths([`${"/a".repeat(40_000)}.png`])).toEqual([]);
  expect(performance.now() - started).toBeLessThan(2_000);
});

test("an index that cannot be read is set aside: the copies stay and the next write rebuilds it", async () => {
  const first = picture("first.png");
  await keepReportPictures([first], { now: 1_000 });
  const copy = keptReportPicture(first)!;
  fs.writeFileSync(path.join(reportMediaRoot(), "index.json"), "{ not an index");
  expect(keptReportPicture(first)).toBeNull();
  const second = picture("second.png", OTHER_PNG);
  expect(await keepReportPictures([second], { now: 2_000 })).toEqual([second]);
  expect(fs.existsSync(copy)).toBeTrue();
  expect(fs.existsSync(path.join(reportMediaRoot(), "index.unreadable"))).toBeTrue();
  /* Naming the first picture again finds its bytes already there. */
  expect(await keepReportPictures([first], { now: 3_000 })).toEqual([first]);
  expect(keptReportPicture(first)).toBe(copy);
});

test("a kept copy answers for the project its picture lay in", async () => {
  const shot = picture(".artifacts/member.png");
  await keepReportPictures([shot], { projectOf: (directory) => directory.startsWith(checkout) ? "project-a" : null });
  const loose = picture("loose.png", OTHER_PNG, temp);
  await keepReportPictures([loose], { projectOf: () => null });
  /* Read where it lies, its own directory says; the copy says what was recorded. */
  expect(keptPictureProject(shot, readablePlace(shot))).toBeUndefined();
  retire();
  expect(keptPictureProject(shot, readablePlace(shot))).toBe("project-a");
  expect(keptPictureProject(loose, readablePlace(loose))).toBeNull();
});

test("the temp roots are the service's temp directory and /tmp unless named, and never the filesystem root", () => {
  expect(reportMediaTempRoots({})).toContain("/tmp");
  expect(reportMediaTempRoots({ LLV_REPORT_MEDIA_TEMP_ROOTS: "/scratch/a: /scratch/b :relative:/" })).toEqual(["/scratch/a", "/scratch/b"]);
  expect(reportMediaTempRoots({ LLV_REPORT_MEDIA_TEMP_ROOTS: "" })).toEqual([]);
});

test("the store is read for rasters and is no evidence root agents are sent to", async () => {
  const { evidenceRoots, lexicalAllowedRoots } = await import("@/lib/artifact/localFile");
  process.env.LLV_EVIDENCE_ROOTS = "";
  expect(evidenceRoots()).toEqual([]);
  expect(lexicalAllowedRoots().evidence).toEqual([reportMediaRoot()]);
});

for (const proof of [undefined, 1]) {
  test(`legacy copy proof ${proof ?? "absent"} needs a fresh admitted copy before source proof is recorded`, async () => {
    const shot = picture("public-picture.png");
    await keepReportPictures([shot], { now: 1000, projectOf: () => null });
    const index = path.join(reportMediaRoot(), "index.json");
    const rows = JSON.parse(fs.readFileSync(index, "utf8"));
    expect(rows[0].hiddenPathPolicy).toBe(2);
    if (proof === undefined) delete rows[0].hiddenPathPolicy;
    else rows[0].hiddenPathPolicy = proof;
    // Matching size and mtime cannot certify old bytes after an alias retarget.
    const legacyCopy = path.join(reportMediaRoot(), rows[0].file);
    fs.writeFileSync(legacyCopy, OTHER_PNG);
    fs.writeFileSync(index, JSON.stringify(rows));
    expect(keptReportPicture(shot)).toBeNull();
    expect(await keepReportPictures([shot], { now: 2000, projectOf: () => null })).toEqual([shot]);
    expect(reportMediaRows()[0]!.hiddenPathPolicy).toBe(2);
    fs.unlinkSync(shot);
    const res = await served(shot);
    expect(res.status).toBe(200);
    expect(res.bytes).toEqual(PNG);
    // The fresh copy holds the admitted bytes. Its own cache path names no
    // row, so the route refuses it and the picture is read by its path.
    const copy = keptReportPicture(shot)!;
    expect(fs.readFileSync(copy)).toEqual(PNG);
    expect((await served(copy)).status).toBe(403);
  });
}

test("live and retained pictures prove the displayed bytes on both routes; replacements and forged inputs fail closed", async () => {
  const shot = picture("gallery.png");
  const read = async (route: "image" | "artifact", file = shot) => {
    const url = "http://127.0.0.1:8898/api/" + route + "?path=" + encodeURIComponent(file) + "&lane=ab12cd34&branch=trunk";
    const request = new NextRequest(url, { headers: { host: "127.0.0.1", [MATERIAL_HEADER]: "1" } });
    return route === "image" ? image(request) : artifact(request);
  };
  const routes = ["image", "artifact"] as const;
  const check = async () => {
    for (const route of routes) {
      const response = await read(route);
      expect(response.status).toBe(200);
      const proof = response.headers.get(MATERIAL_HEADER)!;
      expect(proof).not.toContain(shot);
      expect(proof).not.toContain("ab12cd34");
      expect(await confirmedPicture(response, await response.blob())).toEqual({ source: { kind: "unknown" } });
      expect(await confirmedPicture(response, new Blob(["other bytes"]))).toBeUndefined();
    }
  };
  await keepReportPictures([shot], { now: 1000, projectOf: () => null });
  await check();
  // A hash URL cannot pick a source, even with caller-supplied lane labels.
  for (const route of routes) {
    const direct = await read(route, keptReportPicture(shot)!);
    expect(direct.headers.has(MATERIAL_HEADER)).toBe(false);
    await direct.arrayBuffer();
  }
  for (const mode of ["prototype", "done"]) {
    const url = "http://127.0.0.1:8898/api/image?path=" + encodeURIComponent(shot) + "&" + mode + "=absent&media=missing";
    const response = await image(new NextRequest(url, { headers: { host: "127.0.0.1", [MATERIAL_HEADER]: "1" } }));
    expect(response.ok).toBe(false);
    expect(response.headers.has(MATERIAL_HEADER)).toBe(false);
  }
  const prior = fs.statSync(shot);
  const replacement = picture("other.png", OTHER_PNG);
  fs.renameSync(replacement, shot);
  fs.utimesSync(shot, prior.atime, prior.mtime);
  for (const route of routes) {
    const current = await read(route);
    expect(Buffer.from(await current.arrayBuffer())).toEqual(PNG);
    const outside = await read(route, picture("outside.png", PNG, elsewhere));
    expect(outside.ok).toBe(false);
    expect(outside.headers.has(MATERIAL_HEADER)).toBe(false);
  }
  await keepReportPictures([shot], { now: 2000, projectOf: () => null });
  retire();
  await check();
  expect((await served(shot)).bytes).toEqual(OTHER_PNG);
});

test("old report rows have no source and unvalidated extra fields cannot escape through a kept copy", async () => {
  const file = picture("older.png");
  await keepReportPictures([file], { now: 1000 });
  const index = path.join(reportMediaRoot(), "index.json");
  const rows = JSON.parse(fs.readFileSync(index, "utf8"));
  delete rows[0].source;
  delete rows[0].stamp;
  fs.writeFileSync(index, JSON.stringify(rows));
  expect(keptReportPicture(file)).toBeTruthy();
  expect(reportMediaRows()[0]!.source).toBeUndefined();
  rows[0].stamp = "a".repeat(64);
  rows[0].source = { kind: "unknown", privatePath: file };
  fs.writeFileSync(index, JSON.stringify(rows));
  expect(keptReportPicture(file)).toBeNull();
});

test("removing the index invalidates a cached path even while its copy remains", async () => {
  const shot = picture("forgotten.png");
  await keepReportPictures([shot], { now: 1000, projectOf: () => null });
  const held = keptReportPicture(shot)!;
  expect(fs.existsSync(held)).toBe(true);
  fs.unlinkSync(path.join(reportMediaRoot(), "index.json"));
  expect(keptReportPicture(shot)).toBeNull();
  expect(fs.existsSync(held)).toBe(true);
});

test("chat capture admits only direct files under served roots", async () => {
  const shot = picture("direct.png");
  const link = path.join(checkout, "link.png");
  fs.symlinkSync(shot, link);
  const hard = path.join(checkout, "hard.png");
  fs.linkSync(picture("private.png", PNG, elsewhere), hard);
  const outside = picture("temporary.png", PNG, temp);
  const paths = [link, hard, outside, shot];
  expect(await keepReportPictures(paths, { now: 1000, projectOf: () => null, directOnly: true })).toEqual([shot]);
  expect(reportMediaRows().map(row => row.path)).toEqual([shot]);
});

test("two stage records keep the captured digest at the same path before and after deletion on both routes", async () => {
  const { withMaterialFixture } = await import("@/lib/artifact/materialFixture");
  await withMaterialFixture(async ({ lane, git, revision, render, evidence }) => {
    const file = path.join(evidence, "board.png");
    const { materialKey } = await import("@/lib/artifact/materialReceipts");
    const { pictureStamp } = await import("./lookup");
    const keys = new Map<number, string>();
    const save = (seq: number) => keepReportPictures([file], { mention: stageMention(lane.id, seq), lane: lane.id,
      expectedKeys: new Map([[file, keys.get(seq)!]]),
      laneFinishedAt: () => null, projectOf: () => lane.project, now: 1000 });
    const read = (route: "image" | "artifact", mention: string) => {
      const url = "http://127.0.0.1/api/" + route + "?path=" + encodeURIComponent(file) + "&mention=" + mention;
      return (route === "image" ? image : artifact)(new NextRequest(url, { headers: { host: "127.0.0.1", [MATERIAL_HEADER]: "1" } }));
    };
    await render(file, PNG);
    keys.set(1, materialKey(lane, file, pictureStamp(fs.statSync(file)), createHash("sha256").update(PNG).digest("hex")));
    expect(await save(1)).toEqual([file]);
    git(lane.worktreeDir, "commit", "-q", "--allow-empty", "-m", "second");
    const second = git(lane.worktreeDir, "rev-parse", "HEAD");
    await render(file, OTHER_PNG);
    keys.set(2, materialKey(lane, file, pictureStamp(fs.statSync(file)), createHash("sha256").update(OTHER_PNG).digest("hex")));
    expect(await save(2)).toEqual([file]);
    expect(await save(1)).toEqual([file]);
    expect(reportMediaRows()).toHaveLength(2);
    const check = async () => {
      for (const route of ["image", "artifact"] as const) {
        for (const [seq, expected, sha] of [[1, PNG, revision], [2, OTHER_PNG, second]] as const) {
          const answer = await read(route, stageMention(lane.id, seq));
          expect(answer.status).toBe(200);
          const blob = await answer.blob();
          expect(Buffer.from(await blob.arrayBuffer())).toEqual(expected);
          expect(await confirmedPicture(answer, blob, null)).toMatchObject({ source: { kind: "checkout", revision: sha, lane: lane.id } });
          expect(await confirmedPicture(answer, new Blob([Uint8Array.from(seq === 1 ? OTHER_PNG : PNG)]), null)).toBeUndefined();
        }
        for (const hostile of ["invalid", stageMention(lane.id, 3), stageMention("ab12cd35", 1), stageMention(lane.id, 1) + "&mention=x"]) {
          const refused = await read(route, hostile);
          expect(refused.status).toBe(404);
          expect(refused.headers.has(MATERIAL_HEADER)).toBe(false);
        }
      }
    };
    await check();
    fs.unlinkSync(file);
    await check();
    fs.writeFileSync(file, Buffer.concat([PNG, Buffer.from("third")]));
    await check();
    const first = reportMediaRows().find(row => row.mention === stageMention(lane.id, 1))!;
    const index = path.join(reportMediaRoot(), "index.json");
    const rows = JSON.parse(fs.readFileSync(index, "utf8"));
    const old = rows.find((row: { mention: string }) => row.mention === first.mention);
    old.source.revision = second;
    fs.writeFileSync(index, JSON.stringify(rows));
    for (const route of ["image", "artifact"] as const) {
      const altered = await read(route, first.mention!);
      expect(await confirmedPicture(altered, await altered.blob(), null)).toEqual({ source: { kind: "unknown" } });
    }
    fs.writeFileSync(path.join(reportMediaRoot(), first.file), OTHER_PNG);
    for (const route of ["image", "artifact"] as const) {
      const refused = await read(route, first.mention!);
      expect(refused.ok).toBe(false);
      expect(refused.headers.has(MATERIAL_HEADER)).toBe(false);
    }
  });
});

test("event admission rejects replacement before the first copy and seals unavailable and evicted mentions", async () => {
  const shot = picture("overwritten.png");
  const observed = await observePictures([shot]);
  expect(observed.has(shot)).toBe(true);
  fs.writeFileSync(shot, OTHER_PNG);
  const a = stageMention("ab12cd34", 41), b = stageMention("ab12cd34", 42);
  const options = { now: 1000, projectOf: () => "first", laneFinishedAt: () => null };
  expect(await keepReportPictures([shot], { ...options, observed, mention: a })).toEqual([]);
  expect(await keepReportPictures([shot], { ...options, mention: a })).toEqual([]);
  expect(await keepReportPictures([shot], { ...options, mention: b })).toEqual([shot]);
  const next = picture("replacement.png");
  await keepReportPictures([next], { ...options, now: 2000, limits: { totalBytes: PNG.length, fileBytes: 1024, retentionMs: DAY } });
  expect(reportMediaRows().some(row => row.mention === b)).toBe(false);
  fs.writeFileSync(shot, PNG);
  expect(await keepReportPictures([shot], { ...options, mention: b })).toEqual([]);
  for (const route of [image, artifact]) {
    const endpoint = route === image ? "image" : "artifact";
    const response = await route(new NextRequest("http://localhost/api/" + endpoint + "?path=" + encodeURIComponent(shot) + "&mention=" + b + "&live=1",
      { headers: { host: "localhost", [MATERIAL_HEADER]: "1" } }));
    expect(response.status).toBe(404);
  }
});

test("the final custody read and both renames hold the SQLite writer against a second connection", async () => {
  const { AgentRegistry } = await import("@/lib/agent/registry");
  const file = path.join(process.env.LLV_STATE_DIR!, "media-registry.json");
  const primary = new AgentRegistry(file, undefined, undefined, { sqliteMode: "sqlite" });
  const successor = new AgentRegistry(file, undefined, undefined, { sqliteMode: "sqlite" });
  const legacy = new AgentRegistry(file + ".legacy", undefined, undefined, { sqliteMode: "off" });
  const mention = stageMention("ab12cd34", 43);
  const shot = picture("custody.png");
  const events: string[] = [];
  let writing = false;
  const claim = () => successor.deliveryWriteNow({ label: "media.chat" }, () => events.push("handoff"), { recordRefusal: false });
  try {
    await expect(legacy.publishHostPictures(() => events.push("unexpected"))).rejects.toThrow("unavailable");
    const kept = await keepReportPictures([shot], { now: 1000, mention, projectOf: () => "first", laneFinishedAt: () => null,
      commitAsOwner: publish => primary.publishHostPictures(() => {
        writing = true;
        try {
          publish();
          expect(reportMediaRows().find(row => row.mention === mention)?.path).toBe(shot);
          events.push("index");
        } finally { writing = false; }
      }),
      stillOwned: () => {
        if (writing) {
          const owner = !events.includes("handoff");
          events.push("checked");
          expect(claim().acquired).toBe(false);
          return owner;
        }
        return true;
      },
    });
    expect(kept).toEqual([shot]);
    expect(claim().acquired).toBe(true);
    expect(events).toEqual(["checked", "index", "handoff"]);
  } finally { legacy.close(); successor.close(); primary.close(); }
});

test("malformed and full event ledgers refuse admission and release the report writer", async () => {
  const { statePath } = await import("@/lib/configDir");
  const dir = statePath("material-events");
  fs.mkdirSync(dir, { recursive: true });
  const shot = picture("event-limit.png");
  const options = { now: 1000, projectOf: () => "first", laneFinishedAt: () => null };
  const mention = "aaa" + "f".repeat(61);
  const ledger = path.join(dir, "aaa");
  fs.writeFileSync(ledger, "broken");
  await expect(keepReportPictures([shot], { ...options, mention })).rejects.toThrow("invalid material event ledger");
  fs.writeFileSync(ledger, Array.from({ length: 4096 }, (_, index) => "aaa" + index.toString(16).padStart(61, "0") + "\n").join(""));
  await expect(keepReportPictures([shot], { ...options, mention })).rejects.toThrow("material event ledger is full");
  expect(await keepReportPictures([shot], { ...options, mention: "b".repeat(64) })).toEqual([shot]);
  expect(reportMediaRows().map(row => row.mention)).toEqual(["b".repeat(64)]);
});

test("LAN verification without Web Crypto agrees at padding and yield boundaries", async () => {
  for (const size of [55, 56, 64, 256 * 1024, 512 * 1024 + 1]) {
    const bytes = Buffer.alloc(size, 0x9e);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const source = { kind: "checkout", digest: sha256, lane: "ab12cd34", revision: "a".repeat(40),
      branch: "pipeline/layout-ab12cd34", tree: "clean" } as const;
    const response = new Response(null, { headers: { [MATERIAL_HEADER]: JSON.stringify({ sha256, source }) } });
    expect(await confirmedPicture(response, new Blob([bytes]), null)).toEqual({ source });
    bytes[size - 1] = 0;
    expect(await confirmedPicture(response, new Blob([bytes]), null)).toBeUndefined();
  }
});

test("the admission cutoff also rejects a reused address with different bytes", async () => {
  const name = createHash("sha256").update(PNG).digest("hex") + "-0-task.png";
  const addressed = picture(name, OTHER_PNG);
  const options = { now: 1000, projectOf: () => "first", laneFinishedAt: () => null };
  const failed = stageMention("ab12cd34", 51);
  expect(await keepReportPictures([addressed], { ...options, mention: failed })).toEqual([]);
  fs.writeFileSync(addressed, PNG);
  expect(await keepReportPictures([addressed], { ...options, mention: failed })).toEqual([]);
  expect(await keepReportPictures([addressed], { ...options, mention: stageMention("ab12cd34", 52) })).toEqual([addressed]);
});

test("an ordinary current file, an obsolete URL and a bound picture never select each other's bytes", async () => {
  const file = picture("again.png");
  const mention = stageMention("ab12cd34", 72);
  await keepReportPictures([file], { mention, now: 1000, projectOf: () => "first", laneFinishedAt: () => null });
  fs.writeFileSync(file, OTHER_PNG);
  for (const [name, handler] of [["image", image], ["artifact", artifact]] as const) {
    const read = (suffix: string) => handler(new NextRequest("http://localhost/api/" + name + "?path=" + encodeURIComponent(file) + suffix,
      { headers: { host: "localhost", [MATERIAL_HEADER]: "1" } }));
    const live = await read("&live=1");
    expect(live.headers.has(MATERIAL_HEADER)).toBe(false);
    expect(Buffer.from(await live.arrayBuffer())).toEqual(OTHER_PNG);
    const original = await read("&mention=" + mention);
    expect(Buffer.from(await original.arrayBuffer())).toEqual(PNG);
    for (const suffix of ["", "&live=1&live=1", "&mention=unavailable-write&live=1", "&mention=" + mention + "&path=other.png",
      "&mention=" + mention + "&prototype=other", "&mention=" + mention + "&done=other"]) {
      const denied = await read(suffix);
      expect(denied.status).toBe(404);
      expect(denied.headers.has(MATERIAL_HEADER)).toBe(false);
    }
  }
});

test("pre-mention history serves A or refuses, while explicit live still requires current access", async () => {
  const shot = picture("legacy.png");
  await keepReportPictures([shot], { now: 1000, projectOf: () => "first", laneFinishedAt: () => null });
  const copy = keptReportPicture(shot)!;
  fs.writeFileSync(shot, OTHER_PNG);
  for (const [route, handler] of [["image", image], ["artifact", artifact]] as const) {
    const read = (suffix: string) => handler(new NextRequest("http://localhost/api/" + route + "?path=" + encodeURIComponent(shot) + suffix,
      { headers: { host: "localhost" } }));
    expect(Buffer.from(await (await read("")).arrayBuffer())).toEqual(PNG);
    expect(Buffer.from(await (await read("&live=1")).arrayBuffer())).toEqual(OTHER_PNG);
    for (const extra of ["&media=x", "&pictureTask=x", "&side=before", "&binding=x", "&live=1&live=1"]) {
      expect((await read(extra)).ok).toBe(false);
    }
    /* A feed's taskId is the member grant: it selects nothing for the operator. */
    expect(Buffer.from(await (await read("&taskId=x")).arrayBuffer())).toEqual(PNG);
  }
  fs.unlinkSync(copy);
  expect((await served(shot)).status).toBe(404);
});

test.each([5, 6])("an old %i-field self report cannot earn reach from an intact copy", async fields => {
  const shot = picture("legacy-source.png");
  const mention = stageMention("ab12cd34", 81);
  await keepReportPictures([shot], { mention, now: 1000, projectOf: () => "first", laneFinishedAt: () => null });
  const index = path.join(reportMediaRoot(), "index.json");
  const rows = JSON.parse(fs.readFileSync(index, "utf8"));
  rows[0].lane = "ab12cd34";
  rows[0].source = { kind: "checkout", lane: rows[0].lane, branch: "pipeline/layout-ab12cd34", revision: "a".repeat(40),
    tree: "clean", ...(fields === 6 ? { digest: rows[0].file.slice(0, 64) } : {}) };
  fs.writeFileSync(index, JSON.stringify(rows));
  expect(reportMediaRows()[0]!.source?.kind).not.toBe("checkout");
  for (const [route, handler] of [["image", image], ["artifact", artifact]] as const) {
    const response = await handler(new NextRequest("http://localhost/api/" + route + "?path=" + encodeURIComponent(shot) + "&mention=" + mention,
      { headers: { host: "localhost", [MATERIAL_HEADER]: "1" } }));
    expect(await confirmedPicture(response, await response.blob(), null)).toEqual({ source: { kind: "unknown" } });
  }
});

test("two sides survive independently and an intact index cannot replay a lost copy", async () => {
  const { preparePictureEvent } = await import("./event");
  const { pictureSelector, sideOutcome } = await import("./mention");
  const a = picture("left.png");
  const b = path.join(checkout, "right.png");
  const event = (await preparePictureEvent([a, b], Number.MAX_SAFE_INTEGER, { project: "first", conversation: null }))!;
  const selector = pictureSelector(event);
  expect(selector).toMatch(/^[a-f0-9]{64}$/);
  expect(sideOutcome(event, 0)).toBe(selector);
  expect(sideOutcome(event, 1)).toBe("unavailable-missing");
  fs.writeFileSync(b, OTHER_PNG);
  const retry = (replay: boolean) => keepReportPictures([a, b], { mention: selector, replay, now: 1000, projectOf: () => "first", laneFinishedAt: () => null });
  expect(await retry(true)).toEqual([a]);
  const copy = path.join(reportMediaRoot(), reportMediaRows()[0]!.file);
  fs.writeFileSync(copy, Buffer.alloc(PNG.length));
  expect(await retry(true)).toEqual([]);
  fs.unlinkSync(copy);
  expect(await retry(true)).toEqual([]);
  expect(await retry(false)).toEqual([]);
});

test("the admission cutoff rejects a later first stat, and commit can only publish the original copy", async () => {
  const shot = picture("ordinary.png");
  const options = { now: 1000, projectOf: () => "first", laneFinishedAt: () => null };
  const old = await observePictures([shot], false, 0);
  expect(await keepReportPictures([shot], { ...options, observed: old, mention: stageMention("ab12cd34", 91) })).toEqual([]);
  const observed = await observePictures([shot], false, Number.MAX_SAFE_INTEGER);
  expect(await keepReportPictures([shot], { ...options, observed, mention: stageMention("ab12cd34", 92),
    commitAsOwner: async publish => { fs.writeFileSync(shot, OTHER_PNG); publish(); } })).toEqual([shot]);
  expect(fs.readFileSync(path.join(reportMediaRoot(), reportMediaRows()[0]!.file))).toEqual(PNG);
});

test("a policy-one alias cannot borrow admission from another row with the same bytes", async () => {
  const shot = picture("alias.png");
  const other = picture("other.png");
  await keepReportPictures([shot, other], { now: 1000, projectOf: () => "first", laneFinishedAt: () => null });
  const index = path.join(reportMediaRoot(), "index.json");
  const rows = JSON.parse(fs.readFileSync(index, "utf8"));
  const alias = rows.find((row: { path: string }) => row.path === shot);
  alias.hiddenPathPolicy = 1;
  delete alias.source;
  fs.writeFileSync(index, JSON.stringify(rows));
  fs.unlinkSync(shot);
  for (const [route, handler] of [["image", image], ["artifact", artifact]] as const) {
    const read = (file: string) => handler(new NextRequest("http://localhost/api/" + route + "?path=" + encodeURIComponent(file),
      { headers: { host: "localhost" } }));
    expect((await read(shot)).status).toBe(403);
    expect(Buffer.from(await (await read(other)).arrayBuffer())).toEqual(PNG);
  }
});

test("report proof and Done both reject a complete authentic witness moved to an equal file", async () => {
  const { withMaterialFixture } = await import("@/lib/artifact/materialFixture");
  const { materialKey } = await import("@/lib/artifact/materialReceipts");
  const { pictureStamp } = await import("./lookup");
  const { copyDoneFrameSource } = await import("@/lib/done/source");
  await withMaterialFixture(async ({ lane, git, render, evidence }) => {
    const files = ["before.png", "after.png"].map(name => path.join(evidence, name));
    const digest = createHash("sha256").update(PNG).digest("hex");
    const keys = new Map<string, string>();
    for (const [i, file] of files.entries()) {
      if (i) git(lane.worktreeDir, "commit", "-q", "--allow-empty", "-m", "second");
      await render(file, PNG);
      keys.set(file, materialKey(lane, file, pictureStamp(fs.statSync(file)), digest));
    }
    const mention = stageMention(lane.id, 12);
    const options = { lane: lane.id, projectOf: () => lane.project, laneFinishedAt: () => null, now: 1000 };
    expect(await keepReportPictures(files, { ...options, expectedKeys: keys, mention })).toEqual(files);
    const staging = fs.mkdtempSync(path.join(evidence, "done-"));
    const src = (file: string) => "/api/image?" + new URLSearchParams({ path: file, mention });
    for (const file of files) expect((await copyDoneFrameSource(src(file), staging))?.source?.kind).toBe("checkout");
    const index = path.join(reportMediaRoot(), "index.json");
    const rows = JSON.parse(fs.readFileSync(index, "utf8"));
    const [a, b] = files.map(file => rows.find((row: { path: string }) => row.path === file));
    expect(a.witness.source.revision).not.toBe(b.witness.source.revision);
    [a.source, b.source] = [b.source, a.source];
    [a.witness, b.witness] = [b.witness, a.witness];
    [a.stamp, b.stamp] = [b.stamp, a.stamp];
    fs.writeFileSync(index, JSON.stringify(rows));
    for (const file of files) {
      const copied = await copyDoneFrameSource(src(file), staging);
      expect(copied?.id).toBe(digest);
      expect(copied?.source?.kind).not.toBe("checkout");
      for (const handler of [image, artifact]) {
        const url = src(file).replace("/api/image", handler === image ? "/api/image" : "/api/artifact");
        const response = await handler(new NextRequest("http://localhost" + url,
          { headers: { host: "localhost", [MATERIAL_HEADER]: "1" } }));
        expect(response.status).toBe(200);
        expect(await confirmedPicture(response, await response.blob(), null)).toEqual({ source: { kind: "unknown" } });
      }
    }
  });
}, 30000);

test("a failure after index commit preserves the exact result and releases the writer", async () => {
  const file = picture("committed.png");
  const options = { projectOf: () => "first", laneFinishedAt: () => null, now: 1000 };
  const mention = stageMention("ab12cd34", 74);
  const saved = await keepReportPictures([file], { ...options, mention, commitAsOwner: async publish => {
    publish();
    throw new Error("cleanup failed");
  } });
  expect(saved).toEqual([file]);
  expect(await keepReportPictures([file], { ...options, mention, replay: true })).toEqual(saved);
  expect(await keepReportPictures([file], { ...options, mention: stageMention("ab12cd34", 75) })).toEqual(saved);
});

test("old missing masks and all per-side reasons survive the bounded wire format", async () => {
  const { sideOutcome, pictureOutcome, materialOutcome } = await import("./mention");
  const selector = stageMention("ab12cd34", 76);
  expect(sideOutcome(selector + ".missing-0000000000000002", 1)).toBe("unavailable-missing");
  const reasons = ["unavailable-busy", "unavailable-changed", "unavailable-unprepared", "unavailable-unbound",
    "unavailable-missing", "unavailable-expired", "unavailable-write", "unavailable-owner", "unavailable-ledger"] as const;
  const paths = Array.from({ length: 64 }, (_, i) => String(i));
  const result = pictureOutcome(selector, paths, ["0"], new Map(paths.map((file, i) => [file, reasons[i % reasons.length]!])));
  expect(materialOutcome.test(result)).toBe(true);
  for (const [i] of paths.entries()) expect(sideOutcome(result, i)).toBe(i ? reasons[i % reasons.length]! : selector);
  expect(sideOutcome(result, 64)).toBe("unavailable-missing");
  expect(materialOutcome.test(result + "0")).toBe(false);
  expect(sideOutcome(selector + ".missing-sides-x", 1)).toBe("unavailable-unbound");
});

test("a prepared parent already substituted at the first observation cannot identify the original event", async () => {
  const { preparePictureEvent } = await import("./event");
  const { reportRecord } = await import("./lookup");
  const original = picture("original/frame.png", PNG);
  const replacement = picture("prepared/frame.png", OTHER_PNG);
  const cutoff = fs.statSync(replacement).ctimeMs;
  // The event has arrived. Neither directory has been observed. Moving
  // the prepared directory leaves the child's ctime equal to the cutoff.
  fs.renameSync(path.dirname(original), path.join(checkout, "past"));
  fs.renameSync(path.dirname(replacement), path.dirname(original));
  expect(fs.statSync(original).ctimeMs).toBe(cutoff);
  const event = await preparePictureEvent(original, cutoff, { project: "first", conversation: null });
  expect(event).toMatch(/^[a-f0-9]{64}$/);
  expect(reportRecord(original, event)).toMatchObject({ identity: "unavailable-unbound", source: { kind: "unknown" } });
  fs.unlinkSync(original);
  for (const [route, get] of [["image", image], ["artifact", artifact]] as const) {
    const params = new URLSearchParams({ path: original, mention: event! });
    const response = await get(new NextRequest("http://localhost/api/" + route + "?" + params, {
      headers: { host: "localhost", [MATERIAL_HEADER]: "1" },
    }));
    expect(response.status).toBe(200);
    const blob = await response.blob();
    expect(Buffer.from(await blob.arrayBuffer())).toEqual(OTHER_PNG);
    expect(await confirmedPicture(response, blob, null)).toEqual({ source: { kind: "unknown" } });
  }
});

test("task refusal storage admits every writer reason, seals a retry and reports corruption", async () => {
  const { saveTaskFailures, taskFailure } = await import("./taskFailure");
  const { statePath } = await import("@/lib/configDir");
  const mention = stageMention("ab12cd34", 77);
  const codes = ["unavailable-busy", "unavailable-changed", "unavailable-unprepared", "unavailable-unbound",
    "unavailable-missing", "unavailable-expired", "unavailable-write", "unavailable-owner", "unavailable-ledger"] as const;
  const keys = Array.from({ length: 64 }, (_, i) => stageMention("ab12cd34", i));
  const failures = Object.fromEntries(keys.map((key, i) => [key, codes[i % codes.length]!]));
  await expect(saveTaskFailures(mention, { "invalid": codes[0] })).rejects.toThrow("invalid");
  await expect(saveTaskFailures(mention, { ...failures, [mention]: codes[0] })).rejects.toThrow("invalid");
  await saveTaskFailures(mention, failures);
  await saveTaskFailures(mention, { [keys[0]!]: codes[1] });
  for (const key of keys) expect(await taskFailure(mention, key)).toBe(failures[key]);
  const file = statePath("task-picture-failures", mention.slice(0, 2), mention);
  for (const malformed of ["{", "{}", JSON.stringify({ [keys[0]!]: "unavailable-other" }), "x".repeat(8193)]) {
    fs.writeFileSync(file, malformed);
    expect(await taskFailure(mention, keys[0]!)).toBe("unavailable-ledger");
  }
});
