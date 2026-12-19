import fs from "node:fs";
import { StateSnapshotChangedError } from "@/lib/state/sqliteStateStore";
import { tickPipelinesController } from "../controllerPass";
import type { ProvisioningRecord } from "../provisioningRecord";
import type { ProvisionControllerFixture } from "./provisionControllerProcess";

export function incompleteInstallerCensusRetryAt(slot: ProvisioningRecord | undefined): number | undefined {
  if (slot?.step === "waitingForLegacyInstaller" && slot.status === "waiting" && !slot.legacyWriter) return slot.retryAt;
}

export async function driveProvisioning(ports: Parameters<typeof tickPipelinesController>[1], done: () => Promise<boolean>, timeoutMs = 8_000) {
  const stop = performance.now() + timeoutMs;
  while (!await done()) {
    if (performance.now() >= stop) throw new Error("fixture did not converge");
    await tickPipelinesController([], ports);
    await Bun.sleep(20);
  }
}

export function startFixtureController(input: Omit<ProvisionControllerFixture, "state">, cwd = process.cwd(), env = {}, preload?: string) {
  const child = Bun.spawn([process.execPath, "--no-env-file", ...(preload ? ["--preload", preload] : []),
    "src/lib/pipelines/fixtures/provisionControllerProcess.ts"], {
    cwd, env: { ...process.env, ...env,
      LLV_PROVISION_PROCESS_FIXTURE: JSON.stringify({ ...input, state: process.env.LLV_STATE_DIR }) },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: (input.timeoutMs ?? 28_000) + 2_000,
  });
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]).then(lines => lines.join("\n"));
  return {
    child, output,
    async stop(signal: NodeJS.Signals = "SIGTERM") {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
      await child.exited;
      await output;
    },
  };
}

export async function waitForFixture(predicate: () => boolean | Promise<boolean>, label: string, timeout = 8_000) {
  const deadline = performance.now() + timeout;
  for (;;) {
    try { if (await predicate()) return; }
    catch (error) { if (!(error instanceof StateSnapshotChangedError)) throw error; }
    if (performance.now() >= deadline) throw new Error(`fixture deadline: ${label}`);
    await Bun.sleep(15);
  }
}

export function fixtureLaunchCount(launches: string, checkout: string): number {
  return fs.existsSync(launches) ? fs.readFileSync(launches, "utf8").split("\n").filter(value => value === checkout).length : 0;
}

export function replaceFixtureFile(file: string, value: string) {
  const next = file + ".next";
  fs.writeFileSync(next, value);
  fs.renameSync(next, file);
}
