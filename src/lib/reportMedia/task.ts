import { createHash, randomBytes } from "node:crypto";
import type { BoardTask } from "@/lib/tasks/types";
import { resolveLocal } from "@/lib/artifact/localFile";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { keptReportRow } from "./lookup";
import { pinPictures, REPORT_MEDIA_PER_RECORD } from "./intake";
import { recordTexts, writtenPicturePaths } from "./paths";
import { saveTaskFailures, taskFailure } from "./taskFailure";
import { mentionPattern, unavailablePicture, type PictureFailure } from "./mention";

const pathId = (name: string) => createHash("sha256").update(name).digest("hex");

/** Start before a mutation can queue. Only a successful mutation binds a
 * selector, with a durable negative answer even if the process dies between
 * task commit and copy. A replay has no permission to fill that gap. */
export async function taskPictures(input: unknown) {
  const started = performance.timeOrigin + performance.now();
  const fields = input as Partial<Record<"text" | "details" | "appendLine" | "replaceLine", unknown>> | null;
  const named = writtenPicturePaths(recordTexts([fields?.text, fields?.details, fields?.appendLine, fields?.replaceLine]));
  const admission = named.length ? await pinPictures(named, started) : undefined;
  const offered = new Set(named.slice(0, REPORT_MEDIA_PER_RECORD));
  const pending = new Set<string>();
  const mention = named.length ? randomBytes(32).toString("hex") : undefined;
  return {
    bind(task: BoardTask, previous?: BoardTask) {
      if (previous && previous.text === task.text && previous.details === task.details) return;
      const paths = writtenPicturePaths([task.text, task.details]);
      const sides: NonNullable<BoardTask["materialPictures"]> = {};
      const prior = new Set(previous ? writtenPicturePaths([previous.text, previous.details]) : []);
      for (const name of paths.slice(0, REPORT_MEDIA_PER_RECORD)) {
        const key = pathId(name);
        const held = prior.has(name) && previous?.materialPictures?.[key];
        if (held) sides[key] = held;
        else if (mention && offered.has(name)) {
          sides[key] = { mention, fallback: "unavailable-missing" };
          pending.add(name);
        } else sides[key] = { fallback: "unavailable-unprepared" };
      }
      if (paths.length) task.materialPictures = sides;
      else delete task.materialPictures;
    },
    async finish() {
      if (!pending.size || !mention || !admission) return;
      const { signal, failures } = admission;
      const reasons: Record<string, PictureFailure> = {};
      let fallback: PictureFailure = "unavailable-missing";
      let saved: string[] = [];
      try {
        saved = await withViewerOperation("media.chat", async () => {
          const { keepWrittenPictures } = await import("./store");
          return keepWrittenPictures([...pending], { mention, taskPicture: true, ...admission });
        });
      } catch (error) {
        fallback = unavailablePicture(signal.aborted ? signal.reason : error);
      }
      for (const name of pending) {
        const file = resolveLocal(name);
        if (!saved.includes(file)) reasons[pathId(name)] = failures?.get(file) ?? fallback;
      }
      if (Object.keys(reasons).length) {
        console.warn("[report-media] task", ...new Set(Object.values(reasons)));
        await withViewerOperation("media.chat", () => saveTaskFailures(mention, reasons))
          .catch(() => console.warn("[report-media] task unavailable-ledger"));
      }
    },
  };
}

/** A selector locates the retained side. HTTP admission is still mandatory. */
export async function taskPictureOutcome(task: BoardTask, name: string) {
  if (!task.materialPictures || !writtenPicturePaths([task.text, task.details]).includes(name)) return;
  const side = task.materialPictures[pathId(name)];
  const mention = side?.mention;
  if (mention && mentionPattern.test(mention)) {
    if (keptReportRow(resolveLocal(name), mention)?.row.hiddenPathPolicy === 2) return mention;
    return await taskFailure(mention, pathId(name)) ?? side?.fallback ?? "unavailable-missing";
  }
  return side?.fallback ?? "unavailable-missing";
}
