import path from "node:path";
import { resolveSignalTooling } from "@/lib/runtime/agentSignalSandbox";

/** The Viewer runs from its install or its standalone server directory.
    Resolve there, never relative to the project's worktree. An install whose
    gate tooling cannot be resolved still composes a usable brief. */
export function resolveStageTestGuidance(toolingCwd = process.cwd()): string {
  const selection = "Use the stage brief and project instructions to select checks. If the project assigns its whole-program typecheck to publication, run it there once unless this stage explicitly requires an earlier run.";
  const isolation = "Use the runner's file-selection syntax and isolate HOME, XDG directories, TMPDIR and any state-directory variable the project's instruction files name. Preserve BUN_INSTALL_CACHE_DIR, UV_CACHE_DIR, PIP_CACHE_DIR, GOMODCACHE, GOCACHE and GOTOOLCHAIN across that isolation. Reuse the stage's package caches for review probes in place, and leave uv at its default link mode. Reuse the project virtual environment with uv sync --locked when the lockfile matches. For a read-only export, run its tests with the matching environment’s interpreter and keep the export first on the import path. For a check that requires a private cache, create an empty one under that check's temporary directory and remove it after the check and its subprocesses finish. Record that choice in the report. Never copy a shared cache into scratch. Use UV_LINK_MODE=copy only for a check environment that modifies installed files. A restricted stage that needs a writable package cache may explicitly select a cache under its check directory. Reuse one scratch copy of large state across probes. Hardlink files that each probe only reads. Delete each probe directory as soon as its run and subprocesses finish.";
  let wrapper: string;
  try { ({ gate: wrapper } = resolveSignalTooling(toolingCwd)); }
  catch {
    return "Gate wrapper unavailable: installed Delegatus gate tooling could not be resolved. Run test files by explicit path using the project's test command from its instruction files or package scripts. " + isolation + " Run heavy checks one at a time directly and report that shared gate containment was unavailable; keep subprocess deadlines and cleanup required by the project. " + selection;
  }
  const quoted = `'${wrapper.replaceAll("'", "'\\''")}'`;
  const checkout = `bun '${path.join(path.dirname(wrapper), "stage-checkout.ts").replaceAll("'", "'\\''")}'`;
  const copies = `Never copy the repository into scratch (git archive, clone, worktree add, cp). From any checkout of it, ${checkout} <commit> prints the path of a clean checkout of that commit, shared by every stage on this machine: compare and test against it there, and never write into it. Add --edit before the commit for a private one to change; it is removed with everything in it when the stage ends. Give either back with --release <path> as soon as you are done. If your checks run through dg-run, do not copy a source for each job either: ${checkout} --job [<commit>] -- dg-run <options> -- <command> freezes the working tree (or that commit) and removes the source when the job ends, so you can edit on at once and start several jobs together. Leave out -C, and pass a helper script as an argument, bash -c "$(cat <file>)", instead of adding it to the source.`;
  return [
    `${selection} ${copies} Run test files by explicit path using the project's test command from its instruction files or package scripts: bash ${quoted} <project-test-command> <file>.`,
    isolation,
    `Run heavy checks one at a time through the gate wrapper: bash ${quoted} <command>.`,
    `For a long check, start bash ${quoted} --record "$TMPDIR/check.log" <command> once with a fresh log under the stage's original TMPDIR. Keep any command-specific temporary directory separate from the recorder's TMPDIR.`,
    `When the project's or the machine's instructions send heavy commands through a queue wrapper (such as delegatus-heavy), start it as bash ${quoted} --record "$TMPDIR/check.log" --queue <wrapper> <command> from the worktree root: recording then starts before the queue, so the one wait below covers the time queued. Never put --record inside the wrapper, which records nothing until the queue admits the command.`,
    "On Codex, call wait_for_check once with the recorder's runId and a reason naming the check. It returns the exit and a bounded tail after cleanup. If the tool is unavailable, end the turn after the recorder publishes its runId.",
    "On Claude, end the turn after recording starts, or keep the recorder as a harness background task. The same stage resumes when the check exits. If the recorder dies without an exit, preserve the original run and treat its result as unknown.",
    "Spend no turns while a check waits for a queue or a slot: skip polling, observer shells, sleeps for check progress and probes of the queued process or the queue (ps, wchan, /proc, lock files). Keep the attempt open while the check runs. For a checkpoint that transfers custody, retain an immutable buildManifest and an accepted recorded_check handoff.",
    "The owned runner ends detached descendants on deadline or cancellation. You must never bypass it for lifecycle tests.",
  ].join(" ");
}
