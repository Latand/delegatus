import { fingerprint } from "@/lib/fingerprint";

/**
 * Whose catalog an `/api/files` answer is. The server stamps every answer with
 * the scope it served the request under; the browser computes the same stamp
 * from its own confirmed team and workspace views. A catalog is kept for the
 * next document only while the two agree: the cookie can move to another
 * member while a tab still shows the previous one's views.
 */
export const FILES_AUTHORITY_HEADER = "x-llv-files-authority";

/** The signature of an installation without a team. */
export const SOLO_AUTHORITY = "solo";

export interface MemberAuthority {
  memberId: string;
  role: string;
  canManage: boolean;
  managedWorkspaceIds: readonly string[];
  workspaces: readonly { id: string; projects: readonly string[] }[];
  /** The server's mark of every project this member reads (`projectReach`).
      A manager also reads each known project no workspace holds, and placing
      one of those elsewhere changes no workspace this member sees. */
  reach: string;
}

const byCodeUnits = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/** One member's reach, in an order both sides agree on whatever the locale. */
export function memberAuthoritySignature(member: MemberAuthority): string {
  return JSON.stringify([
    member.memberId, member.role, member.canManage, [...member.managedWorkspaceIds].sort(byCodeUnits),
    member.workspaces.map((workspace) => [workspace.id, [...workspace.projects].sort(byCodeUnits)] as const)
      .sort((left, right) => byCodeUnits(left[0], right[0])),
    member.reach,
  ]);
}

/** The header's value. The owner stands in it in full, so two members can
    never share a stamp; the rest is a fingerprint of the signature. */
export function filesAuthorityStamp(owner: string, signature: string): string {
  return `${encodeURIComponent(owner)}.${fingerprint(signature)}`;
}
