"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { startLaunchRead } from "@/components/draft/launchRead";
import { launchEngineLabel, openLaunchSignIn, useAgentLaunchDraft, useLaunchRecheck, type AgentLaunchDraft } from "@/components/draft/AgentLaunchControls";
import { parseProjectPolicy, type ProjectPolicy } from "@/components/kanban/accountChoice";
import { useOwnerReadsWithheld, useTeamView } from "@/components/team/teamClient";
import { useLocale } from "@/lib/i18n";

/** Only a click in this draft can opt out. Storage, prefill and the incumbent
 * all go through the project's defaults, including after an engine change. */
export function useSeatLaunchDraft(project: string, options: Parameters<typeof useAgentLaunchDraft>[0]): AgentLaunchDraft {
  const draft = useAgentLaunchDraft(options);
  const withheld = useOwnerReadsWithheld();
  const readerKnown = useTeamView({ load: false }) !== null;
  const [read, setRead] = useState<{ project: string; policy: ProjectPolicy }>();
  const [choice, setChoice] = useState<{ project: string; id: string }>();
  const reader = useRef<ReturnType<typeof startLaunchRead> | null>(null);
  const refreshPolicy = useCallback(() => reader.current?.refresh(), []);
  useEffect(() => {
    if (withheld) return;
    const policyReader = startLaunchRead<ProjectPolicy | undefined>(async signal => {
      const response = await fetch(`/api/account-project-bindings?project=${encodeURIComponent(project)}`, { cache: "no-store", signal });
      return response.ok ? parseProjectPolicy(await response.json()) : undefined;
    }, (policy: ProjectPolicy = { state: "unknown" }) => {
      // A failed refresh must not erase the known restriction or stop retries.
      setRead(previous => policy.state !== "known" && previous?.project === project ? previous : { project, policy });
    });
    reader.current = policyReader;
    return () => {
      reader.current = null;
      policyReader.stop();
    };
  }, [project, withheld]);

  const { engine, accounts } = draft;
  if (engine !== "claude" && engine !== "codex") return draft;
  const policy = !withheld && read?.project === project ? read.policy : undefined;
  const pool = policy?.state === "known" ? policy.engines[engine] : undefined;
  // The list is the owner's. A member never asks for it and leaves selection to spawn.
  if (!pool) return { ...draft, launchAccountId: "", accounts: [], accountPending: withheld ? !readerKnown : !policy };
  if (!pool.restricted) return draft;
  const usable = accounts.filter(row => row.authPresent && !row.signedOut);
  const allowed = usable.filter(row => pool.allowed.has(row.id));
  const outsideAccountId = choice?.project === project && choice.id === draft.accountId
    && usable.some(row => row.id === choice.id) && !pool.allowed.has(choice.id) ? choice.id : undefined;
  const launchAccountId = outsideAccountId ?? allowed.find(row => row.id === draft.accountId)?.id
    ?? allowed.find(row => row.id === draft.activeAccountId)?.id ?? allowed[0]?.id ?? "";
  return {
    ...draft, launchAccountId, outsideAccountId, refreshPolicy, allowedAccounts: pool.allowed,
    // With no catalog the empty id lets the server select within the project.
    accountMissing: !!draft.catalog && !launchAccountId,
    setEngine(value) { setChoice(undefined); draft.setEngine(value); },
    pickAccount(id) {
      setChoice({ project, id });
      draft.setAccountId(id);
    },
  };
}

export function SeatAccountWarning({ draft, onSignIn }: { draft: AgentLaunchDraft; onSignIn?: () => void }) {
  const { t } = useLocale();
  // Only the visible form owns the timer. Rotation also mounts a hidden create draft.
  useLaunchRecheck(!!draft.accountMissing, draft.refreshPolicy);
  if (!draft.accountMissing && !draft.outsideAccountId) return null;
  const login = draft.accountMissing && draft.accounts.find(row => row.signedOut && draft.allowedAccounts?.has(row.id));
  return (
    <p role="status" data-seat-account-warning className="shrink-0 rounded-control border border-warning/45 bg-warning-soft px-3 py-2 text-ui text-warning">
      {t(draft.accountMissing ? "orchPanel.noAccount" : "orchPanel.outsideAccount")}
      {login && (
        <button
          type="button"
          className="mt-1 block min-h-11 max-w-full text-left font-medium underline underline-offset-2 [overflow-wrap:anywhere]"
          onClick={() => {
            onSignIn?.();
            openLaunchSignIn({ kind: "signed-out", engine: draft.engine, accountId: login.id, label: login.label });
          }}
        >
          {t("launch.signInFirst", { engine: launchEngineLabel(draft.engine) })} · {login.label}
        </button>
      )}
    </p>
  );
}
