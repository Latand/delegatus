import { resolveSignalTooling } from "@/lib/runtime/agentSignalSandbox";

/** The Viewer runs from its install or its standalone server directory.
    Resolve there, never relative to the project's worktree. An install whose
    gate tooling cannot be resolved still composes a usable brief. */
export function resolveStageTestGuidance(toolingCwd = process.cwd()): string {
  const selection = "Use the stage brief and project instructions to select checks. If the project assigns its whole-program typecheck to publication, run it there once unless this stage explicitly requires an earlier run.";
  const isolation = "Use the runner's file-selection syntax and isolate HOME, XDG directories, TMPDIR and any state-directory variable the project's instruction files name. Keep the stage's BUN_INSTALL_CACHE_DIR, UV_CACHE_DIR and GOMODCACHE, use the shared caches in place, and leave uv at its default link mode. Never copy a cache into scratch. For a check that needs a clean cache, explicitly set its cache directory under TMPDIR and record that choice in the report. Use UV_LINK_MODE=copy only for a check environment that modifies installed files. A restricted stage that needs to install may explicitly select a cache under TMPDIR. Reuse one scratch copy of large state across probes. Use a Git worktree for repository probes, or hardlink files that each probe only reads. Delete each probe directory as soon as its run and subprocesses finish.";
  let wrapper: string;
  try { ({ gate: wrapper } = resolveSignalTooling(toolingCwd)); }
  catch {
    return "Gate wrapper unavailable: installed Delegatus gate tooling could not be resolved. Run test files by explicit path using the project's test command from its instruction files or package scripts. " + isolation + " Run heavy checks one at a time directly and report that shared gate containment was unavailable; keep subprocess deadlines and cleanup required by the project. " + selection;
  }
  const quoted = `'${wrapper.replaceAll("'", "'\\''")}'`;
  return [
    `${selection} Run test files by explicit path using the project's test command from its instruction files or package scripts: bash ${quoted} <project-test-command> <file>.`,
    isolation,
    `Run heavy checks one at a time through the gate wrapper: bash ${quoted} <command>.`,
    `For a long check, start bash ${quoted} --record "$TMPDIR/check.log" <command> once with a fresh log under the stage's original TMPDIR. Keep any command-specific temporary directory separate from the recorder's TMPDIR.`,
    "On Codex, call wait_for_check once with the recorder's runId and a reason naming the check. It returns the exit and a bounded tail after cleanup. If the tool is unavailable, end the turn after the recorder publishes its runId.",
    "On Claude, end the turn after recording starts, or keep the recorder as a harness background task. The same stage resumes when the check exits. If the recorder dies without an exit, preserve the original run and treat its result as unknown.",
    "Skip polling, observer shells and sleeps for check progress. Keep the attempt open while the check runs. For a checkpoint that transfers custody, retain an immutable buildManifest and an accepted recorded_check handoff.",
    "The owned runner ends detached descendants on deadline or cancellation. You must never bypass it for lifecycle tests.",
  ].join(" ");
}
