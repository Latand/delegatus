import { ROLE_DEFAULTS } from "@/lib/roles/defaults";
import { emptyLaunchProfile, type LaunchProfile } from "@/lib/accounts/migration/contracts";

/**
 * Whether a role that declares itself read-only is held to it by its engine,
 * and what that means for each engine. A pipeline stage has its settlement to
 * refuse repository writes; a launch outside a pipeline has only this.
 *
 * The registry applies {@link readOnlyRoleProfile} where it records a launch or
 * a resume. Boot adoption and an account change start a host from the stored
 * profile, which can predate the boundary, so they apply it again.
 */

/** Read-only roles whose work is running commands: test suites, browser
    drivers, production reads over SSH, a document at the path the brief names.
    An engine that refuses writes also refuses that work. A read-only role
    missing from this list is held by its engine. */
const COMMAND_RUNNING_ROLES: ReadonlySet<string> = new Set(["reviewer", "verifier", "architect", "prod-auditor", "visual-critic"]);

/* Shipped definitions only: a stored role override carries a runtime and a
   prompt, never a capability. */
const HELD_ROLES: ReadonlySet<string> = new Set(ROLE_DEFAULTS
  .filter(role => (role.capabilities as readonly string[]).includes("read-only") && !COMMAND_RUNNING_ROLES.has(role.id))
  .map(role => role.id));

/** The profile a launch of `role` is recorded with. Only Claude and Codex can
    hold the boundary; other engines and other roles keep what they asked for. */
export function readOnlyRoleProfile<P extends LaunchProfile | null | undefined>(role: string | null | undefined, engine: string, profile: P): P | LaunchProfile {
  if (!role || !HELD_ROLES.has(role) || (engine !== "claude" && engine !== "codex")) return profile;
  return {
    ...(profile ?? emptyLaunchProfile()),
    readOnly: true,
    sandbox: "read-only",
    permissionMode: engine === "claude" ? "dontAsk" : "never",
    allowSubagents: false,
  };
}

const CLAUDE_TOOLS = ["Read", "Glob", "Grep", "Bash", "Edit", "Write", "WebSearch", "WebFetch", "ToolSearch"];
/** Forge reads. Claude already allows the git and shell commands it knows to be read-only. */
const FORGE_READS = [
  "pr view", "pr list", "pr checks", "pr diff", "pr status", "issue view", "issue list",
  "run view", "run list", "release view", "release list", "repo view",
];

/** Lets Claude read the CLAUDE.md of every `--add-dir` directory. Without it
    the instruction files are skipped together with the settings files. */
export const CLAUDE_READ_ONLY_ROLE_ENV = { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1" } as const;

/** Claude's absolute path rules start with two slashes; a drive becomes the first segment. */
function claudePathRule(directory: string): string {
  const posix = directory.replaceAll("\\", "/").replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`);
  return `Edit(/${posix}/**)`;
}

/**
 * The boundary as Claude's own permission rules. `dontAsk` refuses every call
 * no rule allows, so writes reach `writable` only. `Read(//**)` lets `cat`,
 * `ls` and `grep` reach files outside the launch directory; git reads there
 * have readOnlyGitHook.ts. The settings files are left
 * out because an allow rule in an account's or a repository's file would add
 * to these. `accountHome` is added for its CLAUDE.md, the account's standing
 * instructions for every project: Claude takes no settings, hooks or plugins
 * from an added directory while the settings files are out. Files that CLAUDE.md
 * imports and the home's `rules/` stay unread.
 */
export function claudeReadOnlyRoleArgs(options: { cwd: string; accountHome: string; writable: readonly string[]; mcpServers: readonly string[] }): string[] {
  return [
    "--permission-mode", "dontAsk",
    "--setting-sources", "",
    "--tools", CLAUDE_TOOLS.join(","),
    "--add-dir", options.cwd, options.accountHome, ...options.writable,
    "--allowedTools", [
      "Read", "Read(//**)", "Glob", "Grep", "WebSearch", "WebFetch", "ToolSearch",
      ...options.writable.map(claudePathRule),
      ...FORGE_READS.map(command => `Bash(gh ${command} *)`),
      ...options.mcpServers.map(name => `mcp__${name}`),
    ].join(","),
  ];
}
