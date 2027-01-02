import { patchPipeline as patch } from "./engine";

/** These fixtures drive controls as the operator unless a case supplies
 * another actor. An explicit null still tests an unproven caller. */
export const patchPipeline: typeof patch = (id, request, ports, actor = { kind: "operator" }, ...rest) =>
  patch(id, request, ports, actor, ...rest);
