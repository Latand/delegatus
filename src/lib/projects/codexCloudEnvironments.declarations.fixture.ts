import { createHash } from "node:crypto";
import { expect } from "bun:test";
import { cloudEnvironmentTestContext } from "./codexCloudEnvironments.fixture";
import { deriveRepositorySetup, readRepositorySetup, type RepositorySetupFiles } from "./cloudEnvironmentSetup";
import { readCloudEnvironmentBindings } from "./codexCloudEnvironments";
import { setCodexCloudEnvironmentId } from "./settings";

export const environmentId = "asenvcfg_account-a";
export const bunRoot: RepositorySetupFiles = { ".bun-version": "1.4.0", "bun.lock": "" };
export const nodeRoot: RepositorySetupFiles = { ".node-version": "22.16.0", "package-lock.json": "" };
export type Fixture = ReturnType<ReturnType<typeof cloudEnvironmentTestContext>["fixture"]>;
export const approvals = (f: Fixture) => f.backend.calls.filter(call => call.path.endsWith("/approve/begin")).length;
export const writes = (f: Fixture) => f.backend.calls.filter(call => ["POST", "PATCH"].includes(call.method)).length;
export const script = (f: Fixture) => String(f.backend.configs.get(environmentId)!.install_script);
export const binding = (f: Fixture) => readCloudEnvironmentBindings(f.input.project).bindings.find(row => row.kind === "automatic")!;
export const declare = (f: Fixture, files: RepositorySetupFiles) => { f.backend.dependencies.repositorySetup = async (_repository, _ref, guard) => { guard(); return files; }; };
/** One context per test file, like the one it extends. */
export function declarationTestContext() {
  const context = cloudEnvironmentTestContext();
  /** Reach readiness on the root setup alone, before the repository's other declarations are read. */
  async function readyOn(root: RepositorySetupFiles, selected: boolean) {
    const f = context.fixture({ setupFiles: root });
    if (selected) expect(setCodexCloudEnvironmentId(f.input.project, environmentId)).toBe(true);
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    return f;
  }
  return { ...context, readyOn };
}

const sha = (letter: string) => letter.repeat(40);
/** The real snapshot reader over a repository whose recursive listing can fail. */
export function repository(f: Fixture, state: { listing: "ok" | "fails" | "truncated"; bun?: string; nested?: string[] }) {
  f.backend.dependencies.repositorySetup = (name, ref, guard) => readRepositorySetup(name, ref, guard, async args => {
    const endpoint = args[1]!, blob = (file: string, letter: string) => ({ path: file, type: "blob", mode: "100644", sha: sha(letter), size: letter === "b" ? (state.bun ?? "1.4.0").length : 9 });
    if (endpoint.includes("/commits/")) return JSON.stringify({ sha: sha("a") });
    if (endpoint.includes("/blobs/")) return JSON.stringify({ encoding: "base64", content: Buffer.from(state.bun ?? "1.4.0").toString("base64") });
    if (!endpoint.endsWith("?recursive=1")) return JSON.stringify({ truncated: false, tree: [blob(".bun-version", "b"), blob("bun.lock", "c"), { path: "web", type: "tree", mode: "040000", sha: sha("d") }] });
    if (state.listing === "fails") throw new Error("provider unavailable");
    return JSON.stringify({ truncated: state.listing === "truncated", tree: state.listing === "truncated" ? [] : (state.nested ?? ["web/bun.lock"]).map(file => blob(file, "e")) });
  });
}
export const full = deriveRepositorySetup({ ...bunRoot, "web/bun.lock": "" }).installScript;

/** The entry for a file in a root, recursive or package-directory listing. */
const listed = (response: { tree?: Record<string, unknown>[] }, file: string) => response.tree?.find(entry => entry.path === file || `.delegatus/${entry.path}` === file) ?? {};
/** What a provider response can lack while it still parses as JSON. */
export const damage: Record<string, (response: { tree?: Record<string, unknown>[]; truncated?: unknown; content?: string }, file: string) => void> = {
  "an entry without its mode": (response, file) => { delete listed(response, file).mode; },
  "an entry without its type": (response, file) => { delete listed(response, file).type; },
  "an entry without its hash": (response, file) => { delete listed(response, file).sha; },
  "a file entry without its size": (response, file) => { delete listed(response, file).size; },
  "a listing that does not say whether it is whole": response => { delete response.truncated; },
  "invalid Base64": response => { if (response.content) response.content = `*${response.content.slice(1)}`; },
  "content cut short": response => { if (response.content) response.content = Buffer.from(response.content, "base64").subarray(0, -1).toString("base64"); },
};
export type Broken = "listing" | "directory" | "directory truncated" | "python" | "rust" | "package file";
/** The real snapshot reader over whole repository contents, where any single
 * read of an additional declaration can fail. */
export function hosted(f: Fixture, state: { files: RepositorySetupFiles; broken?: Broken; damaged?: { how: string; file: string }; links?: string[] }) {
  const shas = new Map<string, string>(), id = (name: string) => { const known = shas.get(name) ?? (shas.size + 16).toString(16).padStart(40, "0"); shas.set(name, known); return known; };
  const blob = (name: string, as = name) => ({ path: as, type: "blob", mode: state.links?.includes(name) ? "120000" : "100644", sha: id(name), size: state.files[name]!.length });
  const failing: Partial<Record<Broken, string>> = { python: ".python-version", rust: "rust-toolchain.toml", "package file": ".delegatus/apt-packages" };
  f.backend.dependencies.repositorySetup = (name, ref, guard) => readRepositorySetup(name, ref, guard, async args => {
    const text = await answer(args), damaged = state.damaged, response = JSON.parse(text);
    // Damage only what concerns the one declaration, wherever it is listed or read.
    if (!damaged || response.encoding && !args[1]!.endsWith(id(damaged.file))) return text;
    damage[damaged.how]!(response, damaged.file); return JSON.stringify(response);
  });
  const answer = async (args: string[]) => {
    const endpoint = args[1]!, names = Object.keys(state.files);
    if (endpoint.includes("/commits/")) return JSON.stringify({ sha: id("commit") });
    if (endpoint.includes("/blobs/")) {
      const file = names.find(candidate => endpoint.endsWith(id(candidate)))!;
      if (state.broken && failing[state.broken] === file) throw new Error("provider unavailable");
      return JSON.stringify({ encoding: "base64", content: Buffer.from(state.files[file]!).toString("base64") });
    }
    if (endpoint.endsWith(id("directory:.delegatus"))) {
      if (state.broken === "directory") throw new Error("provider unavailable");
      const truncated = state.broken === "directory truncated";
      return JSON.stringify({ truncated, tree: truncated ? [] : names.filter(file => file === ".delegatus/apt-packages").map(file => blob(file, "apt-packages")) });
    }
    if (endpoint.endsWith("?recursive=1")) {
      if (state.broken === "listing") throw new Error("provider unavailable");
      return JSON.stringify({ truncated: false, tree: names.map(file => blob(file)) });
    }
    return JSON.stringify({ truncated: false, tree: [...names.filter(file => !file.includes("/")).map(file => blob(file)),
      ...[".delegatus", "web"].map(directory => ({ path: directory, type: "tree", mode: "040000", sha: id(`directory:${directory}`) }))] });
  };
}
export const everything: RepositorySetupFiles = { ...bunRoot, "web/bun.lock": "", ".python-version": "3.14\n", ".delegatus/apt-packages": "jq\n",
  "rust-toolchain.toml": '[toolchain]\nchannel = "1.85.0"\ncomponents = ["clippy"]\n' };
export const declared: Record<Broken, string> = { listing: "web/bun.lock", directory: ".delegatus/apt-packages", "directory truncated": ".delegatus/apt-packages",
  "package file": ".delegatus/apt-packages", python: ".python-version", rust: "rust-toolchain.toml" };
export const without = (name: string) => Object.fromEntries(Object.entries(everything).filter(([file]) => file !== name));

/** A checksum is computed over any text, so it proves no generated structure. */
export const sealed = (body: string) => `# Delegatus repository setup v1\n# sha256:${createHash("sha256").update(body).digest("hex")}\n${body}`;
export const bodyOf = (text: string) => text.split("\n").slice(2).join("\n");
