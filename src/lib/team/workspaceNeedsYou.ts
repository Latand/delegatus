import { productionSources, type NeedsYouReadSources } from "@/lib/attention/needsYouRead";

import { inOnePlacementView } from "./conversationProjects";
import { listedConversations, restricted, type WorkspaceRecords } from "./workspaceRecords";

/** What «needs you» is composed from for one reader: a member's rows are read
    from the board, the tasks and the lanes they see. */
export function needsYouSources(records: WorkspaceRecords): NeedsYouReadSources {
  if (!restricted(records)) return productionSources;
  return { ...productionSources,
    board: async signal => {
      const body = await productionSources.board(signal);
      const placed = listedConversations(body.files);
      return inOnePlacementView(() => ({ ...body, files: body.files.filter(row => records.reads(row.project)).map(row => records.file(row, placed)),
        tasks: records.taskRows(records.tasks(body.tasks ?? [])), pipelines: records.lanes(body.pipelines).map(records.lane) }));
    },
    tasks: async signal => records.taskRows(records.tasks(await productionSources.tasks(signal))),
    pipelines: async signal => records.lanes(await productionSources.pipelines(signal)).map(records.lane),
  };
}
