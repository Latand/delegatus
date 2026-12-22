import type { BoardTask } from "@/lib/tasks/types";
import { sha256Hex } from "@/lib/runtime/deliveryDedup";
import { writtenPicturePaths } from "./paths";
import { mentionPattern } from "./mention";

/** Browser-safe. No unbound task link ever falls back to the live path. */
export function taskPictureLinks(task: BoardTask, includeDetails = true) {
  const sides = task.materialPictures;
  if (!sides) return [];
  return writtenPicturePaths([task.text, includeDetails ? task.details : undefined]).slice(0, 64).map(name => {
    const side = sides[sha256Hex(name)];
    const mention = side?.mention && mentionPattern.test(side.mention) ? side.mention : "unavailable-unprepared";
    return { alt: name.split("/").pop() ?? "", src: "/api/image?" + new URLSearchParams({ path: name, pictureTask: task.id, mention }) };
  });
}
