"use client";

import { SpeakButton } from "../feed/SpeakButton";
import { WorkerLimitChip } from "./WorkerLimitChip";

import { CornerDownRight, LoaderCircle, RefreshCw } from "lucide-react";
import type { ReactNode } from "react";

import { Badge } from "@/components/ui/Badge";
import { EngineBadge } from "@/components/EngineMark";
import { NativeSubagentsTrigger } from "@/components/kanban/NativeSubagents";
import { reasoningTierLabel } from "@/components/RuntimePill";
import { engineBadgeFor } from "@/components/utils";
import { modelDisplayName, normalizeClaudeLaunchModel } from "@/lib/agent/models";
import { useSeatLocale } from "@/hooks/useSeatLocale";
import { useLocale, type TFunction } from "@/lib/i18n";
import { ORCHESTRATOR_PROMPT_VERSION, orchestratorMandateStale } from "@/lib/orchestrator/prompt";
import type { FileEntry } from "@/lib/types";

import type { LaunchAccountCatalog } from "@/components/draft/AgentLaunchControls";

import type { IncumbentContext, OrchestratorIncumbent } from "./incumbent";
import { ROTATION_CONTEXT_PERCENT } from "./seatState";
import { SeatReportsChip } from "./SeatReports";
import { SeatTickChip } from "./SeatTickChip";

/**
 * WHO is holding the seat, above the conversation they are holding it with
 * (PRD #976 slice B).
 *
 * The operator could always see WHAT the orchestrator was saying and never who
 * it WAS: which engine, on which model, under which account, and how full its
 * context window had become. All of that already existed — inside
 * `get_orchestrator`, where only an agent could read it. This row is that
 * reading, in the one place the operator is already looking.
 *
 * It is also the only place rotation is offered. The advisory below states the
 * recommendation; the button here performs it, and ONLY when pressed.
 *
 * The seat tick's chip rides the same row (#1681), before Rotate. Whether the
 * Viewer wakes this seat, and how often, is a property OF the seat — so it
 * belongs beside who holds it rather than in a panel of its own, and mounting
 * it here reaches both hosts of this row at once: the dock and the kanban
 * seat's inline header.
 *
 * Where the project's reports go (docs/design/orchestrator-reports.md §5.6)
 * is set on the same row, from its own chip before the tick's: each
 * orchestrator's project picks its own Telegram group.
 */
export function IncumbentHeader({
  project,
  projectName,
  incumbent,
  file,
  catalog,
  predecessorConversationId,
  promptVersion,
  rotating,
  opening,
  onRotate,
  hostControls = null,
  inline = false,
}: {
  /** The canonical project this seat holds. The tick is per project, and the
      chip must never silently target another one. */
  project: string;
  /** The project as the operator reads it, for the tick popover's own head. */
  projectName: string;
  /** The status read, once it has answered. */
  incumbent: OrchestratorIncumbent | null;
  /** The default version the seat's mandate is based on, null for bespoke
      rules. Shown only when it is behind the current default (#1452), the
      same reading `get_orchestrator` gives an agent. */
  promptVersion: number | null;
  /** The seat conversation as the board knows it — engine, model and context
      are on the card already, so the row is populated on the first paint
      instead of waiting out the slower status poll. */
  file: FileEntry | null;
  catalog: LaunchAccountCatalog | null;
  predecessorConversationId: string | null;
  rotating: boolean;
  /** The press landed and the incumbent's own parameters are being read, so the
      draft below opens PREFILLED rather than on the generic defaults. */
  opening: boolean;
  onRotate: () => void;
  /** The host's own control (Stop host, on the kanban seat), drawn after
      Rotate in the same group so the two actions wrap together. */
  hostControls?: ReactNode;
  /** One row inside a header that already names the seat (the kanban seat,
      #1695): no band of its own, and the predecessor link rides the row as its
      glyph rather than as a line under it. */
  inline?: boolean;
}) {
  const { t } = useSeatLocale(project);
  const { engine, model, modelName, effortName, account, context } = incumbentIdentity(t, incumbent, file, catalog);
  const working = Boolean(file && file.activity === "live" && file.proc === "running");

  return (
    <div
      data-orchestrator-incumbent
      /* `incumbent-host` declares the query container the tick's face and the
         predecessor link give way inside (globals.css). It is a CONTAINER
         query and not a media query because the two hosts of this row have
         unrelated widths at the same viewport: the dock is the operator's own
         360–440 px, and the kanban seat is `calc(100% - 32px)` shared with
         four other header children. A viewport breakpoint tuned for one is
         wrong for the other. */
      className={`incumbent-host ${
        inline ? "incumbent-inline flex min-w-0 flex-1 items-center gap-2" : "flex shrink-0 flex-col gap-1 border-b border-border bg-sunken px-3 py-1.5"
      }`}
      aria-label={t("orchPanel.incumbentAria")}
    >
      <div
        data-orchestrator-identity
        className={`flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 ${inline ? "flex-1" : ""}`}
      >
        {engine ? (
          <NativeSubagentsTrigger agent={file} name={engineBadgeFor(engine).label}>
            <EngineBadge engine={engine} className="min-h-5 px-2 py-0.5 text-caption font-semibold leading-none" working={working} />
          </NativeSubagentsTrigger>
        ) : null}
        {model ? (
          /* A product name, so sans (design system §1.1 mono rule) — the tier
             rides with it because «opus» and «opus at high» are one answer to
             «what is this orchestrator». */
          <span
            data-orchestrator-model={model}
            className="min-w-0 shrink truncate text-ui font-semibold text-primary"
            title={effortName ? `${modelName} · ${effortName}` : (modelName ?? model)}
          >
            {modelName}
            {effortName ? <span className="font-normal text-muted"> · {effortName}</span> : null}
          </span>
        ) : (
          <span className="text-ui text-muted">{t("orchPanel.incumbentUnknown")}</span>
        )}
        {account ? (
          <Badge tone="neutral" shrinkable data-orchestrator-account={account} title={t("orchPanel.accountTitle", { account })}>
            <span className="min-w-0 truncate">{account}</span>
          </Badge>
        ) : null}
        <ContextMeter context={context} />
        <WorkerLimitChip project={project} workers={incumbent?.workers} />
        {orchestratorMandateStale(promptVersion) ? (
          <span
            data-orchestrator-mandate-version={String(promptVersion)}
            className="min-w-0 truncate text-caption font-semibold text-warning"
            title={t("orchPanel.mandateStaleTitle", { version: promptVersion, current: ORCHESTRATOR_PROMPT_VERSION })}
          >
            {t("orchPanel.mandateStale", { version: promptVersion, current: ORCHESTRATOR_PROMPT_VERSION })}
          </span>
        ) : null}
        {/* The row's CONTROLS, in one group at its right edge. The group is
            what carries the auto margin and what wraps: with the margin on
            the chip alone, a tight row (the dock at its 360 px floor) sent
            Rotate to a second line by itself while the chip stayed on the
            first — measured at 640 px, `issue1681Evidence.browser.test.tsx`.
            Together they wrap together, and they stay adjacent. Both hosts'
            rows wrap: the kanban seat's used not to, and there the context
            meter and the stale-mandate chip were drawn over this group and
            Stop host. */}
        <span className="ml-auto flex shrink-0 items-center gap-2" data-orchestrator-controls>
          {file ? <SpeakButton scope={file.path} header /> : null}
          <SeatReportsChip project={project} projectName={projectName} />
          <SeatTickChip project={project} projectName={projectName} />
          <RotateSeatButton project={project} opening={opening} disabled={rotating || opening} onRotate={onRotate} />
          {hostControls}
        </span>
      </div>
      {predecessorConversationId ? (
        /* Inline, the link is its GLYPH — the words go on the title and the
           accessible name instead of into the row.

           It is a secondary affordance sharing one non-wrapping row with the
           seat's own identity, and it does not shrink: the identity beside it
           is `flex-basis: 0`, so every pixel the label takes comes off the
           model name and the account badge, which are what this row exists to
           show. Measured on the row production draws — a designated incumbent
           with its effort and its account — the label cost 156 px in English
           and 186 px in Ukrainian, and left the Ukrainian model name at 37 px
           of its 111 px at 1280 px and at 19 px at 1048 px. The dock's row
           wraps, so there the link is a line of its own and costs the identity
           nothing; it keeps its words.

           Inline it also wears the row's button frame, at the row's height and
           centred on it: a bare glyph pinned to the top of the row sat 5 px
           above the bordered buttons beside it and read as a stray icon, not
           as the way back to the predecessor. */
        <a
          href={"#c=" + encodeURIComponent(predecessorConversationId)}
          data-orchestrator-predecessor={predecessorConversationId}
          aria-label={inline ? t("orchPanel.predecessor") : undefined}
          title={inline ? `${t("orchPanel.predecessor")}\n${t("orchPanel.predecessorTitle")}` : t("orchPanel.predecessorTitle")}
          className={`inline-flex min-w-0 items-center gap-1 text-caption text-muted hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${
            inline
              ? "h-6 w-6 shrink-0 justify-center self-center rounded-control border border-border bg-card text-secondary hover:border-accent/45"
              : "self-start"
          }`}
        >
          <CornerDownRight className="h-3 w-3 shrink-0" aria-hidden />
          {inline ? null : <span className="truncate">{t("orchPanel.predecessor")}</span>}
        </a>
      ) : null}
    </div>
  );
}

/** The release behind a launch alias. «opus» is whatever release the installed
    CLI gives it, and a newer CLI gives a newer one, so a seat launched by alias
    is named by the model its own transcript reports. A pinned launch id, or a
    transcript still on another family after a switch, keeps the launch's word. */
function runningRelease(model: string, file: FileEntry | null): string {
  const alias = model.trim().toLowerCase().replace(/\[1m\]$/, "");
  return file?.engine === "claude" && file.model && !/\d/.test(alias) && normalizeClaudeLaunchModel(file.model) === alias ? file.model : model;
}

/** Who holds the seat, as every desktop surface names it: the status read's
    answer, else what the board's own card carries. */
export function incumbentIdentity(t: TFunction, incumbent: OrchestratorIncumbent | null, file: FileEntry | null, catalog: LaunchAccountCatalog | null) {
  const designated = incumbent?.designated ? incumbent : null;
  const engine = designated?.engine ?? (file?.engine === "claude" || file?.engine === "codex" || file?.engine === "antigravity" ? file.engine : null);
  const model = designated?.model ?? file?.model ?? null;
  const effort = designated?.effort ?? null;
  const accountId = designated?.accountId ?? null;
  const account = accountId && (engine === "claude" || engine === "codex" || engine === null)
    ? catalog?.[engine ?? "claude"]?.accounts.find((candidate) => candidate.id === accountId)?.label ?? accountId
    : accountId;
  const context: IncumbentContext | null = designated?.context ?? boardContext(file);
  /* The composer's pill names the model by its catalogue label and the tier by
     the locale's word; the header reads the same two, so one seat is not
     «opus · high» above «Opus 5.5 · High». */
  return {
    engine, model, account, context,
    modelName: model ? modelDisplayName(engine ?? "claude", runningRelease(model, file)) : null,
    effortName: effort ? reasoningTierLabel(t, effort) : null,
  };
}

/** Rotate, in the seat's header row and in its settings. */
export function RotateSeatButton({ project, opening, disabled, onRotate }: { project: string; opening: boolean; disabled: boolean; onRotate: () => void }) {
  const { t } = useSeatLocale(project);
  return (
    <button
      type="button"
      data-orchestrator-rotate
      onClick={onRotate}
      disabled={disabled}
      title={t("orchPanel.rotateTitle")}
      className="inline-flex h-6 shrink-0 items-center gap-1 rounded-control border border-border bg-card px-2 text-caption font-semibold text-secondary hover:border-accent/45 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-60"
    >
      {opening
        ? <LoaderCircle className="h-3 w-3 animate-spin" aria-hidden />
        : <RefreshCw className="h-3 w-3" aria-hidden />}
      {t("orchPanel.rotate")}
    </button>
  );
}

/** The board's own context read, in the status route's shape — what the header
    shows until the slower status poll answers with the server's reading.
    Exported for the phone's seat identity (issue #1347), which reads the same
    fallback so both surfaces show one number for one seat. */
export function boardContext(file: FileEntry | null): IncumbentContext | null {
  const ctx = file?.ctx;
  if (!ctx) return file ? { tokens: null, limit: null, percent: null, estimated: true, basis: "" } : null;
  return {
    tokens: ctx.usedTokens,
    limit: ctx.windowTokens,
    percent: ctx.pct,
    // The usage is provider-reported even when registry capacity is approximate.
    estimated: false,
    basis: "",
  };
}

/**
 * Context fullness, toned by the ROTATION policy rather than by a generic
 * fullness scale: the line that matters for an orchestrator is the one the
 * server would recommend rotating at, so the bar turns amber exactly there.
 *
 * Unconfirmed usage is labelled while the next provider reading is awaited;
 * its tooltip preserves the basis of any CLI estimate.
 *
 * The DESKTOP's meter, and only the desktop's: it fills with what is USED,
 * which is the dock's own reading. The phone fills every meter with what
 * REMAINS (mobile v2 §5), so the seat sheet there renders `MobileMeter`
 * instead — one semantic per surface, stated rather than shared by accident.
 */
export function ContextMeter({ context }: { context: IncumbentContext | null }) {
  const { t } = useLocale();
  if (!context) return null;
  if (context.estimated || context.tokens === null) {
    return <span data-orchestrator-context="unconfirmed" className="text-caption text-muted" title={context.basis || undefined}>{t("orchPanel.ctxUnconfirmed")}</span>;
  }
  const { percent } = context;
  const tone = percent === null || percent < ROTATION_CONTEXT_PERCENT
    ? { text: "text-secondary", bar: "bg-secondary/50" }
    : percent >= 90
      ? { text: "text-danger", bar: "bg-danger" }
      : { text: "text-warning", bar: "bg-warning" };
  const title = [
    percent === null
      ? t("orchPanel.ctxUnknownWindow", { used: context.tokens.toLocaleString("en-US") })
      : t("orchPanel.ctxTitle", {
        percent: String(percent),
        used: context.tokens.toLocaleString("en-US"),
        window: (context.limit ?? 0).toLocaleString("en-US"),
      }),
    context.basis,
  ].filter(Boolean).join("\n");

  return (
    <span
      data-orchestrator-context={percent === null ? "unknown" : String(percent)}
      className="inline-flex shrink-0 items-center gap-1"
      title={title}
      aria-label={percent === null ? t("orchPanel.ctxAriaUnknown") : t("orchPanel.ctxAria", { percent: String(percent) })}
    >
      <span className={`text-caption font-semibold tabular-nums ${tone.text}`}>
        {percent === null ? shortTokens(context.tokens) : `${percent}%`}
      </span>
      {percent === null ? null : (
        <span className="h-1 w-8 overflow-hidden rounded-full bg-border" aria-hidden>
          <span className={`block h-full rounded-full ${tone.bar}`} style={{ width: `${Math.min(100, percent)}%` }} />
        </span>
      )}
    </span>
  );
}

/** 176_000 → «176K», the chip face's own shortening (`PlanChip`). */
function shortTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${millions >= 10 || Number.isInteger(millions) ? Math.round(millions) : Math.round(millions * 10) / 10}M`;
  }
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}K` : `${tokens}`;
}
