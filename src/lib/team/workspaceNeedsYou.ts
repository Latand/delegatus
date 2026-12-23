import { productionSources, type NeedsYouReadSources } from "@/lib/attention/needsYouRead";

import { memberFile } from "./workspaceProjection";
import { restricted, type WorkspaceRecords } from "./workspaceRecords";

/** What «needs you» is composed from for one reader: a member's rows are read
    from the board, the tasks and the lanes they see. */
export function needsYouSources(records: WorkspaceRecords): NeedsYouReadSources {
  if (!restricted(records)) return productionSources;
  return { ...productionSources,
    board: async signal => {
      const body = await productionSources.board(signal);
      return { ...body, files: body.files.filter(row => records.reads(row.project)).map(row => memberFile(row, records.accounts(row.project))),
        tasks: records.tasks(body.tasks ?? []).map(records.task), pipelines: records.lanes(body.pipelines).map(records.lane) };
    },
    tasks: async signal => records.tasks(await productionSources.tasks(signal)).map(records.task),
    pipelines: async signal => records.lanes(await productionSources.pipelines(signal)).map(records.lane),
  };
}
