"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { ultraRowOf, useCodexTierOffer, usePersistentOffer } from "@/components/codexTierOffer";
import { RuntimePillFace, RuntimePopover, RuntimeSheet, type AccountChoice, type RuntimePanel, type SpeedTier } from "@/components/RuntimePill";
import { reasoningTierLabel } from "@/components/reasoningTier";
import { useAccountName } from "@/hooks/useEngineAccounts";
import { useIsMobile } from "@/hooks/useIsMobile";
import { acceptsEffort, effortScale, PERSISTENT_EFFORT } from "@/lib/agent/efforts";
import { ENGINE_MODELS, listedModels } from "@/lib/agent/models";
import { useLocale } from "@/lib/i18n";
import type { ProjectAccountsView } from "@/lib/team/contract";
import { engineOffered, memberPoolRows } from "@/components/team/projectAccountsClient";

import { AGENT_LAUNCH_ENGINES, launchEngineLabel, type AgentLaunchDraft, type LaunchEngine } from "./AgentLaunchControls";

/** A model of another engine as a row of the model list; the draft's own engine keeps its plain ids,
    which is how the pill's panels look a model's name up. */
const foreignModel = (engine: LaunchEngine, model: string) => `${engine}/${model}`;

/**
 * The runtime pill of a conversation's composer, over an agent that does not
 * exist yet. The face, the popover and the phone's sheet are the pill's own;
 * the draft answers them from its launch parameters and applies a choice to
 * itself, since there is no conversation to reconfigure. So what the face says
 * is what Send launches.
 *
 * The engine is chosen with the model: a conversation has one engine and its
 * pill never offers another, a draft has to pick it, so the model list names
 * every engine's models and a model of another engine moves the draft there.
 */
export function DraftRuntimePill({ launch, disabled = false, projectAccounts }: {
  launch: AgentLaunchDraft;
  disabled?: boolean;
  /** A member's pool of the project (workspaces W1). Absent: the owner's, which lists every account the
      accounts store holds. `null`: a member whose pool has not been read yet. */
  projectAccounts?: ProjectAccountsView | null;
}) {
  const { t } = useLocale();
  const isMobile = useIsMobile();
  const { engine } = launch;
  const [open, setOpen] = useState(false);
  const [panel, setPanel] = useState<RuntimePanel>("root");
  const [at, setAt] = useState<{ bottom: number; left: number } | null>(null);
  /* The document the pill stands in, which its panels portal into; read at the press that opens them. */
  const [owner, setOwner] = useState<Document | null>(null);
  const pillRef = useRef<HTMLButtonElement>(null);
  const storeName = useAccountName(engine === "codex" ? "codex" : "claude");
  /* Copilot's accounts are not in the accounts store a conversation names its account from; the draft's
     own catalog names every engine's. */
  const { accounts } = launch;
  const nameOf = useCallback((id: string) => accounts.find((account) => account.id === id)?.label ?? storeName(id), [accounts, storeName]);

  const member = projectAccounts !== undefined;
  /* A member's engines are the ones their project's pool can start: Claude and Codex rows appear when the
     pool holds an account of each, and only the draft's own engine shows until the pool has been read.
     Copilot has no pool, so a member is never offered it; a draft already on it keeps its own row until it moves. */
  const offered = useCallback((entry: LaunchEngine) => !member
    || (entry === "copilot" || entry === "antigravity" ? entry === engine : projectAccounts ? engineOffered(projectAccounts.engines[entry]) : entry === engine), [member, projectAccounts, engine]);
  const modelOptions = useMemo(() => AGENT_LAUNCH_ENGINES.filter(offered).flatMap((entry) => listedModels(entry, entry === engine ? launch.model : null).map((model) => ({
    ...model, id: entry === engine ? model.id : foreignModel(entry, model.id), label: `${launchEngineLabel(entry)} · ${model.label}`,
  }))), [engine, launch.model, offered]);
  const efforts = effortScale(engine, launch.model) ?? [];
  /* Speed is Codex's, and only a Codex launch carries it: the choice is kept for a return to Codex and
     said nowhere while another engine is chosen. */
  const fast = engine === "codex" && (launch.speed === "fast" || launch.speed === "ultrafast");
  const ultrafast = engine === "codex" && launch.speed === "ultrafast";
  /* No tier chosen is the engine's own default, and the launch sends none: the face says so in a word
     instead of naming a tier the agent may not run at. */
  const effort = acceptsEffort(engine, launch.model, launch.effort) ? launch.effort : "";
  const persistentOn = effort === PERSISTENT_EFFORT;
  const tier = effort ? reasoningTierLabel(t, effort) : t("draft.tierDefault");
  const short = ENGINE_MODELS[engine].find((model) => model.id === launch.model)?.shortLabel ?? launch.model;
  /* Ultrafast by the tier's own name, as a conversation's face says it. */
  const text = [launchEngineLabel(engine), short, tier, ultrafast ? "Ultrafast" : fast ? t("composer.speedFastTier") : ""].filter(Boolean).join(" · ");
  /* The face draws the engine and the reasoning; the words name the rest. */
  const faceText = [short, effort && !persistentOn ? "" : tier, ultrafast ? "Ultrafast" : fast ? t("composer.speedFastTier") : ""].filter(Boolean).join(" · ");
  /* Ultrafast is offered as the launch account's catalog lists it, read while the pill is open. */
  const ultraOffer = useCodexTierOffer({ account: launch.launchAccountId, model: launch.model, enabled: open && engine === "codex" });
  const ultra = engine === "codex" ? ultraRowOf(t, ultraOffer, ENGINE_MODELS.codex.find((model) => model.id === launch.model)?.label ?? launch.model) : null;
  const persistentOffered = usePersistentOffer({ engine, model: launch.model, account: launch.launchAccountId, enabled: open && !persistentOn });
  const beforePersistent = useRef("");
  /* The account is named once the operator picked one; before that the engine's active account takes the
     launch, which the panels say in their own account line. The phone's chip names no account, as a
     conversation's does not: its sheet leads with the accounts and marks the one the launch goes to. */
  const picked = launch.accountId && launch.launchAccountId ? nameOf(launch.launchAccountId) : "";

  const close = useCallback(() => {
    setOpen(false);
    setPanel("root");
    pillRef.current?.focus();
  }, []);
  /* The popover opens upward, as a composer at the foot of a conversation needs. A draft's composer can
     stand near the top of a column, so a popover that would leave the window opens downward instead. */
  const place = useCallback(() => {
    const pill = pillRef.current;
    const view = pill?.ownerDocument.defaultView;
    if (!pill || !view) return;
    const rect = pill.getBoundingClientRect();
    const height = pill.ownerDocument.querySelector<HTMLElement>("[data-runtime-popover]")?.offsetHeight ?? 0;
    const fits = rect.top - 6 - height >= 8;
    setAt({
      bottom: Math.max(8, fits ? view.innerHeight - rect.top + 6 : view.innerHeight - rect.bottom - 6 - height),
      left: Math.max(8, Math.min(rect.left, view.innerWidth - 248)),
    });
  }, []);
  useLayoutEffect(() => {
    if (open && !isMobile) place();
  }, [open, panel, isMobile, place, efforts.length]);
  /* The Account panel's rows can arrive after it opens (the owner's list is read then), and a popover
     that opens downward keeps its top where its height put it: place it again whenever it changes size. */
  useEffect(() => {
    if (!open || isMobile || typeof ResizeObserver === "undefined") return;
    const popover = pillRef.current?.ownerDocument.querySelector("[data-runtime-popover]");
    if (!popover) return;
    const observer = new ResizeObserver(() => place());
    observer.observe(popover);
    return () => observer.disconnect();
  }, [open, panel, isMobile, place]);

  /* Copilot and Antigravity accounts come from the draft's catalog, the ones that can take a launch; with none listed
     there is nothing to choose and the launch runs on the CLI's own profile. */
  const ownAccounts = useMemo(() => (engine === "copilot" || engine === "antigravity"
    ? accounts.filter((account) => account.authPresent && !account.signedOut).map(({ id, label }) => ({ id, label }))
    : member ? memberPoolRows(projectAccounts, engine) : null), [engine, accounts, member, projectAccounts]);
  /* A member picks among the accounts the pool lists. With no pool, or before it is read, there is nothing to
     pick and the account chip is not offered. */
  const memberPool = member && engine !== "copilot" && engine !== "antigravity" ? projectAccounts?.engines[engine] : undefined;
  const noChoice = engine === "copilot" || engine === "antigravity" ? !ownAccounts?.length : member && memberPool?.pool !== "set";
  const accountChoice: AccountChoice | null = noChoice ? null : {
    runsOn: launch.launchAccountId,
    next: launch.launchAccountId,
    applying: false,
    noneSignedIn: Boolean(member && memberPool?.pool === "set" && !memberPool.accounts.some((account) => account.signedIn)),
    pick: (accountId) => {
      launch.setAccountId(accountId);
      if (!isMobile) close();
    },
  };
  const panelProps = {
    t, engine, modelOptions, account: launch.launchAccountId, nameOf, accountChoice, ownAccounts, efforts,
    accountStart: launch.launchAccountId ? t("draft.accountStartsOn", { account: nameOf(launch.launchAccountId) })
      : !member || engine === "copilot" || engine === "antigravity" ? ""
        : memberPool?.pool === "set" ? t(memberPool.accounts.some((account) => account.signedIn) ? "draft.accountFromList" : "draft.accountNoneSignedIn")
          : memberPool?.pool === "none" ? t("draft.accountNoList") : "",
    menuLabel: t("draft.runtimePill"),
    face: { model: launch.model, effort, fast, serviceTier: ultrafast ? "ultrafast" : null },
    speedShown: engine === "codex",
    speedDetail: ultrafast ? t("composer.speedUltraTier") : fast ? t("composer.speedFastTier") : t("composer.speedStandard"),
    ultra,
    effortLocked: false, modelLocked: false, speedLocked: false, lockReason: "",
    onSelectEffort: (value: string) => {
      launch.setEffort(value);
      if (!isMobile) close();
    },
    persistent: persistentOn || persistentOffered ? {
      on: persistentOn,
      toggle: () => {
        if (!persistentOn) beforePersistent.current = effort;
        launch.setEffort(persistentOn ? beforePersistent.current : PERSISTENT_EFFORT);
        if (!isMobile) close();
      },
    } : null,
    onSelectModel: (key: string) => {
      const foreign = AGENT_LAUNCH_ENGINES.find((entry) => entry !== engine && key.startsWith(`${entry}/`));
      const model = foreign ? key.slice(foreign.length + 1) : key;
      if (foreign) launch.setEngine(foreign);
      launch.setModel(model);
      /* A level belongs to a model's scale: one the chosen model does not have goes back to its default. */
      if (launch.effort && !acceptsEffort(foreign ?? engine, model, launch.effort)) launch.setEffort(launch.effort === PERSISTENT_EFFORT && !foreign ? beforePersistent.current : "");
      if (!isMobile) close();
    },
    onSelectSpeed: (value: SpeedTier) => {
      launch.setSpeed(value === "ultrafast" ? "ultrafast" : value === "priority" ? "fast" : "standard");
      if (!isMobile) close();
    },
    onClose: close,
  };
  const show = (document: Document) => {
    setOwner(document);
    setOpen(true);
  };

  return (
    <span className="relative inline-flex min-w-0" onPointerDown={(event) => event.stopPropagation()}>
      <RuntimePillFace
        pillRef={pillRef}
        phone={isMobile}
        open={open}
        disabled={disabled}
        label={`${t("draft.runtimePill")} — ${text}${picked ? ` → ${picked}` : ""}`}
        engine={engine}
        text={faceText}
        effort={effort}
        title={text}
        nextAccount={picked || null}
        onToggle={() => (open ? close() : pillRef.current ? show(pillRef.current.ownerDocument) : undefined)}
        onOpen={() => { if (pillRef.current) show(pillRef.current.ownerDocument); }}
      />
      {open && owner && !isMobile ? <RuntimePopover {...panelProps} panel={panel} setPanel={setPanel} at={at ?? { bottom: 8, left: 8 }} owner={owner} /> : null}
      {open && owner && isMobile ? (
        <RuntimeSheet {...panelProps} owner={owner} heading={{ title: t("draft.sheetTitle"), summary: t("draft.sheetSummary", { runtime: text }) }} />
      ) : null}
    </span>
  );
}
