import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";

/* Whom each Codex account's sign-in file named when native auth last confirmed it
 * (docs/design/cloud-stage-conversation.md, "Who may see them"). An unchanged file
 * names the same person, so after a restart nothing has to be asked: offline, native
 * auth may spend its whole deadline on renewing an expired token. Digests only. */

/** `version` is the file's metadata, `who` the digest of the sign-in it held. */
export type ConfirmedSignIn = { version: string; who: string };
export type SignInMemory = {
  /** What was confirmed for this version of the home's sign-in file. */
  get: (home: string, version: string) => ConfirmedSignIn | undefined; set: (home: string, confirmed: ConfirmedSignIn) => void };

const REMEMBERED = 200;
const LARGEST_FILE = 256 * 1024;
const nameOf = (home: string) => createHash("sha256").update(home).digest("hex");
const isConfirmed = (value: unknown): value is ConfirmedSignIn => {
  const row = value as Partial<ConfirmedSignIn> | null;
  return !!row && typeof row === "object" && typeof row.version === "string" && row.version.length <= 200 && typeof row.who === "string" && /^[a-f0-9]{64}$/.test(row.who);
};

/** Kept for the life of the process, and in `file` when there is one. A file that cannot be read or written costs one question to native auth. */
export function signInMemory(file?: () => string, owns: () => boolean = viewerReleaseOwnsTraffic): SignInMemory {
  const known = new Map<string, ConfirmedSignIn>();
  const stored = (): Map<string, ConfirmedSignIn> => {
    try {
      const descriptor = fs.openSync(file!(), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const stat = fs.fstatSync(descriptor);
        if (!stat.isFile() || stat.size > LARGEST_FILE) return new Map();
        const value = JSON.parse(fs.readFileSync(descriptor, "utf8")) as { v?: unknown; homes?: unknown } | null;
        return value?.v === 1 && value.homes && typeof value.homes === "object" ? new Map(Object.entries(value.homes).filter((entry): entry is [string, ConfirmedSignIn] => isConfirmed(entry[1]))) : new Map();
      } finally { fs.closeSync(descriptor); }
    } catch { return new Map(); }
  };
  const write = (homes: Map<string, ConfirmedSignIn>) => {
    const target = file!(), temporary = `${target}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.writeFileSync(temporary, JSON.stringify({ v: 1, homes: Object.fromEntries([...homes].slice(-REMEMBERED)) }), { mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, target);
    } catch (error) {
      try { fs.rmSync(temporary, { force: true }); } catch { /* It was never made. */ }
      console.error("[cloud conversations] a confirmed sign-in was not kept:", (error as NodeJS.ErrnoException).code ?? "failed");
    }
  };
  return {
    get(home, version) {
      const name = nameOf(home), held = known.get(name);
      if (held?.version === version) return held;
      // The other bundle, or the Viewer before this one, may have confirmed a newer file.
      const found = file ? stored().get(name) : undefined;
      if (found?.version !== version) return undefined;
      known.set(name, found);
      return found;
    },
    set(home, confirmed) {
      const name = nameOf(home);
      if (this.get(home, confirmed.version)?.who === confirmed.who) return;
      known.set(name, confirmed);
      if (!file || !owns()) return;
      // Read again first: the pipeline controller and the route each keep what they know.
      const homes = stored();
      homes.delete(name); homes.set(name, confirmed);
      write(homes);
    },
  };
}

export const confirmedSignIns = signInMemory(() => statePath("cloud-sign-ins.v1.json"));
