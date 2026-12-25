import fs from "node:fs";
import { processIdentityStatus, systemBootEpoch, type ProcessIdentity } from "@/lib/processIdentity";
import { differentKernelBoot } from "@/lib/runtime/agentScope";

/** The waiter runs outside the unit and starts exactly one wrapped engine.
 * Bind both identities so retries and additional roots cannot share a proof. */
export interface SetupScope {
  waiter: ProcessIdentity;
  native: ProcessIdentity;
  uid: number;
  unit: string;
  work: boolean;
  manager: string;
}

const agentUnit = /^delegatus-agent-[a-z]+-[a-f0-9]{12}\.scope$/;
const managerPath = (uid: number) => `/user.slice/user-${uid}.slice/user@${uid}.service`;
const agentSlice = "/delegatus.slice/delegatus-agents.slice";
const workSlice = "/delegatus-agents-work.slice";
const scopePath = (unit: string, work: boolean) => agentSlice + (work ? workSlice : "") + "/" + unit;

async function managerIdentity(path: string) {
  const stat = await fs.promises.stat(path, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
}

/** Observe actual membership while the adapter still owns the native handle.
 * A plan alone does not establish that the launcher entered the scope. */
export async function captureSetupScope(waiter: ProcessIdentity, native: ProcessIdentity, unit: string): Promise<SetupScope | undefined> {
  const uid = process.getuid?.();
  if (process.platform !== "linux" || uid === undefined || !agentUnit.test(unit)
    || waiter.bootEpoch !== native.bootEpoch || !waiter.startIdentity
    || processIdentityStatus(native) !== "alive") return;
  try {
    const group = await fs.promises.readFile(`/proc/${native.pid}/cgroup`, "utf8");
    const parent = managerPath(uid);
    const work = group.includes(workSlice + "/");
    const expected = "0::" + parent + scopePath(unit, work);
    if (group !== expected + "\n" && group !== expected + "/agent\n") return;
    const manager = await managerIdentity("/sys/fs/cgroup" + parent);
    if (processIdentityStatus(native) === "alive") return { waiter, native, uid, unit, work, manager };
  } catch { /* Missing evidence leaves this launch fenced on the same boot. */ }
}

export function validSetupScope(scope: SetupScope): boolean {
  return !!scope && Number.isSafeInteger(scope.uid) && scope.uid >= 0
    && typeof scope.unit === "string" && agentUnit.test(scope.unit)
    && typeof scope.work === "boolean" && typeof scope.manager === "string" && /^\d+:\d+$/.test(scope.manager)
    && [scope.waiter, scope.native].every(root => Number.isSafeInteger(root?.pid) && root.pid > 1
      && typeof root.startIdentity === "string" && !!root.startIdentity && typeof root.bootEpoch === "string" && !!root.bootEpoch)
    && scope.waiter.pid !== scope.native.pid && scope.waiter.bootEpoch === scope.native.bootEpoch;
}

export type SetupExitProof = "previous boot" | "empty scope" | "collected scope";

/** Read the kernel's recursive population bit after both launch roots died.
 * Forks, detached processes and children with scrubbed environments remain
 * members. ENOENT on the events file alone never proves collection. */
export async function proveSetupExit(roots: ProcessIdentity[], scope: SetupScope | undefined): Promise<SetupExitProof | undefined> {
  const boot = systemBootEpoch();
  if (!boot || !roots.length) return;
  if (roots.every(root => root.bootEpoch && differentKernelBoot(root.bootEpoch, boot))) return "previous boot";
  if (!scope || !validSetupScope(scope) || scope.uid !== process.getuid?.() || scope.native.bootEpoch !== boot
    || roots.length !== 2 || ![scope.waiter, scope.native].every(bound => roots.some(root =>
      root.pid === bound.pid && root.startIdentity === bound.startIdentity && root.bootEpoch === boot))) return;
  const manager = "/sys/fs/cgroup" + managerPath(scope.uid);
  const relative = scopePath(scope.unit, scope.work);
  try {
    if (await managerIdentity(manager) !== scope.manager) return;
    let proof: SetupExitProof | undefined;
    try {
      const events = await fs.promises.readFile(manager + relative + "/cgroup.events", "utf8");
      const population = events.split("\n").filter(line => line.startsWith("populated"));
      if (population.length === 1 && population[0] === "populated 0") proof = "empty scope";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
      // An idle slice may have been collected along with the launch unit.
      let parent = manager;
      for (const component of relative.slice(1).split("/")) {
        if (!(await fs.promises.readdir(parent)).includes(component)) {
          proof = "collected scope";
          break;
        }
        parent += "/" + component;
      }
    }
    if (proof && await managerIdentity(manager) === scope.manager && process.getuid?.() === scope.uid) return proof;
  } catch { /* An unreadable or replaced hierarchy is not evidence of exit. */ }
}
