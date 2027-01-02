import fs from "node:fs/promises";
import path from "node:path";

import { admittedAs, lexicalAllowedRoots, openAdmitted, realAllowedRoots, realpathAdmitted, resolveLocal } from "@/lib/artifact/localFile";
import { stripLineSuffix } from "@/lib/artifact/classify";

import { taskAlbumNamesFile, type TaskAlbumDeps } from "./album";
import { transcriptsNameFile } from "./namedFiles";
import { taskAlbumTranscripts } from "./sources";
import { productionAlbumDeps, readableAlbumDeps } from "./world";

type ReadScope = { canReadFile(project: string | null | undefined): boolean };

/**
 * A workspace member reads a local file because a task of their workspace
 * shows it. The folder a picture or a report lies in (stage scratch, the temp
 * root, an evidence or kept-picture directory) resolves to a project of its
 * own, which no workspace holds, so a member's read is also answered for the
 * task the request names: the member must reach the task's project and the
 * task must name the file, either in its album or anywhere its conversations
 * named or opened a file (message text and tool-call arguments, never tool
 * output: a listing names files nobody showed). A document the task names
 * also lends its own links: `from` names that document, and a file it links
 * to by a relative or absolute address is read for the same task. The
 * allowed-root, realpath and open checks of the file routes are unchanged and
 * run first; this only says whose file it is.
 *
 * Returns the task's project, or null when no task is given, the task is
 * unknown, it does not name the file, or the caller cannot read its project.
 */
export async function taskFileProject(
  scope: ReadScope,
  taskId: string | null | undefined,
  file: string,
  album: TaskAlbumDeps = productionAlbumDeps(),
  from: string | null | undefined = null,
): Promise<string | null> {
  const deps = readableAlbumDeps(album, project => scope.canReadFile(project));
  const project = taskProject(scope, taskId, deps);
  if (!project || !taskId) return null;
  if (await taskNamesFile(taskId, file, deps)) return project;
  const document = from ? resolveLocal(from) : null;
  if (!document || document === file || !MARKDOWN.test(document)) return null;
  return await taskNamesFile(taskId, document, deps) && await documentLinksTo(document, file) ? project : null;
}

/**
 * The same grant for a picture the composer saved to the inbox and handed to
 * an agent by path (`/api/inbox?name=`): the task must name that picture by
 * its path under any inbox home the feed recognises.
 */
export async function taskInboxProject(
  scope: ReadScope,
  taskId: string | null | undefined,
  name: string,
  album: TaskAlbumDeps = productionAlbumDeps(),
): Promise<string | null> {
  const deps = readableAlbumDeps(album, project => scope.canReadFile(project));
  const project = taskProject(scope, taskId, deps);
  if (!project || !taskId || !INBOX_NAME.test(name)) return null;
  const suffixes = INBOX_HOMES.map(home => `/${home}/${name}`);
  const named = await transcriptsNameFile(taskAlbumTranscripts(taskId, deps.world).map(transcript => transcript.path),
    names => [...names].some(entry => suffixes.some(suffix => entry.endsWith(suffix))));
  return named ? project : null;
}

/* Every inbox home a transcript may name (feed/parse.ts reads the same). */
const INBOX_HOMES = ["delegatus/inbox", "agent-log-viewer/inbox", ".claude/viewer-inbox"];
/* The names the inbox route serves (lib/inbox.ts); not imported, because
   loading that module resolves and migrates the inbox folder. */
const INBOX_NAME = /^[A-Za-z0-9._-]+\.(?:png|jpe?g|gif|webp)$/i;
const MARKDOWN = /\.(?:md|markdown)$/i;
/** The largest document whose links lend a read; the preview renders no more. */
const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;

function taskProject(scope: ReadScope, taskId: string | null | undefined, deps: TaskAlbumDeps): string | null {
  if (!taskId) return null;
  const project = deps.world.task(taskId)?.project ?? null;
  return project && scope.canReadFile(project) ? project : null;
}

async function taskNamesFile(taskId: string, file: string, deps: TaskAlbumDeps): Promise<boolean> {
  if (await taskAlbumNamesFile(taskId, file, deps)) return true;
  return transcriptsNameFile(taskAlbumTranscripts(taskId, deps.world).map(transcript => transcript.path), names => names.has(file));
}

/* Inline links and images, reference definitions, and HTML src/href. */
const LINK_TARGETS = [
  /!?\[[^\]\n]*\]\(\s*<([^>\n]+)>/g,
  /!?\[[^\]\n]*\]\(\s*([^)\s]+)/g,
  /^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*<?([^>\s]+)>?/gm,
  /\b(?:src|href)\s*=\s*["']([^"'\n]+)["']/gi,
];

/** Whether a document links to `file`, read through the same fences the file
    routes keep: an allowed root both lexically and once resolved, and an
    O_NOFOLLOW open of the resolved path. A link resolves against the
    document's own folder, as the preview resolves it. */
async function documentLinksTo(document: string, file: string): Promise<boolean> {
  const roots = lexicalAllowedRoots();
  const admission = admittedAs(document, roots);
  if (!admission) return false;
  let text: string;
  try {
    const real = await fs.realpath(document);
    if (!realpathAdmitted(admission, real, await realAllowedRoots())) return false;
    const handle = await openAdmitted(real);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_DOCUMENT_BYTES) return false;
      text = (await handle.readFile()).toString("utf8");
    } finally {
      await handle.close().catch(() => {});
    }
  } catch {
    return false;
  }
  const base = path.dirname(document);
  for (const pattern of LINK_TARGETS) {
    for (const match of text.matchAll(pattern)) {
      const target = linkPath(match[1]!, base);
      if (target === file) return true;
    }
  }
  return false;
}

function linkPath(raw: string, base: string): string | null {
  let target = raw.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith("file://")) return null;
  target = target.replace(/^file:\/\//, "").replace(/[?#].*$/, "");
  try {
    target = decodeURIComponent(target);
  } catch {
    /* keep it as written */
  }
  target = stripLineSuffix(target);
  if (!target) return null;
  return target.startsWith("/") || target === "~" || target.startsWith("~/") ? resolveLocal(target) : path.resolve(base, target);
}
