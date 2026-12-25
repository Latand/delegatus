import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { readdir } from "node:fs/promises";
import { resolveShortId, uniqueShortId, type ShortIdResolution } from "@/lib/shortIds";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { reportHintLocation, restoreReportHints, type StoredReportHint, type IssueReportFinding } from "./scrub";

import { withFileTransactionAttempt } from "@/lib/state/fileTransaction";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { statePath } from "@/lib/configDir";

/*
 * The previews of Delegatus bug reports (#2518), filed by the digest of their
 * text.
 *
 * The digest is the whole contract between what the operator read and what is
 * published: a preview is stored under it, the seat reads the stored text back
 * to show it, and publication takes the digest and sends the stored text. No
 * caller hands publication a title or a body, so the published text cannot
 * differ from the previewed one. An edit is a new preview with a new digest.
 *
 * Several MCP server processes write here at once (the reporter's, and every
 * seat's), so each digest’s privacy observations merge under a shared lock. Showing a
 * preview and claiming publication each have their own exclusive file:
 *
 *  - `<digest>.json`: the text, written when it is previewed and never again;
 *  - `<digest>.shown.<seat>.json`: when one seat first read it back;
 *  - `<digest>.publication.json`: the claim on publishing it. It is created
 *    exclusively, so of any number of publications racing for one digest
 *    exactly one holds the claim and reaches the forge. The holder replaces it
 *    with the issue's address, or removes it when the forge provably refused
 *    before anything was written. A claim nobody settled stays, and says the
 *    outcome is unknown.
 */

export const ISSUE_REPORT_DIGEST = /^[0-9a-f]{64}$/;

export interface IssueReportPublication {
  /** The seat that published. */
  by: string;
  /** The option the operator chose to approve it. A publication recorded
      before approvals were decision forms holds their approving message. */
  approval: string;
  /** The decision form that approved it; absent on those older records. */
  reviewId?: string;
  approvedBy?: { kind: "operator" } | { kind: "member"; memberId: string } | { kind: "legatus"; conversationId: string };
  approvalPolicy?: "operator-form" | "legatus-issue-report";
  policyRevision?: string;
  textHash?: string;
  repository?: string;
  approvedAt: string;
  startedAt: string;
  publishedAt?: string;
  issueUrl?: string;
}

export interface IssueReportPrivacyJudgment {
  disposition?: "clear" | "operator-review";
  assessment: string;
  removed: string;
  harmlessHints: string;
  uncertainties: string;
}

export interface IssueReportReview {
  privacyJudgment: IssueReportPrivacyJudgment;
  hints: IssueReportFinding[];
  hintWarnings: string[];
}

export interface IssueReportPreview extends Partial<IssueReportReview> {
  schemaVersion: 1;
  consentTracked?: true;
  digest: string;
  title: string;
  body: string;
  createdAt: string;
  /** The conversation that wrote it. */
  createdBy: string | null;
  /** Server-resolved project of the original preview. */
  project?: string;
  /** When each seat first read the stored text back, which is what it shows the operator. */
  shown: { seat: string; at: string }[];
  /** `publishing` is a claim nobody settled: the forge may hold the issue. */
  state: "preview" | "publishing" | "published";
  publication?: IssueReportPublication;
}

/** The digest of a report's exact text. A change to either part changes it. */
export function issueReportDigest(report: { title: string; body: string }): string {
  return crypto.createHash("sha256").update(JSON.stringify([report.title, report.body])).digest("hex");
}

export const issueReportsDir = () => statePath("issue-reports");

const textFile = (digest: string, directory: string) => path.join(directory, `${digest}.json`);
type ReportSourceCheck = (source: Pick<IssueReportPreview, "createdBy" | "project">) => boolean;
const publicationFile = (digest: string, directory: string) => path.join(directory, `${digest}.publication.json`);
const shownFile = (digest: string, seat: string, directory: string) =>
  path.join(directory, `${digest}.shown.${crypto.createHash("sha256").update(seat).digest("hex").slice(0, 16)}.json`);

function readJson(file: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Creates a file with its whole content, or answers false when it exists.
    The content is linked in complete, so no reader meets half a record. */
function createOnce(file: string, value: unknown): boolean {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    fs.linkSync(temp, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function publicationOf(digest: string, directory: string): IssueReportPublication | null {
  const file = publicationFile(digest, directory);
  const parsed = readJson(file);
  if (!parsed) {
    /* A claim that cannot be read is still a claim. */
    return fs.existsSync(file) ? { by: "", approval: "", approvedAt: "", startedAt: "" } : null;
  }
  const word = (key: string) => (typeof parsed[key] === "string" ? parsed[key] as string : "");
  const actor = parsed.approvedBy as IssueReportPublication["approvedBy"];
  const approvedBy = actor?.kind === "operator" || (actor?.kind === "member" && typeof actor.memberId === "string")
    || (actor?.kind === "legatus" && typeof actor.conversationId === "string") ? actor : undefined;
  return {
    ...(approvedBy ? { approvedBy } : {}),
    ...(parsed.approvalPolicy === "operator-form" || parsed.approvalPolicy === "legatus-issue-report" ? { approvalPolicy: parsed.approvalPolicy } : {}),
    ...(word("textHash") ? { textHash: word("textHash") } : {}),
    ...(word("policyRevision") ? { policyRevision: word("policyRevision") } : {}),
    ...(word("repository") ? { repository: word("repository") } : {}),
    by: word("by"), approval: word("approval"), approvedAt: word("approvedAt"), startedAt: word("startedAt"),
    ...(word("reviewId") ? { reviewId: word("reviewId") } : {}),
    ...(word("publishedAt") ? { publishedAt: word("publishedAt") } : {}),
    ...(word("issueUrl") ? { issueUrl: word("issueUrl") } : {}),
  };
}

type OperatorReview = { reporterDisposition?: "operator-review" };
type ReportHints = Pick<IssueReportReview, "hints" | "hintWarnings"> & OperatorReview;
const reviewFile = (digest: string, directory: string) => path.join(directory, `${digest}.privacy-review.json`);

type StoredHints = OperatorReview & { hints: StoredReportHint[]; hintWarnings: string[]; legacySpans?: boolean };

function storedHints(digest: string, directory: string): StoredHints {
  const file = reviewFile(digest, directory);
  if (!fs.existsSync(file)) return { hints: [], hintWarnings: [] };
  const review = readJson(file);
  if (!Array.isArray(review?.hints) || !Array.isArray(review.hintWarnings) || !(review.hints.length || review.hintWarnings.length)) {
    return { hints: [], hintWarnings: ["Stored privacy review is unavailable."] };
  }
  return { hints: review.hints.map(reportHintLocation), hintWarnings: review.hintWarnings,
    legacySpans: review.hints.some(hint => hint && "span" in hint),
    ...(review.reporterDisposition === "operator-review" ? { reporterDisposition: "operator-review" } : {}) };
}

function mergeHints<T>(first: { hints: T[]; hintWarnings: string[] }, next: { hints: T[]; hintWarnings: string[] }) {
  const hints = new Map([...first.hints, ...next.hints].map(hint => [JSON.stringify(hint), hint]));
  return { hints: [...hints.values()], hintWarnings: [...new Set([...first.hintWarnings, ...next.hintWarnings])] };
}

export function withIssueReportReview<T>(digest: string, directory: string | undefined, action: () => T): T {
  return withFileTransactionAttempt(reviewFile(digest, directory ?? issueReportsDir()), "report privacy review is busy", action);
}

function writeObservedHints(digest: string, review: ReportHints, directory: string): void {
  const prior = storedHints(digest, directory);
  const merged = mergeHints(prior, { hints: review.hints.map(reportHintLocation), hintWarnings: review.hintWarnings });
  const reporterDisposition = prior.reporterDisposition ?? review.reporterDisposition;
  if (prior.legacySpans || prior.hints.length !== merged.hints.length || prior.hintWarnings.length !== merged.hintWarnings.length || prior.reporterDisposition !== reporterDisposition) {
    writeJsonDurably(reviewFile(digest, directory), { ...merged, reporterDisposition });
  }
}

/** Positive observations belong to the bytes even before their first preview. */
export function retainIssueReportHints(digest: string, review: ReportHints, directory = issueReportsDir(), allowsSource?: ReportSourceCheck): void {
  if (!ISSUE_REPORT_DIGEST.test(digest)) return;
  if (!review.hints.length && !review.hintWarnings.length && !fs.existsSync(reviewFile(digest, directory))) return;
  withIssueReportReview(digest, directory, () => {
    // Another project's stored preview keeps the review its own project made.
    if (!sourceAllowed(digest, directory, allowsSource)) return;
    writeObservedHints(digest, review, directory);
  });
}

/** Read under the digest's lock, so a preview another project is storing now
    is either seen here or stored after this caller finished. */
function sourceAllowed(digest: string, directory: string, allowsSource?: ReportSourceCheck): boolean {
  if (!allowsSource) return true;
  const existing = readIssueReportRecord(digest, directory);
  return !existing || allowsSource(existing);
}

/** The same exact text is already stored for a project the caller is not proved to be in. */
export class IssueReportOwnedElsewhereError extends Error {
  constructor() { super("this exact text is already stored as a preview that does not belong to the caller's project"); }
}

function readIssueReportRecord(digest: string, directory: string, allowsSource?: ReportSourceCheck) {
  if (!ISSUE_REPORT_DIGEST.test(digest)) return null;
  const parsed = readJson(textFile(digest, directory));
  if (!parsed || parsed.schemaVersion !== 1 || parsed.digest !== digest) return null;
  const createdBy = typeof parsed.createdBy === "string" ? parsed.createdBy : null;
  const project = typeof parsed.project === "string" && parsed.project ? parsed.project : undefined;
  if (allowsSource && !allowsSource({ createdBy, project })) return null;
  const { title, body } = parsed;
  if (typeof title !== "string" || typeof body !== "string" || issueReportDigest({ title, body }) !== digest) return null;
  return { parsed, title, body, createdBy, project };
}

/** Authenticate the source and verify the exact text before exposing its title. */
export function readIssueReportFormSource(digest: string, allowsSource: ReportSourceCheck,
  directory = issueReportsDir()): { digest: string; title: string } | null {
  const record = readIssueReportRecord(digest, directory, allowsSource);
  return record && { digest, title: record.title };
}

/** The stored preview, or null when there is none or its text no longer
    matches the digest it is filed under. */
export function readIssueReportText(digest: string, directory = issueReportsDir()): Omit<IssueReportPreview, "shown" | "state" | "publication"> | null {
  const record = readIssueReportRecord(digest, directory);
  if (!record) return null;
  const { parsed, title, body, createdBy, project } = record;
  const review = storedHints(digest, directory);
  const merged = mergeHints({
    hints: Array.isArray(parsed.hints) ? parsed.hints.map(reportHintLocation) : [],
    hintWarnings: Array.isArray(parsed.hintWarnings) ? parsed.hintWarnings : [],
  }, review);
  const report = { title, body };
  return {
    schemaVersion: 1, ...(parsed.consentTracked === true ? { consentTracked: true as const } : {}), digest, title, body,
    createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
    createdBy, ...(project ? { project } : {}),
    ...(parsed.privacyJudgment ? { privacyJudgment: { ...parsed.privacyJudgment as IssueReportPrivacyJudgment,
      ...(review.reporterDisposition ? { disposition: review.reporterDisposition } : {}) } } : {}),
    ...(Array.isArray(parsed.hints) || merged.hints.length ? { hints: restoreReportHints(report, merged.hints) } : {}),
    ...(Array.isArray(parsed.hintWarnings) || merged.hintWarnings.length ? { hintWarnings: merged.hintWarnings } : {}),
  };
}

export function readIssueReportPreview(digest: string, directory = issueReportsDir()): IssueReportPreview | null {
  const preview = readIssueReportText(digest, directory);
  if (!preview) return null;
  let names: string[] = [];
  try { names = fs.readdirSync(directory); } catch { /* No one read it back. */ }
  const shown = names
    .filter((name) => name.startsWith(`${digest}.shown.`) && name.endsWith(".json"))
    .map((name) => readJson(path.join(directory, name)))
    .filter((row): row is { seat: string; at: string } => typeof row?.seat === "string" && typeof row.at === "string")
    .map((row) => ({ seat: row.seat, at: row.at }));
  const publication = publicationOf(digest, directory);
  return {
    ...preview,
    shown,
    state: !publication ? "preview" : publication.issueUrl ? "published" : "publishing",
    ...(publication ? { publication } : {}),
  };
}

/** Records a report with its advisory review. The same text previewed again is the same preview.
    Records are retained: an inline cleanup cannot distinguish another process's
    unfinished immutable write or protect a publication being claimed. */
export function recordIssueReportPreview(
  report: { title: string; body: string } & Partial<IssueReportReview>,
  createdBy: string | null,
  options: { directory?: string; now?: Date; project?: string; allowsSource?: ReportSourceCheck } = {},
): IssueReportPreview {
  const directory = options.directory ?? issueReportsDir();
  const now = options.now ?? new Date();
  const digest = issueReportDigest(report);
  return withIssueReportReview(digest, directory, () => {
    // Refuse before the shared review file is read or merged.
    const allowsSource = options.allowsSource ?? (source => source.project === options.project);
    if (!sourceAllowed(digest, directory, allowsSource)) throw new IssueReportOwnedElsewhereError();
    const hintWarnings = [...(report.hintWarnings ?? [])];
    if (report.privacyJudgment && report.privacyJudgment.disposition !== "clear") {
      hintWarnings.push("The reporter has not cleared this report for delegated publication.");
    }
    if (report.hints?.length || hintWarnings.length) {
      writeObservedHints(digest, { hints: report.hints ?? [], hintWarnings,
        reporterDisposition: report.privacyJudgment?.disposition === "operator-review" ? "operator-review" : undefined }, directory);
    }
    const existing = readIssueReportPreview(digest, directory);
    if (existing) return existing;
    const file = textFile(digest, directory);
    const consentTracked = !fs.existsSync(file);
    if (!consentTracked) fs.rmSync(file); // Replace an invalid preview while holding its lock.
    createOnce(file, {
      schemaVersion: 1, consentTracked, digest, title: report.title, body: report.body, privacyJudgment: report.privacyJudgment,
      hints: report.hints, hintWarnings: report.hintWarnings, createdAt: now.toISOString(), createdBy,
      project: options.project,
    });
    return readIssueReportPreview(digest, directory)!;
  });
}

export function issueReportWasShown(digest: string, seat: string, directory = issueReportsDir()): boolean {
  return ISSUE_REPORT_DIGEST.test(digest) && readJson(shownFile(digest, seat, directory))?.seat === seat;
}

function formPreviewReceiptFile(digest: string, scope: string, directory: string): string {
  const key = crypto.createHash("sha256").update(scope).digest("hex");
  return path.join(directory, "form-reads", `${digest}.${key}.json`);
}

/** A scoped MCP read is proof for this form and Legatus designation. */
export function recordIssueReportFormRead(digest: string, scope: string, directory = issueReportsDir()): void {
  createOnce(formPreviewReceiptFile(digest, scope, directory), { scope });
}

export function issueReportFormWasRead(digest: string, scope: string, directory = issueReportsDir()): boolean {
  return readJson(formPreviewReceiptFile(digest, scope, directory))?.scope === scope;
}

/** Notes that a seat read the stored text back. The first reading is the one
    kept: an approval counts from the moment the seat could first show it. */
export function markIssueReportShown(digest: string, seat: string, options: { directory?: string; now?: Date } = {}): IssueReportPreview | null {
  const directory = options.directory ?? issueReportsDir();
  if (!readIssueReportPreview(digest, directory)) return null;
  createOnce(shownFile(digest, seat, directory), { seat, at: (options.now ?? new Date()).toISOString() });
  return readIssueReportPreview(digest, directory);
}

/** Takes the one claim on publishing this preview. False when it is taken. */
export function claimIssueReportPublication(digest: string, claim: IssueReportPublication, directory = issueReportsDir()): boolean {
  return createOnce(publicationFile(digest, directory), claim);
}

/** The claim holder's record that the issue exists. */
export function settleIssueReportPublication(digest: string, publication: IssueReportPublication, directory = issueReportsDir()): void {
  const file = publicationFile(digest, directory);
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(publication, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temp, file);
}

/** The claim holder's record that the forge refused before any issue could
    exist, so the preview may be published again. */
export function releaseIssueReportPublication(digest: string, directory = issueReportsDir()): void {
  fs.rmSync(publicationFile(digest, directory), { force: true });
}

export async function resolveIssueReportDigest(given: string, directory = issueReportsDir()): Promise<ShortIdResolution & { reference?: string }> {
  return withViewerOperation("issue-report.resolve", async () => {
    if (!/^[a-f0-9]{7,64}$/i.test(given)) return { kind: "none" };
    let files: string[];
    try { files = await readdir(directory); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "none" };
      throw error;
    }
    const candidates = files.filter(file => /^[a-f0-9]{64}\.json$/.test(file)).map(file => file.slice(0, -5));
    const result = resolveShortId(candidates, given);
    return result.kind === "match" ? { ...result, reference: uniqueShortId(result.value, candidates) } : result;
  });
}

/** Synchronous read-side resolution for receipt replay, which must settle before
 * a stored response can bypass the report-form recovery path. */
export function resolveIssueReportDigestForReplay(given: string, directory = issueReportsDir()): string | null {
  if (!/^[a-f0-9]{7,64}$/i.test(given)) return null;
  let files: string[];
  try { files = fs.readdirSync(directory); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const candidates = files.filter(file => /^[a-f0-9]{64}\.json$/.test(file)).map(file => file.slice(0, -5));
  const result = resolveShortId(candidates, given);
  return result.kind === "match" ? result.value : null;
}
