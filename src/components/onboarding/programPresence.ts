"use client";

import { useCallback, useEffect, useState } from "react";

import { hostPlatformOf, type HostPlatform } from "@/lib/onboarding/agentInstallCommands";
import type { RoleEngine } from "@/lib/roles/types";

import type { CliPresence } from "./EnginesStep";
import { programInstalls, type ProgramInstalls } from "./ProgramRowParts";

/** `/api/accounts` also says whether each engine's command resolves; the
    engine stores parse the accounts, so the Accounts rows read that one fact
    here. The setup guide and the Accounts page of Settings both read it. */
export function useCliPresence(): { cli: Record<RoleEngine, CliPresence>; installs: ProgramInstalls; answered: boolean; recheck: () => Promise<void> } {
  const [cli, setCli] = useState<Record<RoleEngine, CliPresence>>({ claude: null, codex: null, antigravity: null });
  /* What the same check learned of each program: where its command was found and its version. */
  const [installs, setInstalls] = useState<ProgramInstalls>({});
  /* The first read has ended, with an answer or without one: the welcome waits for it before it says what is installed. */
  const [answered, setAnswered] = useState(false);
  const read = useCallback((fresh: boolean) => {
    const presence = (value: unknown): CliPresence => value === "found" || value === "missing" ? value : null;
    return fetch(fresh ? "/api/accounts/cli" : "/api/accounts")
      .then(async (response) => response.ok ? (await response.json()) as Record<RoleEngine, unknown> : null)
      .catch(() => null)
      .then((body) => {
        if (!body) return;
        /* The accounts read nests the fact per engine; the re-probe answers it flat. */
        const read = (engine: RoleEngine) => {
          const value = body[engine];
          return presence(value && typeof value === "object" ? (value as { cli?: unknown }).cli : value);
        };
        setCli({ claude: read("claude"), codex: read("codex"), antigravity: read("antigravity") });
        setInstalls(programInstalls((body as { cliInstalls?: unknown }).cliInstalls));
      })
      .finally(() => setAnswered(true));
  }, []);
  useEffect(() => { void read(false); }, [read]);
  return { cli, installs, answered, recheck: () => read(true) };
}

/** The clock the Accounts rows count limits against, in seconds, moved every half minute. */
export function useNow(): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 30_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

/** The system Delegatus runs on, as `GET /api/onboarding` names it, for a surface outside the guide that draws the
    Accounts rows. Linux until it answers, as the guide's own host assumes. */
export function useHostPlatform(): HostPlatform {
  const [platform, setPlatform] = useState<HostPlatform>("linux");
  useEffect(() => {
    let cancelled = false;
    void fetch("/api/onboarding")
      .then(async (response) => response.ok ? (await response.json()) as { hostPlatform?: unknown } : null)
      .catch(() => null)
      .then((body) => { if (!cancelled && body) setPlatform(hostPlatformOf(body.hostPlatform)); });
    return () => { cancelled = true; };
  }, []);
  return platform;
}
