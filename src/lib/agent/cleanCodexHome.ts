import fs from "node:fs";
import path from "node:path";
import { atomicWriteText } from "./artifacts";
import { withFileTransactionAttempt } from "@/lib/state/fileTransaction";
import { waitForStateLock } from "@/lib/state/lockWait";

export function cleanCodexArgs(repository: boolean): string[] {
  return ["-c", "cli_auth_credentials_store=file", "-c", "skills.include_instructions=false",
    "-c", "features.memories=false", ...repository ? [] : ["-c", "project_doc_max_bytes=0"]];
}

function link(target: string, name: string, directory = false) {
  try { fs.symlinkSync(target, name, directory ? "dir" : "file"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || fs.readlinkSync(name) !== target) {
      throw Error("Unexpected entry in the clean Codex home");
    }
  }
}

type HookSettings = {
  PreToolUse?: unknown[];
  PermissionRequest?: unknown[];
  state?: Record<string, { enabled?: boolean; trusted_hash?: string }>;
};

function toolGuards(hooks?: HookSettings) {
  return {
    ...(hooks?.PreToolUse && { PreToolUse: hooks.PreToolUse }),
    ...(hooks?.PermissionRequest && { PermissionRequest: hooks.PermissionRequest }),
  };
}

// Preserve discovery order within each source and event. Codex checks the
// original hash and enabled flag against the handler at that exact index.
function installAccountGuards(root: string, home: string) {
  const configFile = path.join(root, "config.toml");
  const hooksFile = path.join(root, "hooks.json");
  let config: { hooks?: HookSettings; shell_environment_policy?: Record<string, unknown> };
  let json: { hooks?: HookSettings };
  try {
    config = fs.existsSync(configFile) ? Bun.TOML.parse(fs.readFileSync(configFile, "utf8")) : {};
    json = fs.existsSync(hooksFile) ? JSON.parse(fs.readFileSync(hooksFile, "utf8")) : {};
  } catch {
    throw Error("Cannot read Codex account guard settings");
  }
  const state: NonNullable<HookSettings["state"]> = {};
  for (const [key, value] of Object.entries(config.hooks?.state ?? {})) {
    const suffix = /:(pre_tool_use|permission_request):\d+:\d+$/.exec(key);
    if (!suffix) continue;
    const source = key.slice(0, suffix.index);
    if (source !== configFile && source !== hooksFile) continue;
    state[path.join(home, path.basename(source)) + suffix[0]] = value;
  }
  const shell = config.shell_environment_policy;
  const settings = {
    hooks: { ...toolGuards(config.hooks), state },
    ...(shell && { shell_environment_policy: Object.fromEntries(
      Object.entries(shell).filter(([key]) => key !== "set"),
    ) }),
  };
  const toml = (Bun.TOML as typeof Bun.TOML & { stringify(value: object): string }).stringify(settings);
  atomicWriteText(path.join(home, "hooks.json"), JSON.stringify({ hooks: toolGuards(json.hooks) }));
  atomicWriteText(path.join(home, "config.toml"), toml);
}

/** A file symlink follows truncation, but rename replaces the link itself.
 * Watch the directory, promote a replacement by rename on the same filesystem
 * and restore the link. Admission and final release also reconcile, covering
 * a missed notification or a host that died before processing the event.
 * Never read, copy or log credentials. */
export async function openCleanCodexHome(account: string) {
  const root = fs.realpathSync(account);
  const home = path.join(root, ".delegatus-clean");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(home).isDirectory()) throw Error("Invalid clean Codex home");
  const source = path.join(root, "auth.json");
  const local = path.join(home, "auth.json");
  for (const dir of ["sessions", "rules"]) link(path.join(root, dir), path.join(home, dir), true);
  const sessions = path.join(root, "sessions");
  fs.mkdirSync(sessions, { recursive: true, mode: 0o700 });
  const realSessions = fs.realpathSync(sessions);
  const reconcile = () => {
    const stat = fs.lstatSync(local, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink() && fs.readlinkSync(local) === source) return;
    withFileTransactionAttempt(local, "Clean Codex sign-in is busy", () => {
      const current = fs.lstatSync(local, { bigint: true, throwIfNoEntry: false });
      if (current?.isFile() && current.nlink === BigInt(1)) {
        const target = fs.lstatSync(source, { throwIfNoEntry: false })?.isSymbolicLink()
          ? fs.realpathSync(source) : source;
        // A later account sign-in wins, including ties on coarse filesystems.
        const accountFile = fs.statSync(target, { bigint: true, throwIfNoEntry: false });
        if (accountFile && current.mtimeNs <= accountFile.mtimeNs) fs.unlinkSync(local);
        else {
          fs.chmodSync(local, 0o600);
          fs.renameSync(local, target);
        }
      } else if (current && !current.isSymbolicLink()) throw Error("Invalid clean Codex sign-in");
      link(source, local);
    });
  };
  const settle = () => waitForStateLock("codex.clean-auth", reconcile, { waitMs: 5000 });
  let closed = false;
  const report = () => console.error("[codex] clean sign-in link requires reconciliation");
  const watcher = fs.watch(home, { persistent: false }, (_, file) => {
    if (!closed && (!file || file === "auth.json")) void settle().catch(report);
  });
  watcher.on("error", report);
  try {
    await settle();
    installAccountGuards(root, home);
  }
  catch (error) { watcher.close(); throw error; }
  return {
    home,
    transcript(file: string) {
      // The first reply can precede creation of the rollout itself.
      const relative = path.relative(path.join(home, "sessions"), file);
      if (relative.startsWith("..") || path.isAbsolute(relative)) return file;
      return path.join(realSessions, relative);
    },
    close() {
      if (closed) return;
      closed = true;
      watcher.close();
      try { reconcile(); } catch { void settle().catch(report); }
    },
  };
}

export type CleanCodexHome = Awaited<ReturnType<typeof openCleanCodexHome>>;
