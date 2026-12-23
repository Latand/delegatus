import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Claude approves git reads only in the directory it started in, and a rule
 * such as `Bash(git -C * log *)` also matches writes, because its stars span
 * words. This hook approves one git read in another checkout and stays silent
 * on every other command, which leaves that command to the permission rules.
 */

/** The checkout a command reads when the whole command is one
    `git -C <checkout> <read>`. Runs from its own source inside the hook, so it
    uses nothing from this module. */
export function gitReadCheckout(command: unknown): string | null {
  if (typeof command !== "string") return null;
  // These characters cannot spell an expansion, a redirect or a second command.
  const word = "(?:[\\w@%+=:,./^~-]|'[^'\\n]*'|\"[^\"$`\\\\!\\n]*\")+";
  const text = command.trim();
  if (!new RegExp(`^${word}(?: +${word})*$`).test(text)) return null;
  const words = text.match(new RegExp(word, "g"))!.map(raw => raw.replace(/'([^']*)'|"([^"]*)"/g, (_, single, double) => single ?? double));
  const [git, flag, checkout, read, ...args] = words;
  if (git !== "git" || flag !== "-C" || !checkout || checkout.startsWith("~")) return null;
  if (read === "branch") {
    // Without one of these a name creates a branch.
    const listing = /^--(?:contains|no-contains|merged|no-merged|list|show-current)(?:=|$)/;
    const allowed = /^(?:-a|-r|-v|-vv|--all|--remotes|--(?:format|sort)=.*)$/;
    return args.some(arg => listing.test(arg)) && args.every(arg => !arg.startsWith("-") || listing.test(arg) || allowed.test(arg)) ? checkout : null;
  }
  const reads = ["log", "show", "diff", "status", "rev-parse", "rev-list", "merge-base", "ls-files", "ls-tree", "describe", "for-each-ref", "blame"];
  // git accepts any unambiguous abbreviation of --output.
  return reads.includes(read) && !args.some(arg => /^--o(?!neline$|bjects|urs$)/.test(arg)) ? checkout : null;
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Installs the hook and returns its command. A checkout the role could have
    written is refused: its git configuration can name a program to run. */
export function installReadOnlyGitHook(home: string, writable: readonly string[]): string {
  const file = path.join(home, ".llv", "hooks", "allow-git-read.mjs");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const script = `import fs from "node:fs";
import path from "node:path";
const checkoutOf = ${gitReadCheckout.toString()};
try {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  const input = JSON.parse(raw);
  const checkout = checkoutOf(input.tool_input?.command);
  if (checkout) {
    const named = path.resolve(input.cwd, checkout), real = fs.realpathSync(named);
    const writable = process.argv.slice(2).some(directory => [named, real].some(target => (target + path.sep).startsWith(directory + path.sep)));
    if (!writable && fs.existsSync(path.join(real, ".git"))) console.log(JSON.stringify({ hookSpecificOutput: {
      hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "git read in another checkout" } }));
  }
} catch { /* The permission rules decide. */ }
`;
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, script, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
  return ["bun", file, ...writable].map((value, index) => index ? quote(value) : value).join(" ");
}
