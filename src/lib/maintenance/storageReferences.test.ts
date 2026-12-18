import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHome, storageReferences } from "./storageReferences";
import type { BoardTask } from "@/lib/tasks/types";
import type { Pipeline } from "@/lib/pipelines/types";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "storage-references-")));
  roots.push(root);
  const home = path.join(root, "home"), evidence = path.join(home, ".local/share/delegatus-evidence");
  fs.mkdirSync(path.join(evidence, "frames"), { recursive: true });
  return { root, home, evidence, frames: path.join(evidence, "frames") };
}

const task = (details: string, status = "in_progress") => ({ id: `task-${details.length}`, text: "Evidence", details, status }) as unknown as BoardTask;
const lane = (overrides: Partial<Pipeline>) => ({ id: "2c1c821a", task: "Lane", state: "running", worktreeDir: "/nonexistent-lane-worktree",
  stages: [], ...overrides }) as unknown as Pipeline;
const check = (h: ReturnType<typeof fixture>, tasks: BoardTask[], lanes: Pipeline[] = []) =>
  storageReferences({ tasks: () => tasks, lanes: () => lanes, home: h.home });

test("home-relative references in board text hold a short-named entry", () => {
  const h = fixture();
  for (const written of ["~/.local/share/delegatus-evidence/frames/report.md", "$HOME/.local/share/delegatus-evidence/frames/report.md",
    "${HOME}/.local/share/delegatus-evidence/frames", "see (~/.local/share/delegatus-evidence/frames).", `${h.frames}/a.png`])
    expect(check(h, [task(`Frames for review:\n${written}\nkeep them`)])(h.frames), written).toBeTrue();
});

test("references match on path boundaries: a sibling with a longer name, a done task or a bare short name holds nothing", () => {
  const h = fixture();
  expect(check(h, [task("~/.local/share/delegatus-evidence/frames-old/report.md")])(h.frames)).toBeFalse();
  expect(check(h, [task("~/.local/share/delegatus-evidence/frames/report.md", "done")])(h.frames)).toBeFalse();
  expect(check(h, [task("look at the frames tomorrow")])(h.frames)).toBeFalse();
  // A reference to the parent names no single entry under it.
  expect(check(h, [task("~/.local/share/delegatus-evidence")])(h.frames)).toBeFalse();
  // Only a whole word expands: `a~/x` is not a home path.
  expect(expandHome("a~/x ~/y $HOME/z ${HOME}/w $HOMEX/v", "/h")).toBe("a~/x /h/y /h/z /h/w $HOMEX/v");
});

test("an entry's own name of eight or more characters held at its word boundaries", () => {
  const h = fixture(), entry = path.join(h.evidence, "run-1234abcd");
  expect(check(h, [task("Compare against run-1234abcd.")])(entry)).toBeTrue();
  expect(check(h, [task("Compare against run-1234abcdef")])(entry)).toBeFalse();
});

test("a link in a reference resolves into the entry it reaches", () => {
  const h = fixture();
  fs.symlinkSync(h.evidence, path.join(h.home, "evidence-link"));
  expect(check(h, [task("~/evidence-link/frames/report.md")])(h.frames)).toBeTrue();
});

test("an open lane holds an entry named after its id, around its worktree, or named by its brief", () => {
  const h = fixture();
  const named = path.join(h.evidence, "review-2c1c821a");
  expect(check(h, [], [lane({})])(named)).toBeTrue();
  const worktree = path.join(h.evidence, "checkout");
  expect(check(h, [], [lane({ id: "ffffffff", worktreeDir: path.join(worktree, "repo") })])(worktree)).toBeTrue();
  expect(check(h, [], [lane({ id: "ffffffff", worktreeDir: worktree })])(path.join(worktree, "tmp"))).toBeTrue();
  const briefed = lane({ id: "ffffffff", stages: [{ prompt: "Compare with ~/.local/share/delegatus-evidence/frames/before.png" }] as Pipeline["stages"] });
  expect(check(h, [], [briefed])(h.frames)).toBeTrue();
  expect(check(h, [], [lane({ id: "ffffffff", spec: "Frames live in $HOME/.local/share/delegatus-evidence/frames" })])(h.frames)).toBeTrue();
  // A lane that is closed and settled holds nothing.
  expect(check(h, [], [lane({ state: "closed", stages: briefed.stages })])(named)).toBeFalse();
  expect(check(h, [], [lane({ state: "completed", stages: briefed.stages })])(h.frames)).toBeFalse();
  // Closed with its teardown still running: still open.
  expect(check(h, [], [lane({ state: "closed", activationCloseRequested: true } as Partial<Pipeline>)])(named)).toBeTrue();
});

test("a board or lane read that fails holds everything", () => {
  const h = fixture();
  expect(storageReferences({ tasks: () => { throw new Error("tasks unreadable"); }, lanes: () => [], home: h.home })(h.frames)).toBeTrue();
  expect(storageReferences({ tasks: () => [], lanes: () => { throw new Error("lanes unreadable"); }, home: h.home })(h.frames)).toBeTrue();
  expect(check(h, [], [])(h.frames)).toBeFalse();
});
