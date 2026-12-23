/* Proof that a screenshot shows a fixture (docs/design/pull-request-frames.md).
   A capture driver records every frame it takes of a page its own fixture
   server served; the controller checks that record against the repository
   before the frame may enter a public pull request. The writer and the reader
   live in one file so neither can drift from the other. */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

/** Committed list of the repository's capture drivers. The controller reads it
    from the lane's base, so a lane cannot appoint its own driver. */
export const CAPTURE_DRIVERS_FILE = "scripts/capture-drivers.json";
const RECEIPTS = "frame-receipts";
const MAX_RECEIPT_FILES = 200;
const MAX_RECEIPT_BYTES = 4 * 1024 * 1024;
/** The dedicated runner's clock may differ from this machine's. */
const CLOCK_SLACK_MS = 2 * 60_000;

const sha1 = z.string().regex(/^[a-f0-9]{40}$/);
const file = z.string().max(512).regex(/^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[^\0\r\n\\]+$/);
const receiptSchema = z.object({
  run: z.string().uuid(), at: z.iso.datetime(), driver: file, fixture: file,
  /** Git blob ids of the driver, its helpers and the fixture, as they ran. */
  sources: z.record(file, sha1), sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type FrameReceipt = z.infer<typeof receiptSchema>;
const driversSchema = z.object({ version: z.literal(1), drivers: z.array(file).max(50), helpers: z.array(file).max(50) });

const blobId = (bytes: Uint8Array) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

/**
 * The capture side. Null when this process is not one of the listed drivers.
 * `fixture()` pins the fixture's source as it is bundled; the function it
 * returns records one frame. One file per run: runs never share or overwrite a
 * file, including when a remote runner returns its copy.
 */
export function frameRecorder(root: string, evidence: string, main: string, now: () => Date = () => new Date()) {
  const relative = (name: string) => path.relative(root, path.resolve(root, name)).split(path.sep).join("/");
  const source = (name: string) => blobId(fs.readFileSync(path.join(root, name)));
  const list = path.join(root, CAPTURE_DRIVERS_FILE);
  if (!fs.existsSync(list)) return null;
  const listed = driversSchema.safeParse(JSON.parse(fs.readFileSync(list, "utf8")));
  const driver = relative(main);
  if (!listed.success || !listed.data.drivers.includes(driver)) return null;
  const sources = Object.fromEntries([driver, ...listed.data.helpers].map(name => [name, source(name)]));
  const run = randomUUID();
  const directory = path.join(evidence, RECEIPTS);
  return {
    fixture(name: string) {
      const fixture = relative(name);
      const pinned = { ...sources, [fixture]: source(fixture) };
      return (bytes: Uint8Array) => {
        const receipt: FrameReceipt = { run, at: now().toISOString(), driver, fixture, sources: pinned,
          sha256: createHash("sha256").update(bytes).digest("hex") };
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        fs.appendFileSync(path.join(directory, `${run}.jsonl`), JSON.stringify(receipt) + "\n", { mode: 0o600 });
      };
    },
  };
}

async function readReceipts(evidence: string, from: number): Promise<FrameReceipt[]> {
  const directory = path.join(evidence, RECEIPTS);
  const names = await fs.promises.readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files: { name: string; at: number }[] = [];
  for (const name of names.filter(entry => entry.endsWith(".jsonl"))) {
    const stat = await fs.promises.lstat(path.join(directory, name));
    // The file's own clock is a second witness to the time it claims.
    if (stat.isFile() && stat.size <= MAX_RECEIPT_BYTES && stat.mtimeMs >= from) files.push({ name, at: stat.mtimeMs });
  }
  const receipts: FrameReceipt[] = [];
  for (const { name } of files.sort((a, b) => b.at - a.at).slice(0, MAX_RECEIPT_FILES)) {
    for (const line of (await fs.promises.readFile(path.join(directory, name), "utf8")).split("\n")) {
      // An interrupted driver can leave a partial last line.
      try { const parsed = receiptSchema.safeParse(JSON.parse(line)); if (parsed.success) receipts.push(parsed.data); } catch { /* not a receipt */ }
    }
  }
  return receipts;
}

/**
 * The controller side: the digests of the frames this lane may show in a
 * public repository. A receipt counts when it was written between the lane's
 * start and the passing check, names a driver listed at the lane's base, and
 * the driver, its helpers and the fixture ran exactly as the checked commit
 * holds them. `git` runs in the lane's repository and throws on a failure.
 */
export async function provenFrames(input: {
  evidence: string; base: string; head: string; startedAt: string; checkedAt: string;
  git: (args: string[]) => Promise<string>;
}): Promise<Set<string>> {
  const { git } = input;
  const blobs = async (commit: string, names: string[]) => new Map((await git(["ls-tree", "-z", commit, "--", ...names]))
    .split("\0").flatMap(row => {
      const match = /^100(?:644|755) blob ([a-f0-9]{40})\t([^]+)$/.exec(row);
      return match ? [[match[2]!, match[1]!] as const] : [];
    }));
  const from = Date.parse(input.startedAt) - CLOCK_SLACK_MS;
  const to = Date.parse(input.checkedAt) + CLOCK_SLACK_MS;
  const receipts = (await readReceipts(input.evidence, from))
    .filter(receipt => Date.parse(receipt.at) >= from && Date.parse(receipt.at) <= to);
  if (!receipts.length) return new Set();
  const list = (await blobs(input.base, [CAPTURE_DRIVERS_FILE])).get(CAPTURE_DRIVERS_FILE);
  if (!list) return new Set();
  const listed = driversSchema.safeParse(JSON.parse(await git(["cat-file", "blob", list])));
  if (!listed.success) return new Set();
  const { drivers, helpers } = listed.data;
  const fixtures = [...new Set(receipts.map(receipt => receipt.fixture))].slice(0, 100);
  const committed = await blobs(input.head, [...drivers, ...helpers, ...fixtures]);
  return new Set(receipts.filter(receipt => drivers.includes(receipt.driver) && /\.fixture\.tsx?$/.test(receipt.fixture)
    && [receipt.driver, receipt.fixture, ...helpers].every(name => {
      const blob = committed.get(name);
      return blob !== undefined && receipt.sources[name] === blob;
    })).map(receipt => receipt.sha256));
}
