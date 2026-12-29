import type { NextRequest } from "next/server";
import { directOperatorActivityAuthority } from "./operatorAuthority";
import { requestWorkspaceScope } from "@/lib/team/workspaceRoute";

/** The role-memory route is owner-only. A team member can start an agent
 * without gaining the right to read a costume through its model context. */
export function mayReadStartMemory(request: NextRequest): boolean {
  return directOperatorActivityAuthority(request).ok && requestWorkspaceScope(request)?.owner !== false;
}
