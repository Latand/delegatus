import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { statePath } from "@/lib/configDir";
import { existingTeamStore } from "@/lib/team/store";
import { workspaceConversationProject } from "@/lib/team/workspaceRoute";

import { runtimeImageRefsForUploads, type RuntimeImageUpload } from "./runtimeImageStore";

/* A stored runtime image is addressed by its bytes, and the address says nothing
   about where the picture belongs. On a team install a message that brings
   pictures into a project notes that here, one small file per picture and
   project, so a teammate may name a picture of a project they reach. */
type Image = { sha256: string } | RuntimeImageUpload;

const notesDir = (sha256: string) => statePath("attachments", "image-projects", sha256);

/** Best effort, and a no-op without a team: a note that could not be written
    only refuses a teammate's later reference by address. */
export function noteProjectImages(project: string | null | undefined, images: readonly Image[]): void {
  if (!project || !images.length) return;
  try {
    if (!existingTeamStore()?.hasActiveOwner()) return;
    const name = crypto.createHash("sha256").update(project).digest("hex");
    for (const image of images) {
      const directory = notesDir("sha256" in image ? image.sha256 : runtimeImageRefsForUploads([image])[0]!.sha256);
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(directory, name), project, { mode: 0o600 });
    }
  } catch (error) {
    console.error(`image project note failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The same note under the project of a conversation, named by id or transcript. */
export async function noteConversationImages(identity: string, images: readonly Image[]): Promise<void> {
  if (!identity || !images.length) return;
  try {
    if (!existingTeamStore()?.hasActiveOwner()) return;
    noteProjectImages(await workspaceConversationProject(identity), images);
  } catch (error) {
    console.error(`image project note failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Whether a message brought this picture into a project `allows` accepts. The
    digest must be a validated one: it becomes part of a path. */
export function imageWithinProjects(sha256: string, allows: (project: string) => boolean): boolean {
  const directory = notesDir(sha256);
  try {
    return fs.readdirSync(directory).some((name) => allows(fs.readFileSync(path.join(directory, name), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
