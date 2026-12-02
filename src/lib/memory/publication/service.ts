import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { projectStoreSignature } from "@/lib/projects/persistence";
import { WORKTREE_RECOVERY_COLLECTION } from "@/lib/projects/worktreeRecoveryStore";
import { projectCatalogSignature } from "@/lib/scanner/projectCatalogStore";
import { lastScannedProjectCatalog } from "@/lib/scanner/scanCache";
import { fileToken } from "@/lib/state/cachedJsonFile";
import { databaseFileIdentity } from "@/lib/state/currentDatabase";
import { readStateCollectionRevision } from "@/lib/state/sqliteStateStore";
import { selfFile } from "@/lib/links/self";
import { memoryRevision } from "../localProfile/projection";
import { statePath } from "@/lib/configDir";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { withFileTransactionAsync } from "@/lib/state/fileTransaction";
import type { JsonCaller } from "../profileModel";
import { ProfileError } from "../localProfile/format";
import { publicationSource } from "../localProfile/service";
import { cleanRules, defaultLevels, gateReview, levels, publicFiles, reviewRow } from "./cleaner";
import { checkTarget, destination, emitPublicTree, type OutputPorts, type Target } from "./output";
import { fingerprintFile, publicationPrivacy, sha256 } from "./privacy";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const token = z.string().regex(/^[a-f0-9]{32}$/u);
const targetSchema = z.discriminatedUnion("kind", [z.object({ kind: z.literal("file") }).strict(),
  z.object({ kind: z.literal("repository"), url: z.string().min(1).max(2048) }).strict()]);
const license = z.enum(["CC0-1.0", "CC-BY-4.0", "MIT", "Apache-2.0"]);
export const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("clean"), levels: z.array(levels).max(4).default(defaultLevels), target: targetSchema, license }).strict(),
  z.object({ action: z.literal("drop"), review: token, hash: digest, ids: z.array(z.string().regex(/^r_[a-f0-9]{16}$/u)).min(1).max(2048) }).strict(),
  z.object({ action: z.literal("publish"), review: token, hash: digest }).strict(),
  z.object({ action: z.literal("stop") }).strict(),
]);
const draftSchema = z.object({ review: token, at: z.string().datetime(), source: digest, target: targetSchema,
  manifest: z.string(), rows: z.array(reviewRow) });
type Draft = z.infer<typeof draftSchema>;
const publicRow = z.object({ id: z.string(), text: z.string(), scope: z.string() });
type PublicRow = z.infer<typeof publicRow>;
const receipt = z.object({ manifest: z.string(), target: z.string(), at: z.string(), commit: z.string().regex(/^[a-f0-9]{40}$/u), rows: z.array(publicRow) });
const savedSchema = z.object({ draft: draftSchema.nullable(), published: z.array(receipt), stopped: z.boolean() });
type Saved = z.infer<typeof savedSchema>;
const targetKey = (target: Target) => target.kind === "file" ? "file" : destination(target.url).canonical;
const changed = () => new ProfileError("clean_again", 409);
function treeHash(draft: Draft) {
  const entries = [...publicFiles(draft.rows, draft.manifest)].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return sha256(JSON.stringify(entries));
}
function publicRows(draft: Draft): PublicRow[] {
  return draft.rows.flatMap(row => row.publicText && row.after ? [{ id: row.id, text: row.publicText, scope: row.after }] : []);
}

function preview(draft: Draft, state: Saved) {
  const baseline = state.published.find(item => item.target === targetKey(draft.target));
  const previous = new Map(baseline?.rows.map(row => [row.id, row]));
  const changes: { before: PublicRow | null; after: PublicRow | null }[] = [];
  for (const row of publicRows(draft)) {
    const before = previous.get(row.id);
    if (before?.scope !== row.scope || before.text !== row.text) changes.push({ before: before ?? null, after: row });
    previous.delete(row.id);
  }
  for (const before of previous.values()) changes.push({ before, after: null });
  return { review: draft.review, hash: treeHash(draft), target: draft.target, manifest: JSON.parse(draft.manifest),
    rows: draft.rows, changes, previousManifest: baseline ? JSON.parse(baseline.manifest) : null, previousPublication: baseline?.at ?? null };
}

// While a child is checking, a model is answering or Git is negotiating, recheck
// the input revisions without decoding the rule store or reading every blob again.
function inputVersion(binding: Awaited<ReturnType<typeof publicationSource>>) {
  const database = statePath("state.sqlite");
  return JSON.stringify([binding.profileId, binding.head, binding.generation, binding.privateRemotes,
    databaseFileIdentity(database), memoryRevision(), projectCatalogSignature(), fileToken(selfFile()),
    projectStoreSignature("project-curation.json"), projectStoreSignature("project-remotes.json"),
    projectStoreSignature("project-aliases.json"), readStateCollectionRevision(database, WORKTREE_RECOVERY_COLLECTION),
    fileToken(statePath("project-presentation.json"))]);
}
async function source(binding: Awaited<ReturnType<typeof publicationSource>>) {
  let version = inputVersion(binding);
  let catalog = lastScannedProjectCatalog();
  const fingerprints = fileToken(fingerprintFile());
  if (!fingerprints) throw new ProfileError("privacy_gate_unavailable", 503);
  const tree = await binding.repo.profileTree(binding.head);
  const privacy = publicationPrivacy(tree, binding.privateRemotes);
  const fingerprint = sha256(JSON.stringify([binding.profileId, binding.generation, binding.head, binding.privateRemotes, binding.excluded, fingerprints, privacy.fingerprint]));
  const authorize = async () => {
    const fresh = await publicationSource();
    if (fileToken(fingerprintFile()) !== fingerprints) throw changed();
    const currentVersion = inputVersion(fresh);
    const currentCatalog = lastScannedProjectCatalog();
    if (version !== currentVersion || catalog !== currentCatalog) {
      if (binding.generation !== fresh.generation || binding.head !== fresh.head || binding.profileId !== fresh.profileId ||
        JSON.stringify(binding.privateRemotes) !== JSON.stringify(fresh.privateRemotes) ||
        publicationPrivacy(tree, fresh.privateRemotes).fingerprint !== privacy.fingerprint) throw changed();
      version = currentVersion;
      catalog = currentCatalog;
    }
    return fresh.privateRemotes;
  };
  await authorize();
  return { binding, tree, privacy, fingerprint, authorize };
}
async function load(file: string): Promise<Saved> {
  try { return savedSchema.parse(JSON.parse(await readFile(file, "utf8"))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { draft: null, stopped: false, published: [] };
    throw new ProfileError("publication_state_unreadable", 503);
  }
}

export async function publicationAction(action: z.infer<typeof actionSchema>, ports: OutputPorts & { model?: JsonCaller; now?: () => Date; assertOwner?: () => void } = {}) {
  const current = await publicationSource();
  const file = statePath("profiles", current.profileId + ".publication.json");
  return withFileTransactionAsync(file, "Profile publication is busy", async () => {
    const state = await load(file);
    ports.assertOwner?.();
    const save = () => writeJsonDurably(file, state, { space: 0 });
    if (action.action === "stop") {
      state.draft = null;
      state.stopped = true;
      save();
      return Response.json({ stopped: true, publishedCopiesMayPersist: true });
    }
    const snapshot = await source(current);
    const authorize = async () => {
      const remotes = await snapshot.authorize();
      ports.assertOwner?.();
      return remotes;
    };
    if (action.action === "clean") {
      await checkTarget(action.target, snapshot.binding.privateRemotes, ports.request);
      const at = (ports.now?.() ?? new Date()).toISOString();
      const { format, version, language } = snapshot.tree.profile;
      const manifest = JSON.stringify({ format, version, visibility: "public", language, license: action.license, published: at.slice(0, 7) }, null, 2) + "\n";
      const rows = await cleanRules(snapshot.tree, snapshot.privacy, action.levels, snapshot.binding.excluded, ports.model, authorize);
      await gateReview(rows, manifest, snapshot.privacy);
      await authorize();
      const draft: Draft = { review: randomBytes(16).toString("hex"), source: snapshot.fingerprint, target: action.target, rows, at, manifest };
      state.draft = draft;
      save();
      return Response.json(preview(draft, state));
    }
    const draft = state.draft;
    if (!draft || draft.source !== snapshot.fingerprint || action.review !== draft.review || action.hash !== treeHash(draft)) throw changed();
    if (action.action === "drop") {
      const dropped = new Set(action.ids);
      for (const row of draft.rows) if (dropped.delete(row.id)) Object.assign(row, {
        publicText: null, after: null, disposition: "drop", reason: "owner_excluded",
      });
      if (dropped.size) throw new ProfileError("unknown_row", 400);
      await gateReview(draft.rows, draft.manifest, snapshot.privacy);
      await authorize();
      save();
      return Response.json(preview(draft, state));
    }
    await gateReview(draft.rows, draft.manifest, snapshot.privacy);
    const rows = publicRows(draft);
    if (action.hash !== treeHash(draft)) throw changed();
    if (!rows.length) throw new ProfileError("nothing_to_publish", 409);
    const key = targetKey(draft.target);
    const prior = state.published.find(item => item.target === key);
    const { commit, response } = await emitPublicTree(publicFiles(draft.rows, draft.manifest), draft.target,
      prior?.commit ?? null, draft.at, authorize, ports);
    state.draft = null;
    state.stopped = false;
    const at = (ports.now?.() ?? new Date()).toISOString();
    state.published = [...state.published.filter(item => item !== prior), { target: key, commit, rows, manifest: draft.manifest, at }];
    try { save(); } catch (error) { await response?.body?.cancel(); throw error; }
    return response ?? Response.json({ published: true, commit, target: draft.target });
  }, { waitMs: 1000, label: "memory.profile.publication" });
}

export async function publicationStatus() {
  const binding = await publicationSource();
  const state = await load(statePath("profiles", binding.profileId + ".publication.json"));
  return { stopped: state.stopped, defaultLevels, licenses: license.options, review: state.draft ? preview(state.draft, state) : null,
    publications: state.published.map(({ target, commit, at }) => ({ target, commit, at })) };
}
