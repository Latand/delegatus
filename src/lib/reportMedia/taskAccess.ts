import type { NextRequest } from "next/server";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { resolveLocal } from "@/lib/artifact/localFile";
import { sha256Hex } from "@/lib/runtime/deliveryDedup";
import { loadTasksByIds, TASKS_FILE } from "@/lib/tasks/store";
import { reportRecord, reportSideKey, type ReportMediaRow } from "./lookup";
import { writtenPicturePaths } from "./paths";
import { watchMediaAccess } from "./streamAccess";
import { taskPictureOutcome } from "./task";

/** A matching selector grants neither board nor file access. This check is
 * also required for legacy rows whose task marker is absent. */
export async function taskPictureAccess(request: NextRequest, id: string, name: string, mention: string) {
  if (request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER)) return;
  const watch = await watchMediaAccess(request, [TASKS_FILE], "task picture unavailable");
  const key = sha256Hex(name);
  const ids = new Set([id]);
  const current = () => {
    const task = loadTasksByIds(ids)[0];
    return task?.id === id && task.materialPictures?.[key]?.mention === mention
      && writtenPicturePaths([task.text, task.details]).includes(name) ? task : undefined;
  };
  const task = current();
  if (!task) return;
  const file = resolveLocal(name);
  const row = reportRecord(file, mention);
  const side = row && reportSideKey(row);
  const matches = (latest?: ReportMediaRow) => !!latest && latest.hiddenPathPolicy === 2 && reportSideKey(latest) === side;
  const allowed = (scope: typeof watch.caller) => !scope ||
    (scope.access(task.project) !== "none" && (!row || scope.canReadFile(row.project)));
  if (!allowed(watch.caller)) return;
  const outcome = await taskPictureOutcome(task, name);
  if (!outcome) return;
  const assertAccess = () => watch.check(scope => {
    const latest = reportRecord(file, mention);
    return allowed(scope) && current()?.project === task.project && (row ? matches(latest) : !latest);
  });
  await assertAccess();
  if (outcome !== mention) return { reason: outcome };
  if (!matches(row)) return;
  return { matches, assertAccess, deadline: watch.deadline };
}
