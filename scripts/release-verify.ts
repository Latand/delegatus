/** Release preflight refreshes origin/main; publication verification is read-only. */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
export interface ReleasePreflight {
  tag: string; version: string; localTag: "absent" | "matching" | "conflict"; remoteTag: "absent" | "matching" | "conflict"; npmVersion: boolean;
  files: string[]; provenance: boolean; clean: boolean;
}
export type PreflightAction = "create-and-push" | "push-existing" | "verify-remote";
export function releasePreflight(input: ReleasePreflight): string[] {
  const errors: string[] = [];
  if (!/^v\d+\.\d+\.\d+$/.test(input.tag) || input.tag !== `v${input.version}`) errors.push("tag/version mismatch");
  if (input.localTag === "conflict" || input.remoteTag === "conflict"
    || input.remoteTag === "matching" && input.localTag !== "matching") errors.push("release tag conflicts with the reviewed local or remote object");
  if (input.npmVersion && input.remoteTag !== "matching") errors.push("npm version already exists");
  if (!input.clean) errors.push("release head is dirty");
  if (!input.provenance) errors.push("README provenance does not match the retained capture record or release files; check the approved capture seal and LLV_README_EVIDENCE_DIR");
  if (input.files.some(f => !/^(CHANGELOG\.md|package\.json|bun\.lock|README\.md)$/.test(f) && !/^(patches|scripts|docs\/media\/readme)\//.test(f))) errors.push("diff includes product paths");
  return errors;
}
export interface PublishedRelease {
  version: string; npmVersion: string; latest: string; integrity: string;
  runs: (string | null)[]; images: { digest: string; platforms: string[] }[];
}
export function releasePublished(input: PublishedRelease): string[] {
  const errors: string[] = [];
  if (input.npmVersion !== input.version || input.latest !== input.version || !input.integrity) errors.push("npm version/latest/integrity not verified");
  if (input.runs.length !== 3 || input.runs.some(run => run !== "success")) errors.push("publication workflows not successful");
  if (input.images.length !== 3 || new Set(input.images.map(i => i.digest)).size !== 1 || input.images.some(i => !i.digest || !["linux/amd64", "linux/arm64"].every(p => i.platforms.includes(p)))) errors.push("Docker tags/digest/platforms not verified");
  return errors;
}
function isReleaseTagObject(content: string, tag: string, commit: string, version: string, cut?: string): boolean {
  const separator = content.indexOf("\n\n");
  const headers = separator < 0 ? "" : content.slice(0, separator);
  const tagMessage = separator < 0 ? "" : content.slice(separator + 2).trimEnd();
  const validMessage = cut
    ? tagMessage === `Delegatus ${version}\n\nRelease-Cut: ${cut}`
    : tagMessage === `Delegatus ${version}` || new RegExp(`^Delegatus ${version}\\n\\nRelease-Cut: [a-f0-9]{40}$`).test(tagMessage);
  return !!headers && headers.split("\n").includes(`object ${commit}`)
    && headers.split("\n").includes("type commit") && headers.split("\n").includes(`tag ${tag}`)
    && validMessage;
}
export function releaseCutFromTag(content: string): string | null {
  const separator = content.indexOf("\n\n");
  const message = separator < 0 ? "" : content.slice(separator + 2).trimEnd();
  const match = /^Delegatus \d+\.\d+\.\d+\n\nRelease-Cut: ([a-f0-9]{40})$/.exec(message);
  return match?.[1] ?? null;
}
type CaptureInputs = { generatorSha256: string; seedSha256: string };
const mediaPath = "docs/media/readme";
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

function captureIdentity(record: Buffer): string {
  const { runId } = JSON.parse(record.toString("utf8"));
  if (typeof runId !== "string" || !/^llv-readme-[a-zA-Z0-9_-]+$/.test(runId)) throw new Error("invalid README run");
  return runId + ":" + digest(record);
}

async function gitObject(root: string, ...args: string[]) {
  const { stdout } = await promisify(execFile)("git", ["--no-replace-objects", ...args], {
    cwd: root, encoding: "buffer", timeout: 15_000, maxBuffer: 8 * 1024 * 1024,
  });
  return stdout;
}

/** Record the successful capture before its worktree is reused for review. */
export async function captureSealAt(root: string, revision: string): Promise<string> {
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error("missing README capture revision");
  return captureIdentity(await gitObject(root, "cat-file", "blob", revision + ":" + mediaPath + "/capture-run.json"));
}

export async function verifiedCaptureSeal(root: string, source: string, integrated: string, directory: string) {
  const seal = await captureSealAt(root, source);
  const inputs = {
    generatorSha256: digest(await gitObject(root, "cat-file", "blob", source + ":scripts/capture-readme-media.ts")),
    seedSha256: digest(await gitObject(root, "cat-file", "blob", source + ":scripts/readme-demo-state.ts")),
  };
  return await verifyCapturedTree(root, integrated, inputs, seal, directory) ? seal : undefined;
}

function validCapture(root: string, inputs: CaptureInputs, evidenceDir: string | undefined, files: Map<string, Buffer>): boolean {
  const record = files.get("capture-run.json")!;
  if (!record.equals(files.get("provenance.json")!)) return false;
  captureIdentity(record);
  const p = JSON.parse(record.toString("utf8"));
  if (p.schemaVersion !== 2 || typeof p.capturedAt !== "string" || new Date(p.capturedAt).toISOString() !== p.capturedAt
    || p.classification !== "synthetic" || p.generator !== "scripts/capture-readme-media.ts" || p.seed !== "scripts/readme-demo-state.ts"
    || p.generatorSha256 !== inputs.generatorSha256 || p.seedSha256 !== inputs.seedSha256) return false;
  if (!evidenceDir || !path.isAbsolute(evidenceDir)) return false;
  const retained = path.join(fs.realpathSync(evidenceDir), p.runId + ".json");
  const stat = fs.lstatSync(retained);
  if (retained.startsWith(fs.realpathSync(root) + path.sep) || !stat.isFile() || stat.nlink !== 1
    || !record.equals(fs.readFileSync(retained))) return false;
  const remaining = new Set([...files.keys()].filter(file => file.endsWith(".svg")));
  return remaining.size === 8 && Array.isArray(p.assets) && p.assets.length === 8
    && p.assets.every((asset: { path: string; sha256: string }) =>
      remaining.delete(asset.path) && digest(files.get(asset.path)!) === asset.sha256);
}

function captureFile(name: string) {
  return name === "capture-run.json" || name === "provenance.json" || name.endsWith(".svg");
}

/** Local diagnostic for the capture writer. Tag preflight reads Git below. */
export function readmeProvenance(root: string, inputs?: CaptureInputs, evidenceDir = process.env.LLV_README_EVIDENCE_DIR): boolean {
  try {
    const base = path.join(root, mediaPath);
    const files = new Map(fs.readdirSync(base).filter(captureFile).map(name => [name, fs.readFileSync(path.join(base, name))]));
    return validCapture(root, inputs ?? {
      generatorSha256: digest(fs.readFileSync(path.join(root, "scripts/capture-readme-media.ts"))),
      seedSha256: digest(fs.readFileSync(path.join(root, "scripts/readme-demo-state.ts"))),
    }, evidenceDir, files);
  } catch { return false; }
}

export async function verifyCapturedTree(root: string, revision: string, inputs: CaptureInputs,
  seal?: string, evidenceDir = process.env.LLV_README_EVIDENCE_DIR): Promise<boolean> {
  if (!seal || !/^[a-f0-9]{40}$/.test(revision)) return false;
  try {
    const tree = await gitObject(root, "ls-tree", "-z", revision + ":" + mediaPath);
    const files = new Map<string, Buffer>();
    for (const entry of tree.toString("utf8").split("\0")) {
      const tab = entry.indexOf("\t");
      const name = entry.slice(tab + 1);
      if (!captureFile(name)) continue;
      const blob = /^100644 blob ([a-f0-9]{40})$/.exec(entry.slice(0, tab));
      if (!blob || files.size >= 10) return false;
      files.set(name, await gitObject(root, "cat-file", "blob", blob[1]!));
    }
    return captureIdentity(files.get("capture-run.json")!) === seal && validCapture(root, inputs, evidenceDir, files);
  } catch { return false; }
}
export interface VerifyPorts {
  command: (file: string, args: string[]) => Promise<string>;
  readFileAt?: (revision: string, file: string) => Promise<Uint8Array>;
  registry: (url: string) => Promise<Record<string, unknown> | null>;
  provenance: (inputs: CaptureInputs, revision: string, seal?: string) => boolean | Promise<boolean>;
  now: () => number; wait: () => Promise<void>;
}
export interface VerifyResult { errors: string[]; nextStep?: PreflightAction; tagCommit?: string }
async function readRegistry(url: string, timeout = 30_000): Promise<Record<string, unknown> | null> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`npm error code E${response.status}: npm registry read failed`);
  const value: unknown = await response.json();
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("npm registry returned invalid metadata");
  return value as Record<string, unknown>;
}
const productionPorts: VerifyPorts = {
  command: async (file, args) => (await promisify(execFile)(file, args, { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim(),
  readFileAt: async (revision, file) => (await promisify(execFile)("git", ["--no-replace-objects", "show", `${revision}:${file}`],
    { encoding: "buffer", timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })).stdout as Buffer,
  registry: readRegistry, provenance: (inputs, revision, seal) => verifyCapturedTree(process.cwd(), revision, inputs, seal), now: Date.now, wait: () => new Promise(resolve => setTimeout(resolve, 30_000)),
};
/** Read only exact-version manifests and the dedicated dist-tags endpoint. */
async function registryView(spec: string, field: string, timeout: number): Promise<unknown> {
  const separator = spec.lastIndexOf("@");
  const name = separator > 0 ? spec.slice(0, separator) : spec;
  const version = separator > 0 ? spec.slice(separator + 1) : "";
  if (!name || !["version", "dist.integrity", "dist-tags"].includes(field) || field !== "dist-tags" && !version) {
    throw new Error("expected an exact package version and version or dist.integrity, or a package name and dist-tags");
  }
  const url = field === "dist-tags"
    ? `https://registry.npmjs.org/-/package/${encodeURIComponent(name)}/dist-tags`
    : `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
  const value = await readRegistry(url, timeout);
  if (value === null) throw new Error("npm error code E404\npackage metadata is not yet visible");
  if (field === "dist-tags") return value;
  const result = field === "version" ? value.version : (value.dist as { integrity?: unknown } | undefined)?.integrity;
  if (typeof result !== "string" || !result) throw new Error(`npm returned no ${field}`);
  return result;
}
/** One inspector serves all three tags of a run, so their digests hash the same output format. */
interface ImageInspector { fallback: boolean }
const IMAGE_INSPECTORS = [
  (image: string) => ["buildx", "imagetools", "inspect", image, "--raw"],
  (image: string) => ["manifest", "inspect", image],
];
async function inspectImage(ports: VerifyPorts, image: string, inspector: ImageInspector): Promise<string> {
  if (!inspector.fallback) {
    try { return await ports.command("docker", IMAGE_INSPECTORS[0](image)); }
    catch (buildxError) {
      try {
        const raw = await ports.command("docker", IMAGE_INSPECTORS[1](image));
        inspector.fallback = true;
        return raw;
      } catch (manifestError) {
        throw new Error(`docker image inspection failed for ${image}: buildx imagetools: ${errorText(buildxError)}; manifest inspect: ${errorText(manifestError)}`);
      }
    }
  }
  return await ports.command("docker", IMAGE_INSPECTORS[1](image));
}
function errorText(error: unknown): string { return (error instanceof Error ? error.message : String(error)).trim().split("\n")[0].slice(0, 300); }
function imageResult(raw: string) {
  const parsed = JSON.parse(raw);
  return { digest: createHash("sha256").update(raw).digest("hex"), platforms: (parsed.manifests ?? []).map((m: { platform: { os: string; architecture: string } }) => `${m.platform.os}/${m.platform.architecture}`) };
}
interface WorkflowRun { databaseId: number; headSha: string; displayTitle: string; status: string; conclusion: string | null }
export async function verifyRelease(tag: string, cut: string | null, ports: VerifyPorts = productionPorts, pullRequest?: string, seal?: string): Promise<VerifyResult> {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error("expected a v-prefixed release version");
  const git = (...args: string[]) => ports.command("git", args);
  const version = tag.slice(1);
  if (cut !== null) {
    if (!pullRequest) return { errors: ["release preflight requires --pr with the merged release PR number"] };
    if (!/^[1-9]\d*$/.test(pullRequest)) throw new Error("release PR must be a pull request number");
    if (!/^[a-f0-9]{40}$/i.test(cut)) throw new Error("cut must be an exact commit SHA");
    const head = await git("rev-parse", "HEAD");
    const pr = JSON.parse(await ports.command("gh", ["pr", "view", pullRequest, "--json", "state,baseRefName,headRefOid,mergeCommit"]));
    if (pr.state !== "MERGED" || pr.baseRefName !== "main" || !/^[a-f0-9]{40}$/.test(pr.mergeCommit?.oid ?? "")) {
      return { errors: ["release PR is unmerged; merge the reviewed release PR into main before tagging, then rerun preflight"] };
    }
    if (!/^[a-f0-9]{40}$/.test(pr.headRefOid ?? "")) return { errors: ["release PR's reviewed head is unreadable"] };
    const tagCommit = pr.mergeCommit.oid;
    if (head !== tagCommit) return { errors: ["release checkout differs from the PR's integrated main commit; review and check out that commit before tagging"] };
    try {
      await git("fetch", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main");
    } catch { return { errors: ["cannot refresh origin/main; restore access and rerun release preflight before tagging"] }; }
    try {
      await git("--no-replace-objects", "merge-base", "--is-ancestor", tagCommit, "refs/remotes/origin/main");
    } catch { return { errors: ["release tag commit is not on origin/main; merge the reviewed release PR first, then rerun preflight on its merged commit"] }; }
    await git("--no-replace-objects", "merge-base", "--is-ancestor", cut, tagCommit);
    const captureInputs = {
      generatorSha256: createHash("sha256").update(await (ports.readFileAt?.(pr.headRefOid, "scripts/capture-readme-media.ts")
        ?? git("--no-replace-objects", "show", `${pr.headRefOid}:scripts/capture-readme-media.ts`))).digest("hex"),
      seedSha256: createHash("sha256").update(await (ports.readFileAt?.(pr.headRefOid, "scripts/readme-demo-state.ts")
        ?? git("--no-replace-objects", "show", `${pr.headRefOid}:scripts/readme-demo-state.ts`))).digest("hex"),
    };
    const pkg = JSON.parse(await git("--no-replace-objects", "show", `${tagCommit}:package.json`));
    const registryURL = `https://registry.npmjs.org/${encodeURIComponent(pkg.name)}`;
    const local = await git("for-each-ref", "--format=%(refname)", `refs/tags/${tag}`);
    let localTag: ReleasePreflight["localTag"] = "absent";
    let localObject = "";
    let localCommit = "";
    if (local) {
      localObject = await git("rev-parse", `refs/tags/${tag}`);
      localCommit = await git("rev-parse", `refs/tags/${tag}^{commit}`);
      const type = await git("cat-file", "-t", `refs/tags/${tag}`);
      const content = await git("cat-file", "-p", `refs/tags/${tag}`);
      const tagged = JSON.parse(await git("show", `${tag}:package.json`));
      localTag = type === "tag" && localCommit === tagCommit && tagged.version === version
        && isReleaseTagObject(content, tag, tagCommit, version, cut) ? "matching" : "conflict";
    }
    const remote = (await git("ls-remote", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`)).split("\n")
      .map(line => line.trim().split(/\s+/)).filter(parts => parts.length === 2 && parts[0]);
    const remoteObject = remote.find(([, ref]) => ref === `refs/tags/${tag}`)?.[0];
    const remoteCommit = remote.find(([, ref]) => ref === `refs/tags/${tag}^{}`)?.[0];
    const remoteExists = !!remoteObject || !!remoteCommit;
    const remoteTag: ReleasePreflight["remoteTag"] = !remoteExists ? "absent"
      : localTag === "matching" && remoteObject === localObject && remoteCommit === tagCommit ? "matching" : "conflict";
    const errors = releasePreflight({ tag, version: pkg.version, localTag, remoteTag,
      npmVersion: !!await ports.registry(`${registryURL}/${version}`),
      // Compare the release PR's own files with its integrated first parent.
      files: (await git("--no-replace-objects", "diff", "--no-renames", "--name-only", `${tagCommit}^1`, tagCommit)).split("\n").filter(Boolean),
      clean: !(await git("status", "--porcelain")), provenance: await ports.provenance(captureInputs, tagCommit, seal) });
    if (await git("rev-parse", "HEAD") !== head) return { errors: ["release checkout head moved during preflight; review the new head before tagging"] };
    const nextStep: PreflightAction | undefined = errors.length ? undefined : remoteTag === "matching" ? "verify-remote"
      : localTag === "matching" ? "push-existing" : "create-and-push";
    return { errors, ...(nextStep ? { nextStep, tagCommit } : {}) };
  }
  const sha = await git("rev-parse", `refs/tags/${tag}^{commit}`);
  const object = await git("rev-parse", `refs/tags/${tag}`);
  const type = await git("cat-file", "-t", `refs/tags/${tag}`);
  const content = await git("cat-file", "-p", `refs/tags/${tag}`);
  const remote = (await git("ls-remote", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`)).split("\n").map(line => line.split(/\s+/));
  if (type !== "tag" || !remote.some(([id, ref]) => id === object && ref === `refs/tags/${tag}`)
    || !remote.some(([id, ref]) => id === sha && ref === `refs/tags/${tag}^{}`)
    || !isReleaseTagObject(content, tag, sha, version)) return { errors: ["remote annotated tag differs from the local release"] };
  const tagged = JSON.parse(await git("show", `${tag}:package.json`));
  if (tagged.version !== version) return { errors: ["tag/version mismatch"] };
  const registryURL = `https://registry.npmjs.org/${encodeURIComponent(tagged.name)}`;
  const repo = await ports.command("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]);
  const deadline = ports.now() + 90 * 60_000;
  let errors = ["publication not observed"];
  do {
    const runs: WorkflowRun[][] = [];
    for (const workflow of ["publish.yml", "docker-image.yml", "macos-newcomer.yml"]) runs.push(JSON.parse(await ports.command("gh", ["run", "list", "--workflow", workflow, "--limit", "100", "--json", "databaseId,headSha,displayTitle,status,conclusion"])));
    const npm = runs[0].find(r => r.headSha === sha || r.displayTitle === `Publish ${tag}`);
    const docker = runs[1].find(r => r.headSha === sha);
    const mac = runs[2].find(r => !!npm && r.displayTitle === `macOS install after npm run ${npm.databaseId}`);
    const selected = [npm, docker, mac];
    const failed = selected.find(r => r?.status === "completed" && r.conclusion !== "success");
    if (failed) {
      const log = await ports.command("gh", ["run", "view", String(failed.databaseId), "--log-failed"]);
      return { errors: [`workflow failed: ${failed.databaseId}\n${log.slice(-2000)}`] };
    }
    const manifest = await ports.registry(`${registryURL}/${version}`);
    const tags = await ports.registry(`https://registry.npmjs.org/-/package/${encodeURIComponent(tagged.name)}/dist-tags`) as { latest?: string } | null;
    const images: PublishedRelease["images"] = [];
    const imageInspector: ImageInspector = { fallback: false };
    if (selected.every(r => r?.conclusion === "success")) {
      const imageTags = [version, version.split(".").slice(0, 2).join("."), "latest"];
      for (const [index, imageTag] of imageTags.entries()) {
        const usingFallback = imageInspector.fallback;
        const raw = await inspectImage(ports, `ghcr.io/${repo.toLowerCase()}:${imageTag}`, imageInspector);
        if (index > 0 && !usingFallback && imageInspector.fallback) {
          for (let previous = 0; previous < index; previous++) {
            const previousRaw = await inspectImage(ports, `ghcr.io/${repo.toLowerCase()}:${imageTags[previous]}`, imageInspector);
            images[previous] = imageResult(previousRaw);
          }
        }
        images.push(imageResult(raw));
      }
    }
    errors = releasePublished({ version, npmVersion: String(manifest?.version ?? ""), latest: String(tags?.latest ?? ""), integrity: String((manifest?.dist as { integrity?: string })?.integrity ?? ""), runs: selected.map(r => r?.conclusion ?? null), images });
    if (!errors.length) return { errors: [] };
    if (ports.now() < deadline) await ports.wait();
  } while (ports.now() < deadline);
  return { errors };
}
if (import.meta.main) {
  const args = process.argv.slice(2); const tag = args[args.indexOf("--tag") + 1];
  const cut = args.includes("--preflight") ? args[args.indexOf("--cut") + 1] : null;
  try {
    if (args[0] === "--registry-view") {
      const value = await registryView(args[1], args[2], args.includes("--timeout-ms=5000") ? 5000 : 30_000);
      console.log(JSON.stringify(value ?? null));
      process.exit(0);
    }
    const result = await verifyRelease(tag, cut, productionPorts, args.includes("--pr") ? args[args.indexOf("--pr") + 1] : undefined,
      args.includes("--capture-seal") ? args[args.indexOf("--capture-seal") + 1] : undefined);
    if (result.errors.length) { console.error(result.errors.join("\n")); process.exitCode = 1; }
    else if (result.nextStep === "create-and-push") console.log(`release preflight passed; create the approved annotated tag on verified main commit ${result.tagCommit} with message "Delegatus ${tag.slice(1)}" and "Release-Cut: ${cut}", then push it`);
    else if (result.nextStep === "push-existing") console.log(`release preflight passed for ${result.tagCommit}; push the existing matching annotated tag object without retagging`);
    else if (result.nextStep === "verify-remote") console.log(`remote release tag matches ${result.tagCommit}; perform read-only publication verification and do not push`);
    else console.log("npm, Docker and macOS installation verified");
  } catch (error) { console.error(error instanceof Error ? error.message : "release verification failed"); process.exitCode = 1; }
}
