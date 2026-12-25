import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SUPPORTED_CODEX_VERSIONS } from "@/lib/accounts/codexVersions";
import { codexFirstInstallBinary, updateDirectory } from "@/lib/codexUpdate/installation";
import { productionUpdatePorts, UpdateCommandFailure } from "@/lib/codexUpdate/production";
import { CodexFirstInstallRefused, CodexUpdateProbeFailure, installCodexFirst, type UpdatePorts } from "@/lib/codexUpdate/update";

import { InstallCanceled, InstallError, type PackageInstallContext } from "./job";
import type { InstallSource } from "./sources";

/**
 * Codex's Install (docs/design/onboarding-v2.md §4.3 and §12.4): the package,
 * through the Codex updater's own isolated install and compatibility probe,
 * pinned to the newest version this product has been read against. Scripts
 * stay disabled and no shell profile is edited. The result is the link the
 * updater recognizes, in a folder the command search covers.
 */

/** The newest reviewed protocol snapshot names the version (`src/lib/accounts/protocol/`). */
export function codexInstallVersion(): string {
  return SUPPORTED_CODEX_VERSIONS[0]!;
}

const REGISTRY_TIMEOUT_MS = 15_000;
const REGISTRY_LIMIT_BYTES = 4 * 1024 * 1024;

/** Whether the registry answers for the pinned version, read within a bound. A refusal here is a failed download. */
export async function registryHasVersion(registry: string, name: string, version: string, signal: AbortSignal): Promise<void> {
  const refuse = (reason: string): never => { throw new InstallError("download_failed", { started: false }, reason); };
  let response: Response;
  try {
    response = await fetch(`${registry}/${name.replace("/", "%2f")}/${version}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(REGISTRY_TIMEOUT_MS)]), redirect: "error" });
  } catch {
    if (signal.aborted) throw new InstallCanceled();
    return refuse("the package registry did not answer");
  }
  if (!response.ok || !response.body) { await response.body?.cancel().catch(() => {}); refuse(`the package registry answered ${response.status}`); }
  const reader = response.body!.getReader();
  let bytes = 0, body = "";
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > REGISTRY_LIMIT_BYTES) refuse("the package registry's answer is too large");
      body += decoder.decode(chunk.value, { stream: true });
    }
  } catch (error) {
    if (error instanceof InstallError) throw error;
    if (signal.aborted) throw new InstallCanceled();
    refuse("the package registry's answer was cut off");
  } finally { await reader.cancel().catch(() => {}); }
  let row: { name?: unknown; version?: unknown };
  try { row = JSON.parse(body) as typeof row; } catch { return refuse("the package registry's answer is not a package"); }
  if (row.name !== name || row.version !== version) refuse("the package registry answered for another package");
}

/** The updater's failures as the row's codes: a command that ran and exited, one that ran out of time, a probe that refused the version. */
export function codexInstallFailure(error: unknown, signal: AbortSignal): Error {
  if (error instanceof InstallError || error instanceof InstallCanceled) return error;
  if (signal.aborted) return signal.reason instanceof InstallError ? signal.reason : new InstallCanceled();
  if (error instanceof CodexFirstInstallRefused) return new InstallError("installer_failed", { started: false }, error.message);
  if (error instanceof CodexUpdateProbeFailure) return new InstallError("installer_failed", { started: true }, `the compatibility check failed: ${error.check}`);
  if (error instanceof UpdateCommandFailure) {
    const exit = /^command exit (\d+)/.exec(error.message);
    if (exit) return new InstallError("installer_failed", { exitCode: Number(exit[1]), started: true }, `the package install exited with code ${exit[1]}`);
    if (error.message.startsWith("command deadline")) return new InstallError("timeout", { started: true }, "the package install ran past its time limit");
  }
  return new InstallError("installer_failed", { started: true }, error instanceof Error ? error.message : "the package install failed");
}

export type CodexInstallSeams = {
  version?: string;
  /** The updater's ports for one attempt; production builds them over a scratch directory. */
  ports?: (scratch: string, signal: AbortSignal, binary: string) => Pick<UpdatePorts, "install" | "version" | "probe" | "prune">;
  reachable?: typeof registryHasVersion;
};

export async function installCodexPackage(source: Extract<InstallSource, { kind: "package" }>, context: PackageInstallContext, seams: CodexInstallSeams = {}): Promise<void> {
  const version = seams.version ?? codexInstallVersion();
  const binary = codexFirstInstallBinary(context.home);
  context.log(`installing ${source.name}@${version} into ${updateDirectory(binary).replace(context.home, "~")}`);
  await (seams.reachable ?? registryHasVersion)(source.registry, source.name, version, context.signal);
  const scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), "codex-install-"));
  try {
    const ports = seams.ports ? seams.ports(scratch, context.signal, binary) : productionPorts(scratch, context.signal, binary);
    await installCodexFirst(binary, version, ports, (stage) => {
      context.log(stage === "fetch" ? "fetching the package" : stage === "probe" ? "checking the version against this Delegatus" : "linking the command");
      if (stage === "probe") context.step("install");
    });
  } catch (error) {
    throw codexInstallFailure(error, context.signal);
  } finally {
    await fs.promises.rm(scratch, { recursive: true, force: true });
  }
}

function productionPorts(scratch: string, signal: AbortSignal, binary: string): UpdatePorts {
  /* The compatibility probe is bundled with a built release, as the updater reads it. */
  const probeFile = path.join(process.cwd(), "dist/gate/codex-probe.test.ts");
  if (!fs.existsSync(probeFile)) throw new InstallError("installer_failed", { started: false }, "the bundled compatibility probe is unavailable in this build");
  const bun = process.versions.bun ? process.execPath : process.env.LLV_BUN_EXECUTABLE || "bun";
  return productionUpdatePorts({ bun, probeFile, scratch, current: () => true, report: async () => {}, versionsDirectory: path.join(updateDirectory(binary), "versions"), signal });
}
