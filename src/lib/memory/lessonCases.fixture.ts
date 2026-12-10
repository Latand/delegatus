/* The example rules of docs/design/lessons-from-experience.md §2.5, shared by
   the guard tests and the leave_lesson tool tests. */
import type { ScopeKind } from "./roleTypes";

type Case = readonly [id: string, rule: string, scope: Extract<ScopeKind, "project" | "machine">];

/** A home path and a commit-like id are assembled so no fixture publishes one. */
const HOME_PATH = ["", "home", "fixture", "bot"].join("/");
const SHORT_HASH = ["a1b2", "c3d"].join("");

export const ADMITTED_LESSONS: readonly Case[] = [
  ["P1", "Send long reports to the operator on Telegram as a document attachment.", "machine"],
  ["P2", "Run heavy checks through scripts/gate-slot.sh so they get their own memory scope.", "project"],
  ["P3", "To run the privacy gate by hand, set both fingerprint variables before calling scripts/privacy-publication-gate.ts.", "project"],
  ["P4", "When a Telegram document send is refused, copy the file to the handoff root and send it again.", "machine"],
  ["P5", "Run `bun scripts/local-gate.ts check-step types` for a standalone full type check.", "project"],
  ["P6", "Give GNU timeout one numeric duration in seconds.", "machine"],
  ["P7", "Deploy with the exact-SHA tool and the full commit hash, never with a branch name.", "machine"],
  ["P8", "Надсилай довгий звіт операторові в Telegram документом замість тексту.", "machine"],
  ["P9", "Read installed versions from bun.lock rather than from package.json.", "project"],
  ["P10", "Heavy browser drivers need scripts/gate-slot.sh and a short Chrome TMPDIR.", "project"],
  ["P11", "Sending a long report as Telegram text failed; attaching it as a document works.", "machine"],
  ["P12", "Use scripts/gate-slot.sh --record with a fresh log path for a long check.", "project"],
  ["P13", "Ask for a missing key through the secret request tool instead of reading key files.", "machine"],
];

export const REFUSED_LESSONS: readonly (readonly [...Case, code: "LESSON_IS_PROBLEM" | "LESSON_ABOUT_ONE_TASK" | "LESSON_WRONG_LEVEL"])[] = [
  ["R1", "src/lib/memory/roleRender.ts drops the why from the learned-rules block.", "project", "LESSON_IS_PROBLEM"],
  ["R2", "The guard in src/lib/memory/roleProblems.ts refuses every file name.", "project", "LESSON_IS_PROBLEM"],
  ["R3", "The publication gate rejects noreply trailers on squash merges.", "project", "LESSON_IS_PROBLEM"],
  ["R4", "Sending long reports as Telegram text was failing; attach them as a document instead.", "machine", "LESSON_IS_PROBLEM"],
  ["R5", `Deploy the approved commit ${SHORT_HASH} with the exact-SHA tool.`, "machine", "LESSON_ABOUT_ONE_TASK"],
  ["R6", `Read the bot token from ${HOME_PATH} before sending.`, "machine", "LESSON_IS_PROBLEM"],
  ["R7", "Run heavy checks through scripts/gate-slot.sh in this repository.", "machine", "LESSON_WRONG_LEVEL"],
  ["R8", "Before changing the guard, read src/lib/memory/roleProblems.ts:14 first.", "project", "LESSON_IS_PROBLEM"],
  ["R9", "Finish pull request 4927 by rerunning the privacy check.", "project", "LESSON_ABOUT_ONE_TASK"],
  ["R10", "The deploy script is broken when the state directory is missing.", "project", "LESSON_IS_PROBLEM"],
  ["R11", "Our pre-push hook uses scripts/local-gate.ts for every check.", "project", "LESSON_IS_PROBLEM"],
  ["R12", "The Telegram document tool requires a file in the handoff root; copy it there first.", "project", "LESSON_IS_PROBLEM"],
];
