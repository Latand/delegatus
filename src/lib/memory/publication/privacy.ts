import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { canonicalSensitiveText } from "@/lib/privacy/canonicalText";
import { compactSensitiveText } from "@/lib/privacy/staticDetectors";
import { projectAliasSnapshot, recordedProjectRemotes } from "@/lib/projects/aliases";
import { projectCurationSnapshot } from "@/lib/projects/curation";
import { projectPresentationSnapshot } from "@/lib/projects/presentation";
import { readSelf } from "@/lib/links/self";
import { readProjectCatalog } from "@/lib/scanner/projectCatalogStore";
import { lastScannedProjectCatalog } from "@/lib/scanner/scanCache";
import { projectKeysIn } from "@/lib/transfer/projectKeys";
import { roleRowsWithPrefix } from "../roleViewSource";
import { machineRuleNamesProject } from "../roleProblems";
import { rulePrivacyHints } from "../roleStore";
import { ProfileError, type parseProfileTree } from "../localProfile/format";
import { isCanonicalPublicManifest } from "./manifest";

export type PrivateTree = ReturnType<typeof parseProfileTree>;
export type Files = Map<string, string>;
export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export function publicationPrivacy(tree: PrivateTree, privateRemotes: string[] = []) {
  const labels = new Set<string>();
  const add = (...values: (string | null | undefined)[]) => {
    for (const value of values) if (value?.trim()) labels.add(value.trim());
  };
  const repository = (remote?: string | null) => {
    if (remote) add(remote, remote.replace(/\.git\/?$/iu, "").split(/[/:\\]/u).filter(Boolean).at(-1));
  };
  add(tree.profile.name, readSelf()?.label, os.hostname());
  for (const remote of privateRemotes) repository(remote);
  for (const entry of readProjectCatalog().records().values()) {
    if (typeof entry.project === "string") add(entry.project);
    if (typeof entry.projectName === "string") add(entry.projectName);
    if (typeof entry.projectRoot === "string") repository(entry.projectRoot);
  }
  for (const [key, entry] of Object.entries(tree.profile.projects)) add(key, entry.name);
  for (const [key, remote] of Object.entries(recordedProjectRemotes({ strict: true }))) { add(key); repository(remote); }
  for (const [key, label] of Object.entries(projectAliasSnapshot({ strict: true }).displayNames)) add(key, label);
  for (const entry of projectCurationSnapshot().manualProjects) { add(entry.project, entry.displayName); repository(entry.root); }
  for (const [key, entry] of Object.entries(projectPresentationSnapshot())) add(key, entry.name?.value, entry.name?.folderName);
  for (const entry of lastScannedProjectCatalog() ?? []) {
    add(entry.project, entry.displayName);
    repository(entry.projectRoot);
    repository(entry.repository);
  }

  const why = new Set<string>();
  const rules = new Map<string, Set<string>>();
  const hinted = new Set<string>();
  const remember = (text: string, id: string, reason: string) => {
    const owners = rules.get(text) ?? new Set<string>();
    owners.add(id);
    rules.set(text, owners);
    if (reason) why.add(reason);
  };
  for (const row of tree.rules.values()) remember(row.rule, row.id, row.why);
  for (const row of roleRowsWithPrefix("r:")) {
    if (row.kind !== "rule" || typeof row.why !== "string") throw new ProfileError("privacy_unavailable", 503);
    remember(row.rule, row.id, row.why);
    if (row.hints?.length) hinted.add(row.id);
  }
  const fingerprint = sha256(JSON.stringify([[...labels].sort(), [...why].sort(), [...rules].map(([s, ids]) => [s, [...ids].sort()]).sort(), [...hinted].sort()]));
  const terms = new Map<string, { normalized: string; compact: string; literalCompact: string }>();
  for (const term of [...labels, ...why, ...rules.keys()]) {
    const decoded = canonicalSensitiveText(term, true);
    const normalized = (decoded.error ? term : decoded.text).normalize("NFKC");
    terms.set(term, { normalized, compact: compactSensitiveText(normalized), literalCompact: compactSensitiveText(term) });
  }
  return { labels, why, rules, hinted, terms, fingerprint };
}
export type Privacy = ReturnType<typeof publicationPrivacy>;

type RuleSource = { id: string; rule: string };
export type WrittenOriginal = RuleSource & { prefix: string };

export function privateReason(text: string, source: RuleSource | WrittenOriginal | undefined, privacy: Privacy) {
  const canonical = canonicalSensitiveText(text, true);
  if (canonical.error) return "invalid_text";
  const normalized = canonical.text.normalize("NFKC");
  const compact = compactSensitiveText(normalized);
  const literalCompact = compactSensitiveText(text);
  const contains = (term: string) => {
    if (text.includes(term)) return true;
    const needle = privacy.terms.get(term)!;
    if (needle.literalCompact && (literalCompact.includes(needle.literalCompact) || compact.includes(needle.literalCompact))) return true;
    return needle.compact ? compact.includes(needle.compact) : !!needle.normalized && normalized.includes(needle.normalized);
  };
  const [hint] = rulePrivacyHints(normalized);
  if (hint) return hint;
  if (/\b\S+@\S+\b/u.test(normalized)) return "email_address";
  if (/(?:\/(?:home|Users)\/|[A-Z]:\\Users\\)/iu.test(normalized)) return "home_path";
  if (projectKeysIn(normalized.toLowerCase().replaceAll("_", " ")).length) return "project_key";
  for (const name of privacy.labels) if (contains(name)) return "project_identity";
  for (const reason of privacy.why) if (contains(reason)) return "private_reason";
  for (const [rule, ids] of privacy.rules) {
    if (!contains(rule)) continue;
    if (source?.rule === rule && ids.size === 1 && ids.has(source.id)) {
      if (!("prefix" in source) && text === rule) continue;
      if ("prefix" in source && text === source.prefix + rule + "\n") {
        // The first match must start at the body, including in the compact view.
        const needle = privacy.terms.get(rule)!;
        const prefixLength = compactSensitiveText(source.prefix).length;
        const atBody = needle.compact ? compact.indexOf(needle.compact) === prefixLength
          : normalized.indexOf(needle.normalized) === source.prefix.length;
        const literalInHeader = needle.literalCompact && [compact, literalCompact].some(view => {
          const index = view.indexOf(needle.literalCompact);
          return index >= 0 && index < prefixLength;
        });
        if (atBody && !literalInHeader) continue;
      }
    }
    return "stored_rule";
  }
  return null;
}

/** Inputs are server-generated relative paths. Check the serialized bytes, retaining only
 * the gate's finding classes and digests. Infrastructure refusals abort the whole run. */
export function fingerprintFile() {
  const file = process.env.LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE ?? path.resolve("scripts/privacy-known-value-fingerprints.json");
  if (!file) throw new ProfileError("privacy_gate_unavailable", 503);
  return path.resolve(file);
}

export async function writtenGate(files: Files, privacy: Privacy, originals: Map<string, WrittenOriginal>) {
  const rejected = new Map<string, string>();
  if (!files.size) return rejected;
  const scratch = await mkdtemp(path.join(await realpath(os.tmpdir()), "profile-gate-"));
  try {
    // Supplemental rule texts also count as known values to the CLI. Require
    // the machine catalog independently so they cannot mask an empty catalog.
    const fingerprints = fingerprintFile();
    const catalog = JSON.parse(await readFile(fingerprints, "utf8"));
    if (!Array.isArray(catalog?.fingerprints) || !catalog.fingerprints.length) throw new ProfileError("privacy_gate_unavailable", 503);
    const tree = path.join(scratch, "tree");
    const values = path.join(scratch, "values.jsonl");
    // Profile checks below enforce every stored text, including each scoped original.
    // Also supply the general CLI with all values that have no permitted occurrence.
    const bodies = new Set([...originals.values()].map(source => source.rule));
    const privateTexts = [...privacy.why, ...[...privacy.rules.keys()].filter(rule => !bodies.has(rule))];
    const writeValues = (file: string, terms: string[]) =>
      writeFile(file, terms.map(value => JSON.stringify({ value })).join("\n"), { mode: 0o600 });
    await writeValues(values, [...privacy.labels, ...privateTexts]);
    const paths: string[] = [];
    const batches: { batch: string[]; valuesFile: string }[] = [];
    for (const [file, bytes] of files) {
      const absolute = path.join(tree, file);
      await mkdir(path.dirname(absolute), { recursive: true, mode: 0o700 });
      await writeFile(absolute, bytes, { mode: 0o600 });
      const written = await readFile(absolute, "utf8");
      const check = (scope: Privacy) => privateReason(written, originals.get(file), scope) ?? privateReason(file, undefined, scope);
      let reason: string | null = check(privacy);
      if (reason === "project_identity" && file === "profile.json" && isCanonicalPublicManifest(written)) {
        // The fixed path and schema can spell a repository name. Scope this exception
        // to these exact bytes. Machine fingerprints and private texts still apply.
        reason = check({ ...privacy, labels: new Set() });
        const valuesFile = path.join(scratch, "manifest-values.jsonl");
        await writeValues(valuesFile, privateTexts);
        batches.push({ batch: [file], valuesFile });
      } else {
        paths.push(file);
      }
      if (!reason && file.startsWith("machine/") && machineRuleNamesProject(written)) reason = "LESSON_WRONG_LEVEL";
      if (reason) rejected.set(file, reason);
    }
    for (let offset = 0; offset < paths.length; offset += 128) {
      batches.push({ batch: paths.slice(offset, offset + 128), valuesFile: values });
    }
    for (const { batch, valuesFile } of batches) {
      try {
        const gate = path.resolve("scripts/privacy-publication-gate.ts");
        const bun = process.versions.bun ? process.execPath : process.env.LLV_BUN_EXECUTABLE || "bun";
        const { stdout } = await promisify(execFile)(bun,
          [gate, "--require-known-values", "--repository", tree, "--paths", ...batch], {
            cwd: scratch, timeout: 45_000, maxBuffer: 1024 * 1024, encoding: "utf8",
            env: { NODE_ENV: process.env.NODE_ENV, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: scratch, HOME: scratch,
              LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: fingerprints,
              LLV_PRIVACY_KNOWN_VALUES_FORMAT: "jsonl", LLV_PRIVACY_KNOWN_VALUES_FILE: valuesFile },
          });
        if (stdout.trim() !== "PRIVACY GATE: PASS") throw new Error();
      } catch (error) {
        const result = error as { code?: number; stdout?: string };
        const report = result.stdout ?? "";
        if (result.code !== 1 || !report.startsWith("PRIVACY GATE: FAIL\n") ||
          /^(?:configuration_error|inspection_error|unsafe_path|tool_unavailable):/mu.test(report))
          throw new ProfileError("privacy_gate_unavailable", 503);
        const byDigest = new Map(batch.map(file => [sha256(file), file]));
        let matched = false;
        for (const match of report.matchAll(/^file-sha256:([0-9a-f]{64})(?::\d+)? ([a-z_]+)$/gmu)) {
          const file = byDigest.get(match[1]);
          if (!file) throw new ProfileError("privacy_gate_unavailable", 503);
          if (!rejected.has(file)) rejected.set(file, match[2]);
          matched = true;
        }
        if (!matched) throw new ProfileError("privacy_gate_unavailable", 503);
      }
    }
    return rejected;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
