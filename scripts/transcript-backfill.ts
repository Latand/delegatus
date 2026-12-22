import "@/lib/state/owner/tool";

/**
 * Indexes every Claude and Codex transcript original into the message search
 * index (`transcript-search.sqlite`) and the tool-call analytics store
 * (`transcript-analytics.sqlite`), then prints per-engine coverage as JSON.
 *
 *   bun scripts/transcript-backfill.ts               backfill both engines
 *   bun scripts/transcript-backfill.ts --engine codex
 *   bun scripts/transcript-backfill.ts --coverage    report only, writes nothing
 *
 * Resumable and idempotent: each file commits on its own in both stores, and
 * a file already read through at its current size is skipped. Exit status 0
 * means every original is covered in both stores at its current size; 2 means
 * some are not yet (a conversation still being written is always a few bytes
 * ahead; the report says which counts fall short); 1 is an error.
 */
import {
  backfillTranscripts,
  defaultTranscriptRoots,
  listTranscriptOriginals,
  transcriptBackfillCoverage,
  type BackfillReport,
} from "@/lib/search/transcriptBackfill";

interface Arguments {
  coverageOnly: boolean;
  engines?: Set<"claude" | "codex">;
}

function parseArguments(args: readonly string[]): Arguments {
  const parsed: Arguments = { coverageOnly: false };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--coverage") parsed.coverageOnly = true;
    else if (argument === "--engine") {
      const engine = args[++index];
      if (engine !== "claude" && engine !== "codex") throw new Error("--engine takes claude or codex");
      (parsed.engines ??= new Set()).add(engine);
    } else throw new Error(`unknown argument ${argument}; usage: transcript-backfill.ts [--coverage] [--engine claude|codex]`);
  }
  return parsed;
}

export async function transcriptBackfill(args: readonly string[]): Promise<BackfillReport & { complete: boolean }> {
  const options = parseArguments(args);
  const roots = await defaultTranscriptRoots();
  let report: BackfillReport;
  if (options.coverageOnly) {
    const originals = await listTranscriptOriginals(roots);
    report = {
      coverage: transcriptBackfillCoverage(originals).filter((row) => !options.engines || options.engines.has(row.engine)),
      failures: [],
    };
  } else {
    let reported = 0;
    report = await backfillTranscripts({
      roots,
      engines: options.engines,
      onProgress: ({ done, total }) => {
        if (done === total || done - reported >= 500) {
          reported = done;
          console.error(`transcript backfill: ${done}/${total} originals`);
        }
      },
    });
  }
  const complete = report.coverage.every((row) => row.messagesIndexed === row.originalsSeen && row.analyticsIndexed === row.originalsSeen);
  return { ...report, complete };
}

if (import.meta.main) {
  try {
    const result = await transcriptBackfill(process.argv.slice(2));
    // The first failures name the cause; the count says how many there were.
    console.log(JSON.stringify({ ...result, failures: result.failures.slice(0, 50), failureCount: result.failures.length }, null, 2));
    process.exitCode = result.complete ? 0 : 2;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
