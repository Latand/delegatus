import { taskAlbumNamesFile, type TaskAlbumDeps } from "./album";
import { productionAlbumDeps } from "./world";

/**
 * A workspace member reads a local picture because a task of their workspace
 * names it. The folder a picture lies in (stage scratch, the temp root, an
 * evidence or kept-picture directory) resolves to a project of its own, which
 * no workspace holds, so a member's read is also answered for the task the
 * request names: the task must name the file in its album and the member must
 * reach the task's project. The allowed-root, realpath and open checks of the
 * file routes are unchanged; this only says whose file it is.
 *
 * Returns the task's project, or null when no task is given, the task is
 * unknown, it does not name the file, or the caller cannot read its project.
 */
export async function taskFileProject(
  scope: { canReadFile(project: string | null | undefined): boolean },
  taskId: string | null | undefined,
  file: string,
  deps: TaskAlbumDeps = productionAlbumDeps(),
): Promise<string | null> {
  if (!taskId) return null;
  const project = deps.world.task(taskId)?.project ?? null;
  if (!project || !scope.canReadFile(project)) return null;
  return await taskAlbumNamesFile(taskId, file, deps) ? project : null;
}
