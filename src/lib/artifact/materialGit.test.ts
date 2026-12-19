import { fixtureUuid } from "@/lib/testing/fixtureUuid";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runPinnedDriver } from "./pinnedDriver";
import { deliveryOwnerError, savePipelines } from "@/lib/pipelines/store";
import { keepReportPictures } from "@/lib/reportMedia/store";
import { pictureStamp, reportRecord } from "@/lib/reportMedia/lookup";
import { stageMention } from "@/lib/reportMedia/mention";
import { copyMedia } from "@/lib/prototypeReview/copy";
import type { ExecPort } from "@/lib/workflows/provision";
import { materialKey, materialReceiptPath } from "./materialReceipts";
import { withMaterialFixture } from "./materialFixture";
import { beginMaterialBuild, authorizedBranch, materialCapture, materialReach, reachForMaterials } from "./materialGit";

test("complete receipt keys coexist across the former four-digit collision", () => {
  const keys = ["0", "1"].map(suffix => "abcd" + suffix.repeat(60));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "material-keys-"));
  const state = process.env.LLV_STATE_DIR;
  try {
    process.env.LLV_STATE_DIR = root;
    const targets = keys.map(materialReceiptPath);
    expect(new Set(targets).size).toBe(2);
    expect(targets.map(file => path.basename(file, ".json"))).toEqual(keys);
    for (const [i, target] of targets.entries()) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify({ key: keys[i] }), { flag: "wx" });
    }
    for (const key of keys) expect(JSON.parse(fs.readFileSync(materialReceiptPath(key), "utf8"))).toEqual({ key });
    expect(() => materialReceiptPath("abcd")).toThrow();
  } finally {
    if (state === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = state;
    fs.rmSync(root, { force: true, recursive: true });
  }
});

test("capture refuses caller-selected scripts and mutable revisions before starting any producer", async () => {
  for (const [driver, filter, revision] of [["other.ts", "case", "a".repeat(40)], ["board", "", "a".repeat(40)],
    ["phone", "case", "HEAD"], ["geometry", "case", "b".repeat(41)]] as const)
    await expect(runPinnedDriver(driver, filter, revision, ".")).rejects.toThrow("invalid evidence driver");
});

const bytes = Buffer.from([137,80,78,71,13,10,26,10]);
const digest = createHash("sha256").update(bytes).digest("hex");

test("capture survives a moved, then removed checkout; ancestry follows the default tracking ref alone", () =>
  withMaterialFixture(async ({ lane, revision, remote, git, evidence, render }) => {
    const file = path.join(evidence, "board.png");
    await render(file, bytes);
    git(lane.worktreeDir, "commit", "-q", "--allow-empty", "-m", "later");
    git(lane.repoDir, "worktree", "remove", "--force", lane.worktreeDir);
    const copy = await copyMedia(file, evidence, undefined, await materialCapture(lane.id));
    expect(copy.source).toEqual({ kind: "checkout", revision, branch: lane.branch, lane: lane.id, tree: "clean", digest });
    const initial = await reachForMaterials([copy.source], lane.project);
    expect(await reachForMaterials([copy.source], "other")).toEqual({});
    expect(initial[revision]).toEqual({ branch: "trunk", tip: git(lane.repoDir, "rev-parse", remote), contains: false });
    git(lane.repoDir, "merge", "--no-ff", "-q", "-m", "integration", revision);
    expect(await materialReach(lane.repoDir, [revision])).toEqual(initial);
    git(lane.repoDir, "update-ref", remote, "HEAD");
    const merged = await materialReach(lane.repoDir, [revision, "a".repeat(40)]);
    expect(merged).toEqual({ [revision]: { branch: "trunk", tip: git(lane.repoDir, "rev-parse", remote), contains: true } });
    git(lane.repoDir, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
    expect(await materialReach(lane.repoDir, [revision])).toEqual({});
  }));

test("a report and subsequent publication retain the original capture after a critic commit", () =>
  withMaterialFixture(async ({ lane, revision, git, evidence, render }) => {
    const file = path.join(evidence, "reported.png");
    const mention = stageMention(lane.id, 7);
    await render(file, bytes);
    const options = { lane: lane.id, mention, projectOf: () => lane.project, laneFinishedAt: () => null };
    const key = materialKey(lane, file, pictureStamp(fs.statSync(file)), digest);
    const ordinary = stageMention(lane.id, 6);
    expect(await keepReportPictures([file], { ...options, mention: ordinary })).toEqual([file]);
    expect(reportRecord(file, ordinary)).toMatchObject({ identity: "unavailable-unbound", source: { kind: "unknown" } });
    const expectedKeys = new Map([[file, key]]);
    const changed = stageMention(lane.id, 8);
    const wrongKey = materialKey(lane, path.join(evidence, "different.png"), pictureStamp(fs.statSync(file)), digest);
    const failures = new Map<string, import("@/lib/reportMedia/mention").PictureFailure>();
    expect(await keepReportPictures([file], { ...options, mention: changed, failures,
      expectedKeys: new Map([[file, wrongKey]]) })).toEqual([]);
    expect(failures.get(file)).toBe("unavailable-changed");
    expect(reportRecord(file, changed)).toBeUndefined();
    const pending = keepReportPictures([file], { ...options, expectedKeys });
    expectedKeys.clear();
    expect(await pending).toEqual([file]);
    const recorded = reportRecord(file, mention)?.source;
    expect(recorded).toMatchObject({ kind: "checkout", revision, digest });
    git(lane.worktreeDir, "commit", "-q", "--allow-empty", "-m", "critic");
    const capture = await materialCapture(lane.id);
    expect((await copyMedia(file, evidence, undefined, capture)).source).toEqual(recorded);
    fs.appendFileSync(file, "changed");
    expect((await copyMedia(file, evidence, undefined, capture)).source).toEqual({ kind: "unknown", lane: lane.id });
    git(lane.worktreeDir, "switch", "-q", "--detach");
    const detached = path.join(evidence, "detached.png");
    await render(detached, bytes);
    expect((await capture(detached, fs.statSync(detached), digest)).kind).toBe("unknown");
    expect((await (await materialCapture("00000000"))(file, fs.statSync(file), digest)).kind).toBe("unknown");
  }));

test("equal or absent timestamps cannot confer origin; dirty capture remains dirty after cleanup", () =>
  withMaterialFixture(async ({ lane, revision, git, evidence, render }) => {
    const file = path.join(evidence, "board.png");
    const local = path.join(lane.worktreeDir, "local");
    fs.writeFileSync(local, "change");
    await render(file, bytes);
    fs.unlinkSync(local);
    git(lane.worktreeDir, "commit", "-q", "--allow-empty", "-m", "publish");
    const intake = await materialCapture(lane.id);
    const stat = fs.statSync(file);
    expect(await intake(file, stat, digest)).toMatchObject({ kind: "checkout", revision, tree: "dirty", digest });
    const unknown = { kind: "unknown" as const, lane: lane.id };
    expect(await intake(file, stat, "b".repeat(64))).toEqual(unknown);
    expect(await intake(file, Object.assign(fs.statSync(file), { nlink: 2 }), digest)).toEqual(unknown);
    const duplicate = path.join(evidence, "duplicate.png");
    fs.copyFileSync(file, duplicate);
    for (const birthtimeMs of [0, 1000]) {
      const clock = { birthtimeMs, mtimeMs: 1000, ctimeMs: 1000 };
      expect(await intake(duplicate, Object.assign(fs.statSync(duplicate), clock), digest)).toEqual(unknown);
    }
    fs.renameSync(duplicate, file);
    expect(await intake(file, fs.statSync(file), digest)).toEqual(unknown);
    const moving = path.join(evidence, "moving.png");
    await render(moving, bytes, () => { git(lane.worktreeDir, "switch", "-q", "-c", "pipeline/foreign-abcdef12"); });
    expect(await intake(moving, fs.statSync(moving), digest)).toEqual(unknown);
    await render(moving, bytes);
    expect(await intake(moving, fs.statSync(moving), digest)).toEqual(unknown);
  }));

test("a stale build or a retired launch cannot attest a later render", () =>
  withMaterialFixture(async ({ lane, git, evidence, render }) => {
    const cwd = process.cwd();
    const file = path.join(evidence, "moved.png");
    try {
      process.chdir(lane.worktreeDir);
      const capture = await beginMaterialBuild(lane.id);
      if (!capture) throw new Error("expected registered builder");
      git(lane.worktreeDir, "commit", "-q", "--allow-empty", "-m", "after build");
      expect(await beginMaterialBuild(lane.id)).not.toEqual(capture);
      fs.writeFileSync(file, bytes);
    } finally { process.chdir(cwd); }
    const intake = await materialCapture(lane.id);
    expect(await intake(file, fs.statSync(file), digest)).toEqual({ kind: "unknown", lane: lane.id });
    await render(file, bytes, () => {
      fs.writeFileSync(path.join(process.env.LLV_STAGE_GIT_RECEIPT!, "owner"), "/dev/null");
    });
    expect(await intake(file, fs.statSync(file), digest)).toEqual({ kind: "unknown", lane: lane.id });
  }));

test("the verified successor may capture on the prior PR branch only during its delivery epoch", () =>
  withMaterialFixture(async ({ lane, revision, git, evidence, render }) => {
    const branch = "pipeline/layout-previouslane";
    lane.delivery = { ownerId: lane.id, disposition: "owner", active: true, publish: "enabled", epoch: 2, journal: [],
      target: { repository: lane.project, remote: "origin", branch: "refs/heads/" + branch } };
    const owner = structuredClone(lane);
    const store = { deliveryOwnerError, pipelineDeliveryLookup: () => owner };
    expect(authorizedBranch(lane, branch, store)).toBe(true);
    owner.delivery!.epoch = 3;
    expect(authorizedBranch(lane, branch, store)).toBe(false);
    expect(authorizedBranch(lane, "pipeline/other-abcdef12", store)).toBe(false);
    expect(authorizedBranch(lane, branch, { ...store, pipelineDeliveryLookup: () => null })).toBe(false);
    savePipelines([lane]);
    git(lane.worktreeDir, "branch", "-m", branch);
    const file = path.join(evidence, "delivery.png");
    await render(file, bytes);
    const intake = await materialCapture(lane.id);
    const source = await intake(file, fs.statSync(file), digest);
    expect(source).toMatchObject({ kind: "checkout", lane: lane.id, branch, revision });
    expect((await reachForMaterials([source], lane.project))[revision]?.contains).toBe(false);
    const changed = path.join(evidence, "takeover.png");
    await render(changed, bytes, () => { lane.delivery!.epoch++; savePipelines([lane]); });
    expect((await intake(changed, fs.statSync(changed), digest)).kind).toBe("unknown");
  }));

test.each([32, 33, 240])("all %i revisions share one tip with at most four concurrent comparisons", async count => {
  const ids = Array.from({ length: count }, (_, n) => (n + 1).toString(16).padStart(40, "0"));
  let active = 0, peak = 0;
  const seen: string[] = [];
  const exec: ExecPort = async (_cmd, args) => {
    if (args.includes("--is-ancestor")) {
      seen.push(args.at(-2)!);
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
    }
    const stdout = args.includes("symbolic-ref") ? "refs/remotes/origin/trunk" : args.includes("--verify") ? "f".repeat(40) : "false";
    return { stdout, code: 0, stderr: "" };
  };
  const reached = await materialReach(".", [...ids].reverse().concat(ids), undefined, exec);
  expect(Object.keys(reached).sort()).toEqual(ids);
  expect(seen.sort()).toEqual(ids);
  expect(peak).toBeLessThanOrEqual(4);
  expect(active).toBe(0);
});

test("shallow negatives, missing objects, cancellation and a moving default tip never report absence", async () => {
  const sha = "a".repeat(40);
  for (const mode of ["shallow", "error", "moved", "aborted", "unsafe", "incomplete"]) {
    const abort = new AbortController();
    let compared = false;
    const exec: ExecPort = (_cmd, args) => {
      let stdout = "";
      let code = 0;
      if (args.includes("symbolic-ref")) stdout = "refs/remotes/origin/" + (mode === "unsafe" ? "private/name" : "stable");
      if (args.includes("--verify")) stdout = (mode === "moved" && compared ? "c" : "b").repeat(40);
      if (args.includes("--is-shallow-repository")) stdout = String(mode === "shallow");
      if (args.includes("--is-ancestor")) {
        compared = true;
        code = mode === "error" ? 128 : 1;
        if (mode === "aborted") abort.abort();
      }
      return { stdout, stderr: mode === "incomplete" && compared ? "missing parent" : "", code };
    };
    expect(await materialReach(".", [sha, "--all"], abort.signal, exec)).toEqual({});
    expect(compared).toBe(mode !== "unsafe");
  }
});

test("the owner rejects driver self-reports, forged channels, resources, dependencies and swapped final bytes", () =>
  withMaterialFixture(async ({ evidence, render, lane }) => {
    const { materialKey } = await import("./materialReceipts");
    const { pictureStamp } = await import("@/lib/reportMedia/lookup");
    const capture = await materialCapture(lane.id);
    for (const field of ["dependencies", "build", "loadedResources", "completedDigest", "writer", "signature"] as const) {
      const file = path.join(evidence, field + ".png");
      await expect(render(file, bytes, undefined, row => { row[field] = "b".repeat(64); })).rejects.toThrow("invalid material witness");
      expect((await capture(file, fs.statSync(file), digest)).kind).toBe("unknown");
    }
    const swapped = path.join(evidence, "swap.png");
    await expect(render(swapped, bytes, undefined, () => fs.appendFileSync(swapped, "B"))).rejects.toThrow("invalid material file");
    const file = path.join(evidence, "unsigned.png");
    await render(file, bytes);
    const stat = fs.statSync(file);
    const target = materialReceiptPath(materialKey(lane, file, pictureStamp(stat), digest));
    const signed = JSON.parse(fs.readFileSync(target, "utf8"));
    for (const bad of [{ ...signed, signature: undefined, bundle: signed.loadedResources }, { ...signed, extra: true },
      { ...signed, dependencies: "0".repeat(64) }, { ...signed, source: { ...signed.source, revision: "a".repeat(40) } }]) {
      fs.writeFileSync(target, JSON.stringify(bad));
      expect((await capture(file, stat, digest)).kind).toBe("unknown");
    }
    fs.writeFileSync(target, JSON.stringify(signed));
    delete process.env.LLV_MATERIAL_WITNESS_PUBLIC_KEY;
    expect((await capture(file, stat, digest)).kind).toBe("unknown");
  }), 30000);

test("the real receipt writer evicts the lexically first of 256 equally old keys and the reader accepts its replacement", async () => {
  const prior = process.env.LLV_STATE_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "material-retention-"));
  try {
    process.env.LLV_STATE_DIR = root;
    await withMaterialFixture(async ({ lane, revision, render, evidence }) => {
      const file = path.join(evidence, "retained.png");
      const seeded: string[] = [];
      let target = "";
      await render(file, bytes, undefined, receipt => {
        target = materialReceiptPath(receipt.key);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        for (let n = 0; seeded.length < 256; n++) {
          const key = receipt.key.slice(0, 2) + n.toString(16).padStart(62, "0");
          if (key !== receipt.key) seeded.push(materialReceiptPath(key));
        }
        for (const name of [...seeded].reverse()) {
          fs.writeFileSync(name, "{}", { flag: "wx" });
          fs.utimesSync(name, 1000, 1000);
        }
      });
      const { acceptMaterialReceipt } = await import("./materialGit");
      const priorCwd = process.cwd();
      try {
        process.chdir(lane.worktreeDir);
        const signed = JSON.parse(fs.readFileSync(target, "utf8"));
        fs.utimesSync(target, 2000, 2000);
        await acceptMaterialReceipt(file, signed);
        expect(fs.statSync(target).mtimeMs).toBe(2000000);
      } finally { process.chdir(priorCwd); }
      const remaining = fs.readdirSync(path.dirname(target)).filter(name => name.endsWith(".json")).sort();
      expect(remaining).toEqual([...seeded.slice(1), target].map(name => path.basename(name)).sort());
      const capture = await materialCapture(lane.id);
      expect(await capture(file, fs.statSync(file), digest)).toMatchObject({ kind: "checkout", revision, digest });
    });
  } finally {
    if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior;
    fs.rmSync(root, { force: true, recursive: true });
  }
}, 30000);

test("directory publication pairs logical names across ordinals, digests and capture revisions", () =>
  withMaterialFixture(async ({ lane, revision, git, render, evidence }) => {
    const { expandPrototypeInput } = await import("@/lib/prototypeReview/input");
    const dir = path.join(path.dirname(evidence), "render-" + fixtureUuid(3));
    const input = { dir, title: "Gallery", clientRequestId: "pairs", variants: [{ number: 1, name: "One", description: "Panels" }] };
    const physical = (n: number, name: string, data = bytes) =>
      path.join(dir, createHash("sha256").update(data).digest("hex") + "-" + n + "-v1-" + name + ".png");
    const second = Buffer.concat([bytes, Buffer.from("B")]);
    fs.mkdirSync(dir);
    try {
      await render(physical(0, "panel10-original"), bytes);
      await render(physical(1, "panel2-original"), bytes);
      await expect(expandPrototypeInput(input)).rejects.toThrow("matching changed");
      git(lane.worktreeDir, "commit", "-q", "--allow-empty", "-m", "next");
      const next = git(lane.worktreeDir, "rev-parse", "HEAD");
      await render(physical(2, "panel10-changed", second), second);
      await render(physical(3, "panel2-changed"), bytes);
      const expanded = await expandPrototypeInput(input);
      const frames = expanded.variants![0]!.frames!;
      expect(frames.map(frame => frame.caption)).toEqual(["panel2 changed", "panel10 changed"]);
      const capture = await materialCapture(lane.id);
      for (const [i, frame] of frames.entries()) {
        const original = await copyMedia(frame.originalPath!, evidence, undefined, capture);
        const changed = await copyMedia(frame.path, evidence, undefined, capture);
        expect(original.source).toMatchObject({ revision });
        expect(changed.source).toMatchObject({ revision: next });
        expect(original.id === changed.id).toBe(i === 0);
      }
      fs.writeFileSync(physical(4, "panel2-changed"), bytes);
      await expect(expandPrototypeInput(input)).rejects.toThrow("duplicate logical material name");
      fs.writeFileSync(frames[0]!.path, second);
      await expect(copyMedia(frames[0]!.path, evidence, undefined, capture)).rejects.toThrow("exported media changed");
    } finally { fs.rmSync(dir, { force: true, recursive: true }); }
  }), 30000);
