import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SUPPORTED_CODEX_VERSIONS } from "@/lib/accounts/codexVersions";
import { installedTarget, updateDirectory } from "@/lib/codexUpdate/installation";
import { UpdateCommandFailure } from "@/lib/codexUpdate/production";
import { CodexFirstInstallRefused, CodexUpdateProbeFailure, type UpdatePorts } from "@/lib/codexUpdate/update";

import { codexInstallFailure, codexInstallVersion, installCodexPackage, registryHasVersion, type CodexInstallSeams } from "./codex";
import { InstallCanceled, InstallError, type PackageInstallContext } from "./job";
import { INSTALL_SOURCES } from "./sources";

/* Codex's Install through the updater's ports, with the registry and the package faked: nothing is fetched from npm. */

const SOURCE = INSTALL_SOURCES.codex as Extract<typeof INSTALL_SOURCES.codex, { kind: "package" }>;
const roots: string[] = [];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function work(version = "0.173.0") {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-first-home-")));
  roots.push(home);
  const calls: string[] = [], steps: string[] = [], lines: string[] = [];
  const abort = new AbortController();
  const context: PackageInstallContext = { home, signal: abort.signal, step: (step) => { steps.push(step); }, log: (line) => { lines.push(line); } };
  const binary = path.join(home, ".local/bin/codex");
  const packageIn = (directory: string, packed: string) => {
    const prefix = path.join(directory, `${packed}-fixture`), bin = path.join(prefix, "node_modules/@openai/codex/bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "../package.json"), JSON.stringify({ name: "@openai/codex", version: packed }));
    fs.writeFileSync(path.join(bin, "codex.js"), `#!/bin/sh\necho "codex-cli ${packed}"\n`, { mode: 0o755 });
    return path.join(bin, "codex.js");
  };
  const ports: Pick<UpdatePorts, "install" | "version" | "probe" | "prune"> = {
    install: async (asked, directory) => { calls.push(`install ${asked}`); return packageIn(directory, asked); },
    version: async (file) => JSON.parse(fs.readFileSync(path.join(path.dirname(fs.realpathSync(file)), "../package.json"), "utf8")).version,
    probe: async (asked) => { calls.push(`probe ${asked}`); },
    prune: async (keep) => {
      calls.push(`prune ${keep.length}`);
      const versions = path.join(updateDirectory(binary), "versions");
      for (const name of fs.existsSync(versions) ? fs.readdirSync(versions) : []) if (!keep.some((target) => target.startsWith(path.join(versions, name)))) fs.rmSync(path.join(versions, name), { recursive: true, force: true });
    },
  };
  const seams: CodexInstallSeams = { version, ports: () => ports, reachable: async (registry, name, asked) => { calls.push(`registry ${registry} ${name} ${asked}`); } };
  return { home, binary, calls, steps, lines, abort, context, ports, seams };
}

test("the pinned version is the newest reviewed protocol snapshot", () => {
  expect(codexInstallVersion()).toBe(SUPPORTED_CODEX_VERSIONS[0]!);
  expect(fs.existsSync(path.join("src/lib/accounts/protocol", codexInstallVersion(), "manifest.json"))).toBeTrue();
});

test("the first install fetches the pinned package, probes it and links the command where the search and the updater find it", async () => {
  const { home, binary, calls, steps, lines, context, seams } = work();
  await installCodexPackage(SOURCE, context, seams);
  expect(calls).toEqual(["registry https://registry.npmjs.org @openai/codex 0.173.0", "prune 0", "install 0.173.0", "probe 0.173.0"]);
  expect(steps).toEqual(["install"]);
  expect(fs.lstatSync(binary).isSymbolicLink()).toBeTrue();
  const target = installedTarget(binary);
  expect(target).toBe(path.join(home, ".local/bin/.delegatus-codex/versions/0.173.0-fixture/node_modules/@openai/codex/bin/codex.js"));
  expect(lines[0]).toBe("installing @openai/codex@0.173.0 into ~/.local/bin/.delegatus-codex");
  /* No shell profile was written. */
  expect(fs.readdirSync(home).sort()).toEqual([".local"]);
});

test("a registry that does not answer is a failed download, and nothing is installed", async () => {
  const { binary, calls, context, seams } = work();
  seams.reachable = async () => { throw new InstallError("download_failed", { started: false }, "the package registry did not answer"); };
  await expect(installCodexPackage(SOURCE, context, seams)).rejects.toMatchObject({ code: "download_failed", detail: { started: false } });
  expect(calls).toEqual([]);
  expect(fs.existsSync(binary)).toBeFalse();
});

test.each([
  ["a package install that exits", () => new UpdateCommandFailure("command exit 23", "diagnostics"), { code: "installer_failed", detail: { exitCode: 23, started: true } }],
  ["a package install past its deadline", () => new UpdateCommandFailure("command deadline or output bound", ""), { code: "timeout", detail: { started: true } }],
  ["a version the compatibility probe refuses", () => new CodexUpdateProbeFailure("app-server schema"), { code: "installer_failed", detail: { started: true } }],
  ["a package that names another version", () => new Error("version mismatch"), { code: "installer_failed", detail: { started: true } }],
] as Array<[string, () => Error, Record<string, unknown>]>)("%s fails with its code and leaves no command and no package behind", async (_name, failure, expected) => {
  const { home, binary, calls, context, ports, seams } = work();
  ports.probe = async () => { throw failure(); };
  await expect(installCodexPackage(SOURCE, context, seams)).rejects.toMatchObject(expected);
  expect(calls.at(-1)).toBe("prune 0");
  expect(fs.existsSync(binary)).toBeFalse();
  expect(fs.readdirSync(path.join(home, ".local/bin/.delegatus-codex/versions"))).toEqual([]);
});

test("a command that already stands at the install location is left alone", async () => {
  const { binary, calls, context, seams } = work();
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, "#!/bin/sh\nexit 1\n", { mode: 0o600 });
  await expect(installCodexPackage(SOURCE, context, seams)).rejects.toMatchObject({ code: "installer_failed", detail: { started: false } });
  expect(fs.readFileSync(binary, "utf8")).toBe("#!/bin/sh\nexit 1\n");
  expect(calls).toEqual(["registry https://registry.npmjs.org @openai/codex 0.173.0"]);
});

test("a cancel during the package install is a cancel, and a time limit keeps its own code", async () => {
  const { binary, abort, context, ports, seams } = work();
  ports.install = () => new Promise<string>((_, reject) => { abort.signal.addEventListener("abort", () => reject(new UpdateCommandFailure("command canceled", "")), { once: true }); queueMicrotask(() => abort.abort()); });
  await expect(installCodexPackage(SOURCE, context, seams)).rejects.toBeInstanceOf(InstallCanceled);
  expect(fs.existsSync(binary)).toBeFalse();
  const timed = new AbortController();
  timed.abort(new InstallError("timeout", { started: true }));
  expect(codexInstallFailure(new UpdateCommandFailure("command canceled", ""), timed.signal)).toMatchObject({ code: "timeout" });
  expect(codexInstallFailure(new CodexFirstInstallRefused("occupied"), new AbortController().signal)).toMatchObject({ code: "installer_failed", detail: { started: false } });
});

test("the registry check reads the pinned version within a bound", async () => {
  const answers: Record<string, Response> = {};
  const asked: string[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(request) {
    const pathname = new URL(request.url).pathname;
    asked.push(pathname);
    return answers[pathname]?.clone() ?? new Response("{}", { status: 404 });
  } });
  stops.push(() => server.stop(true));
  const registry = `http://127.0.0.1:${server.port}`, signal = new AbortController().signal;
  answers["/@openai%2fcodex/0.173.0"] = Response.json({ name: "@openai/codex", version: "0.173.0" });
  await registryHasVersion(registry, "@openai/codex", "0.173.0", signal);
  expect(asked).toEqual(["/@openai%2fcodex/0.173.0"]);
  await expect(registryHasVersion(registry, "@openai/codex", "9.9.9", signal)).rejects.toMatchObject({ code: "download_failed" });
  answers["/@openai%2fcodex/0.171.0"] = Response.json({ name: "another-package", version: "0.171.0" });
  await expect(registryHasVersion(registry, "@openai/codex", "0.171.0", signal)).rejects.toMatchObject({ code: "download_failed" });
  answers["/@openai%2fcodex/0.170.0"] = new Response("x".repeat(5 * 1024 * 1024));
  await expect(registryHasVersion(registry, "@openai/codex", "0.170.0", signal)).rejects.toMatchObject({ code: "download_failed" });
  const canceled = new AbortController();
  canceled.abort();
  await expect(registryHasVersion(registry, "@openai/codex", "0.173.0", canceled.signal)).rejects.toBeInstanceOf(InstallCanceled);
});
