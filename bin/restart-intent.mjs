/* A service restart Delegatus issues itself (the checkout deploy's CPU-slice
   relocation, the rollback recovery's `systemctl restart`) reaches the
   launcher as the same SIGTERM a person's `service stop` sends. A full stop
   drains every agent the installation owns; a restart must keep them.

   Before the issuer stops the unit, it writes this intent next to the launcher
   record, naming the launcher it is about to stop by pid, start identity and
   boot, with an expiry. A launcher that receives SIGTERM consumes an unexpired
   intent that names exactly itself and stops without draining agents. An
   intent for another launcher, a reused pid or an earlier boot is none.

   Without an intent the service manager's own job decides (`stopKeepsAgents`):
   `systemctl restart` keeps the agents and `systemctl stop` ends them. launchd
   boots a job out the same way for both, so there an unmarked TERM keeps the
   agents and `delegatus service stop` or `remove` writes a stop intent. Any
   other SIGTERM is a full stop. The issuer withdraws its own intent once the
   stop has settled, so a stop it never delivered cannot linger as a restart.
   scripts/deploy-checkout.py writes the same record. */
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { launchdOwned, systemdTermination } from "./service-manager.mjs";

export const RESTART_INTENT_KIND = "delegatus-service-restart-v1";
/** The reason of an intent that declares a full stop. */
export const SERVICE_STOP = "service-stop";

/** The intent beside a launcher record: launcher-<id>.json → restart-intent-<id>.json. */
export function restartIntentFile(recordFile) {
  const name = basename(recordFile);
  if (!/^launcher(?:-[^/\\]+)?\.json$/.test(name)) throw new Error("Not a launcher record path");
  return join(dirname(recordFile), name.replace(/^launcher/, "restart-intent"));
}

const launcherIdentity = (launcher) => launcher && Number.isSafeInteger(launcher.pid) && launcher.pid > 1
  && typeof launcher.startIdentity === "string" && launcher.startIdentity
  ? { pid: launcher.pid, startIdentity: launcher.startIdentity,
    ...(typeof launcher.bootEpoch === "string" && launcher.bootEpoch ? { bootEpoch: launcher.bootEpoch } : {}) }
  : null;

/** Declares that the next stop of `launcher` is a restart. Throws when the
    launcher has no verifiable identity: the caller must not stop the unit. */
export function writeRestartIntent(file, launcher, reason, ttlMs, now = Date.now()) {
  const identity = launcherIdentity(launcher);
  if (!identity) throw new Error("The launcher has no verifiable identity");
  const intent = {
    kind: RESTART_INTENT_KIND, requestId: randomUUID(), reason: String(reason), launcher: identity,
    requestedAt: new Date(now).toISOString(), expiresAt: new Date(now + ttlMs).toISOString(),
  };
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(intent)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
  return intent;
}

function readIntent(file) {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || (typeof process.getuid === "function" && stat.uid !== process.getuid())) return null;
    const intent = JSON.parse(readFileSync(file, "utf8"));
    return intent?.kind === RESTART_INTENT_KIND ? intent : null;
  } catch { return null; }
}

/** Removes the intent only while it is still the issuer's own request. */
export function withdrawRestartIntent(file, requestId) {
  if (readIntent(file)?.requestId === requestId) rmSync(file, { force: true });
}

/** The unexpired intent naming exactly `launcher`, removed as it is read; null
    for anything else, which leaves the stop a full stop. */
export function consumeRestartIntent(file, launcher, now = Date.now()) {
  const own = launcherIdentity(launcher);
  const intent = readIntent(file);
  const named = launcherIdentity(intent?.launcher);
  if (!own || !named || named.pid !== own.pid || named.startIdentity !== own.startIdentity
    || (named.bootEpoch ?? null) !== (own.bootEpoch ?? null)) return null;
  const expires = Date.parse(intent.expiresAt);
  if (!Number.isFinite(expires) || expires <= now) return null;
  rmSync(file, { force: true });
  return intent;
}

/** Whether a SIGTERM to `launcher` keeps its agents, and what said so. */
export function stopKeepsAgents(file, launcher, { launchd = launchdOwned, systemd = systemdTermination } = {}) {
  const intent = consumeRestartIntent(file, launcher);
  if (intent) return { keep: intent.reason !== SERVICE_STOP, reason: intent.reason };
  if (launchd()) return { keep: true, reason: "launchd" };
  const job = systemd();
  return { keep: job === "restart" || job === "unknown", reason: job === "unknown" ? "service manager did not answer" : "systemd" };
}

/** Losing the manager client does not cancel a job it already submitted. */
export function managerOutcomeUnknown(error) {
  return error?.killed === true || error?.code === "ETIMEDOUT" || ["TimeoutError", "AbortError"].includes(error?.name)
    || ["ERR_CHILD_PROCESS_STDIO_MAXBUFFER", "ENOBUFS"].includes(error?.code) || !!error?.signal;
}

/** Preserve a timeout or interrupted client across the synchronous manager
 * boundary. A definite refusal lets the issuer withdraw its own intent. */
export function checkManagerSubmission(result) {
  if (result.status === 0 && !result.error) return;
  if (managerOutcomeUnknown(result.error) || result.signal || result.status === null && !result.error) {
    throw Object.assign(new Error("Service manager submission outcome unknown"), { killed: true });
  }
  throw new Error("The user service manager did not accept the launcher action");
}
