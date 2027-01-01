import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { attemptTempRemaining, checkAttemptTempDeadline } from "./attemptTempDeadline";
import { AttemptTempBudgetDeferred } from "./attemptTempDiagnostics";
import { attemptPathWatches, type AttemptMutationWatch } from "./attemptMutationFence";

const exec = promisify(execFile);
const within = (file: string, root: string) => file === root || file.startsWith(root + path.sep);
const stamp = (st: fs.BigIntStats) => [st.dev, st.ino, st.mode, st.size, st.ctimeNs, st.mtimeNs].join(":");
const unproven = "git-checkout: publication unproven";
const dirty = "git-checkout: unsaved work";
const unpublished = "git-checkout: unpublished objects";

export type PublishedCopy = {
  directory: string;
  current(): boolean;
  watches: AttemptMutationWatch[];
  markers: Set<string>;
};

/** Prove an independent, ordinary clone against the producer repository.
 * Never use a scratch remote, a branch in the copy, or Git status (filters,
 * ignored files and assume-unchanged bits) as proof of publication. */
export async function inspectPublishedCopy(directory: string, original: string, repository: string,
  producerCurrent: () => boolean): Promise<PublishedCopy | string> {
  const versions = new Map<string, string>(), markers = new Set<string>();
  const watches: AttemptMutationWatch[] = [];
  const files = new Map<string, fs.BigIntStats>();
  const read = (file: string) => {
    checkAttemptTempDeadline();
    if (versions.size >= 200_000) throw new Error("copy inventory limit");
    const stat = fs.lstatSync(file, { bigint: true });
    versions.set(file, stamp(stat));
    if (stat.isDirectory()) watches.push(file);
    else if (stat.nlink > BigInt(1)) watches.push({ file });
    return stat;
  };
  const git = async (repo: string, args: string[], extra: Record<string, string> = {}) => {
    checkAttemptTempDeadline();
    return (await exec("git", ["--git-dir=" + path.join(repo, ".git"), "-c", "core.fsmonitor=false",
      "-c", "core.hooksPath=/dev/null", ...args], {
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0",
        GIT_NO_REPLACE_OBJECTS: "1", GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", ...extra },
      timeout: Math.max(1, Math.floor(attemptTempRemaining(5000))), killSignal: "SIGKILL", maxBuffer: 32 * 1024 ** 2,
    })).stdout;
  };
  try {
    if (process.platform !== "linux" || !path.isAbsolute(repository) || fs.realpathSync(repository) !== repository
      || within(repository, directory) || within(repository, original)) return unproven;
    const source = path.join(repository, ".git"), objects = path.join(source, "objects");
    if (!fs.lstatSync(source).isDirectory() || !fs.lstatSync(objects).isDirectory()
      || fs.existsSync(path.join(objects, "info/alternates"))) return unproven;
    const pending = [directory];
    while (pending.length) {
      const file = pending.pop()!, stat = read(file);
      if (stat.isDirectory()) {
        const names = fs.readdirSync(file);
        if (names.includes(".delegatus-keep")) return "keep marker";
        if (names.includes(".git")) markers.add(path.join(file, ".git"));
        if (names.includes("objects") && ["HEAD", "refs", "config"].some(name => names.includes(name))
          && !markers.has(file)) return unproven;
        for (const name of names) pending.push(path.join(file, name));
      } else if (stat.isFile() || stat.isSymbolicLink()) files.set(file, stat);
      else return unproven;
    }
    if (!markers.size || markers.size > 16) return unproven;
    const refs = path.join(source, "refs/remotes"), packed = path.join(source, "packed-refs");
    watches.push(...attemptPathWatches([source, objects, refs, packed, path.join(objects, "info/alternates")]));
    if (fs.existsSync(packed) && !read(packed).isFile()) return unproven;
    if (fs.existsSync(refs)) pending.push(refs);
    while (pending.length) {
      const file = pending.pop()!, stat = read(file);
      if (stat.isDirectory()) for (const name of fs.readdirSync(file)) pending.push(path.join(file, name));
      else if (!stat.isFile()) return unproven;
    }
    const published = new Set((await git(repository, ["rev-list", "--objects", "--no-object-names", "--remotes"])).trim().split("\n"));
    if (!published.size || published.has("")) return unproven;
    for (const marker of markers) {
      const copy = path.dirname(marker);
      if (!fs.lstatSync(marker).isDirectory() || fs.existsSync(path.join(marker, "objects/info/alternates"))) return unproven;
      const head = (await git(copy, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
      if (!/^[a-f0-9]{40}$/.test(head) || !published.has(head)) return unpublished;
      // Include loose and packed objects, even dangling commits and stashes.
      const all = await git(repository, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"],
        { GIT_OBJECT_DIRECTORY: path.join(marker, "objects") });
      if (!all.endsWith("\n") || all.trim().split("\n").some(id => !published.has(id))) return unpublished;
      const tree = new Map<string, string>();
      for (const line of (await git(repository, ["ls-tree", "-rz", head])).split("\0").filter(Boolean)) {
        const entry = /^(100644|100755|120000) blob ([a-f0-9]{40})\t([\s\S]+)$/.exec(line);
        if (!entry || entry[3]!.includes("\ufffd")) return unproven;
        tree.set(entry[3]!, entry[1] + " " + entry[2]);
      }
      const index = await git(repository, ["ls-files", "-sz"], { GIT_INDEX_FILE: path.join(marker, "index") });
      if (index !== [...tree].map(([name, value]) => value + " 0\t" + name + "\0").join("")) return dirty;
      for (const [file, stat] of files) {
        if (!within(file, copy)) continue;
        if (within(file, marker)) {
          const key = path.relative(marker, file);
          if (!stat.isFile() || !/^(?:HEAD|config|description|index|packed-refs|shallow|FETCH_HEAD|ORIG_HEAD|COMMIT_EDITMSG|info\/exclude|hooks\/[^/]+\.sample|(?:logs\/)?refs\/.+|logs\/HEAD|objects\/(?:[a-f0-9]{2}\/[a-f0-9]{38}|pack\/pack-[a-f0-9]{40}\.(?:idx|pack|rev)))$/.test(key)) return unproven;
          continue;
        }
        if (file === path.join(directory, ".delegatus-attempt-owner") && stat.isFile()
          && stat.size === BigInt(20) && fs.readFileSync(file, "utf8") === "attempt-temp.sqlite\n") continue;
        const key = path.relative(copy, file);
        if (!tree.has(key)) return dirty;
        const mode = stat.isSymbolicLink() ? "120000" : Number(stat.mode) & 0o100 ? "100755" : "100644";
        const hash = createHash("sha1").update("blob " + String(stat.size) + "\0");
        if (stat.isSymbolicLink()) hash.update(fs.readlinkSync(file, { encoding: "buffer" }));
        else {
          const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
          try {
            const opened = fs.fstatSync(fd, { bigint: true });
            if (!opened.isFile() || stamp(opened) !== stamp(stat)) return dirty;
            for await (const chunk of fs.createReadStream(file, { fd, autoClose: false })) {
              checkAttemptTempDeadline();
              hash.update(chunk);
            }
          } finally { fs.closeSync(fd); }
        }
        if (tree.get(key) !== mode + " " + hash.digest("hex")) return dirty;
        tree.delete(key);
      }
      if (tree.size) return dirty;
    }
    const current = () => {
      if (!producerCurrent() || fs.realpathSync(repository) !== repository || fs.existsSync(path.join(objects, "info/alternates"))) return false;
      for (const [file, before] of versions) {
        checkAttemptTempDeadline();
        const now = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
        if (!now || stamp(now) !== before) return false;
      }
      return true;
    };
    return current() ? { directory, markers, watches, current } : unproven;
  } catch (error) {
    if (error instanceof AttemptTempBudgetDeferred) throw error;
    return unproven;
  }
}
