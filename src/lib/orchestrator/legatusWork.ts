import fs from "node:fs";
import path from "node:path";
import { stateDir, statePath } from "@/lib/configDir";
import { repositoryRootForPath } from "@/lib/projects/identity";
import { isLegatusProject, legatusProjectKey } from "@/lib/projects/serviceProject";

/*
 * The folder Legatus's own helpers run in when their work belongs to no
 * project (docs/design/legatus/authority.md). It sits in the installation's
 * state, outside every repository, and its path names the installation, so a
 * helper keeps its project after the folder is gone.
 */

const WORK = /[\\/]legatus[\\/]([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})[\\/]work(?=[\\/]|$)/;

/** The service project a path under a Legatus work folder belongs to. Reads nothing. */
export function legatusWorkProject(cwd: string): string | null {
  const install = WORK.exec(cwd)?.[1];
  return install ? legatusProjectKey(install) : null;
}

/** Makes the folder of one installation's Legatus, for its owner only. */
export function ensureLegatusWorkDirectory(project: string): string {
  const directory = statePath("legatus", project.slice(project.indexOf(":") + 1), "work");
  if (!isLegatusProject(project) || legatusWorkProject(directory) !== project) throw new Error("this project has no Legatus working folder");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (fs.realpathSync(directory) !== path.join(fs.realpathSync(stateDir()), path.relative(stateDir(), directory)) || repositoryRootForPath(directory)) {
    throw new Error("Legatus needs a working folder of its own, outside repositories");
  }
  return directory;
}
