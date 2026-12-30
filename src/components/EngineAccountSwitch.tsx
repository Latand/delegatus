"use client";

import { useEffect, useRef, useState } from "react";

import { type EngineAccountsState, useEngineAccounts } from "@/hooks/useEngineAccounts";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useLocale } from "@/lib/i18n";

import { AccountsPanel } from "./onDemand/dialogs";
import { ChevronDown, Loader2 } from "./icons";
import { BAR_CONTROL, BAR_MENU_ROW, BAR_OUTLINED, BAR_PRESSED } from "./ProjectBar";
import { getMobileNav } from "./mobile/mobileNav";
import { ProjectAccountsPanel, ProjectAccountsPanelFrame } from "./ProjectAccountsPanel";
import type { ProjectAccountsSnapshot, ProjectAccountsStore } from "./projectAccountsStore";
import { engineTintOf } from "./utils";

const ENGINE_LABEL: Record<"claude" | "codex", string> = { claude: "Claude", codex: "Codex" };

/** How the trigger is drawn: the standalone chip, an outlined control of the project header bar,
    or a row of that bar's ⋯ menu (#1801, docs/design/board-header.md). */
export type EngineAccountSwitchAppearance = "chip" | "bar" | "menu";

const TRIGGER_CLASS: Record<EngineAccountSwitchAppearance, string> = {
  chip: "flex h-8 items-center gap-1 rounded-[7px] border border-border bg-canvas px-2 text-[11px] font-semibold hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40",
  bar: `${BAR_CONTROL} ${BAR_OUTLINED}`,
  menu: BAR_MENU_ROW,
};

/**
 * Compact per-engine account trigger in account-bearing headers (#40, #1331).
 * One button per engine opens the canonical {@link AccountsPanel}, sharing the
 * limits footer's direct account selection, add-account form, and sign-in
 * controls. With a `project` it opens that project's own list
 * ({@link ProjectAccountsPanel}) instead. The trigger stays mounted while account data loads or recovers, so
 * it always offers a path to Accounts. The engine name is spelled out in text
 * (tinted, never color-alone) because Claude and Codex triggers sit side by
 * side; the active account label joins it from `sm:` up, and always lives in
 * the accessible name.
 */
export function EngineAccountSwitch({ engine, project, appearance }: { engine: "claude" | "codex"; project?: ProjectAccountsOf; appearance?: EngineAccountSwitchAppearance }) {
  const isMobile = useIsMobile();
  /* The phone has one accounts surface (mobile v2 lane 9, README §4.8): the
     Accounts & limits screen. The trigger pushes it instead of floating the
     desktop dialog over whatever the operator is looking at. */
  const openScreen = isMobile && !project ? () => getMobileNav().push({ kind: "accounts" }) : undefined;
  return <EngineAccountSwitchControl state={useEngineAccounts(engine)} project={project} onOpenScreen={openScreen} appearance={appearance} />;
}

/** One project's account view, as the board's bar and its menu share it. */
export interface ProjectAccountsOf { store: ProjectAccountsStore; snapshot: ProjectAccountsSnapshot }

/** Interactive rendering half, separated so collapsed and expanded behavior
    can be exercised with a deterministic account state. With `onOpenScreen`
    the trigger hands over to that screen and never opens the dialog. */
export function EngineAccountSwitchControl({ state, project, onOpenScreen, appearance = "chip" }: {
  state: EngineAccountsState;
  project?: ProjectAccountsOf;
  onOpenScreen?: () => void;
  appearance?: EngineAccountSwitchAppearance;
}) {
  const { t } = useLocale();
  const phone = useIsMobile();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  // Outside-pointer close only; Escape is owned by the panel's dialog subtree
  // (see AccountsPanel / handleOverlayEscape) to avoid racing the Switchboard's
  // own window Escape handler.
  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [open]);

  const engineName = ENGINE_LABEL[state.engine];
  const tint = engineTintOf(state.engine);
  const activeAccount = state.accounts.find((account) => account.id === state.active);
  const label = activeAccount?.label ?? t("accounts.trigger");
  const draining = state.migration?.state === "draining";
  /* In the bar an open panel shows on its switch, as the bar's other panels do. */
  const pressed = open && project !== undefined && appearance === "bar";

  return (
    <div ref={containerRef} data-account-switch-engine={state.engine} className={`relative shrink-0 ${appearance === "menu" ? "w-full" : ""}`}>
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={onOpenScreen ? undefined : open}
        aria-haspopup="dialog"
        aria-label={`${t(project ? "projectAccounts.triggerAria" : "accounts.triggerAria", { engine: engineName })} — ${label}`}
        title={`${engineName} · ${label}`}
        onClick={() => (onOpenScreen ? onOpenScreen() : setOpen((value) => !value))}
        data-account-switch-appearance={appearance}
        className={pressed ? `${BAR_CONTROL} ${BAR_PRESSED}` : TRIGGER_CLASS[appearance]}
      >
        <span className={`shrink-0 ${appearance === "chip" ? "font-bold" : ""}`} style={pressed ? undefined : { color: tint.color }}>{engineName}</span>
        <span className={appearance === "menu" ? "min-w-0 flex-1 truncate" : "hidden max-w-32 truncate sm:inline"}>{label}</span>
        {draining ? (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin motion-reduce:animate-none text-accent" aria-hidden />
        ) : (
          <ChevronDown className={`h-3 w-3 shrink-0 ${pressed ? "" : "text-muted"}`} aria-hidden />
        )}
      </button>
      {!open || onOpenScreen ? null : project ? (
        <ProjectAccountsPanelFrame phone={phone} onClose={close}>
          <ProjectAccountsPanel state={state} store={project.store} snapshot={project.snapshot} phone={phone} onClose={close} />
        </ProjectAccountsPanelFrame>
      ) : <AccountsPanel state={state} onClose={close} placement="header" />}
    </div>
  );
}
