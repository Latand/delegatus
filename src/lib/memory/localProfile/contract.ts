/** Browser-safe wire types for the owner page. Rule lists and commit history
    are paged separately so polling the panel never fetches rule text. */
export type ProfileLanguage = "en" | "uk";
export type HoldReason = "privacy_hint" | "unsupported_scope";
export type SyncOrigin = "owner" | "bind" | "curator" | "quiet" | "interval";
export type ProfileStorage = { kind: "local" } | {
  kind: "remote"; url: string; confirmedAt?: string;
  visibility: "unchecked" | "private-verified" | "owner-confirmed";
};
export type ProfileAction =
  | { action: "bind"; url: string; confirmAccess?: boolean }
  | { action: "sync" | "unbind" }
  | { action: "create"; name: string; language: ProfileLanguage; excluded?: string[] }
  | { action: "record" }
  | { action: "acknowledge"; id: string; review: string }
  | { action: "exclude"; id: string; excluded: boolean };

export interface SyncOutcome { at: string; outcome: "synced" | "conflicts" | "failed"; detail?: string; origin?: SyncOrigin }
export interface LocalProfile {
  profileId: string;
  name: string;
  language: ProfileLanguage;
  visibility: "private";
  storage: ProfileStorage;
  incoming?: string | null;
  base: string | null;
  commitCount: number;
  conflictCount?: number;
  ruleCount: number | null;
  heldBackCount: number | null;
  excluded: string[];
  heldBack: { id: string; reason: HoldReason }[];
  lastSync: SyncOutcome | null;
  dirty: boolean;
}
export type ProfilePanel = { pausedBy: "memorySource" | "killSwitch" | null } & (
  | { state: "none"; profile: null }
  | { state: "creating" | "retryable" | "local" | "remote" | "syncing" | "stopped" | "incoming"; profile: LocalProfile }
);
export interface CommitCounts { added: number; changed: number; removed: number }
export interface HistoryPage {
  commits: (CommitCounts & { commit: string; at: string; machine: string })[];
  nextCursor: string | null;
}
export interface RuleListPage {
  items: { id: string; review?: string; acknowledged?: boolean; reason: HoldReason | "excluded"; rule: string | null; why: string | null; scope: string | null }[];
  nextCursor: string | null;
}
