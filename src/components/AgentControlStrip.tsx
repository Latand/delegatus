"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { MoreHorizontal, Phone } from "lucide-react";
import { ArrowUpToLine, Check, FoldVertical, Loader2, Play, RotateCw, Square, SquareTerminal } from "@/components/icons";

import { Hint } from "@/components/Hint";
import { AttachTerminalDialog } from "@/components/AttachTerminalDialog";
import { ComposerMenu, type SendMenuAction } from "@/components/ComposerBar";
import { useConversationControl } from "@/hooks/useConversationControl";
import { useIsMobile } from "@/hooks/useIsMobile";
import { refreshRuntime } from "@/hooks/useRuntime";
import { useLocale, type MessageKey, type TFunction } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";

import { humanReceiptReasonKey, mintIdempotencyKey, type RuntimeReceipt } from "@/components/runtime/runtimeModel";
import { turnIsRunning } from "./turnDuration";
import { useAgentCapabilities } from "./useAgentCapabilities";
import type { ConversationTalk } from "./voice/conversationTalk";
import {
  stripHasVisibleControls,
  type Capability,
  type StripCapabilities,
  type StripSurface,
} from "./agentCapabilities";

/** Width faces (design §3). Continuous scheme-node zoom picks these by measured
    pane width, not a media query. */
type StripLayout = "full" | "narrow" | "mini";

/** One icon button honoring a control's capability: enabled, or disabled with a
    tooltip naming why/when (the reason is appended to the aria-label so screen
    readers hear it too — design §4). Hidden controls never reach here. */
function StripButton({
  t,
  cap,
  ariaLabel,
  hint,
  busy,
  onClick,
  children,
  className = "",
  isMobile,
}: {
  t: TFunction;
  cap: Capability;
  ariaLabel: MessageKey;
  hint: MessageKey;
  busy?: boolean;
  onClick: () => void;
  children: React.ReactNode;
  className?: string;
  isMobile: boolean;
}) {
  const disabled = cap.state === "disabled";
  /* An enabled control may still carry an explanatory `note` (e.g. a subagent
     Stop that interrupts the root agent). Both the disabled reason and the
     enabled note ride into the aria-label and the hover hint so the effect is
     never a surprise and screen readers hear it too (§4). */
  const explain = disabled ? t(cap.reason) : cap.state === "enabled" && cap.note ? t(cap.note) : "";
  const label = explain ? `${t(ariaLabel)} — ${explain}` : t(ariaLabel);
  const size = isMobile ? "h-11 w-11" : "p-2";
  return (
    <Hint label={explain || t(hint)}>
      <button
        type="button"
        aria-label={label}
        aria-disabled={disabled || undefined}
        disabled={disabled || busy}
        onClick={onClick}
        className={`inline-flex shrink-0 items-center justify-center gap-1 rounded-control text-muted hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50 ${size} ${className}`}
      >
        {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : children}
      </button>
    </Hint>
  );
}

/** The mode chip — where the message goes (design §2 item 1). The `structured`
    surface renders no chip (issue #390): a structured host is the normal
    conversation shape, so the badge carried no routing information — the
    remaining chips all do. A finished agent's (`dead`) neither: a message
    goes to the same agent and brings it back by itself, and the header
    already says it finished (operator, 2026-12-01). */
function ModeChip({ t, surface }: { t: TFunction; surface: StripSurface }) {
  const face = (() => {
    switch (surface) {
      case "structured":
      case "dead":
        return null;
      case "live-subagent":
        return { icon: <ArrowUpToLine className="h-3 w-3 shrink-0" aria-hidden />, label: t("composer.root"), title: t("composer.titleRelay") };
      case "resume":
        return { icon: <Play className="h-3 w-3 shrink-0" aria-hidden />, label: t("strip.resume"), title: t("composer.titleSpawnResumed") };
      default:
        return { icon: <SquareTerminal className="h-3 w-3 shrink-0" aria-hidden />, label: t("strip.live"), title: t("branch.live") };
    }
  })();
  if (!face) return null;
  return (
    <span
      className="inline-flex min-w-0 items-center gap-1 rounded-control bg-sunken px-1.5 py-1 text-caption font-semibold text-secondary"
      title={face.title}
    >
      {face.icon}
      <span className="truncate">{face.label}</span>
    </span>
  );
}

export interface AgentControlStripViewProps {
  t: TFunction;
  isMobile: boolean;
  caps: StripCapabilities;
  layout: StripLayout;
  compactArmed: boolean;
  stopBusy: boolean;
  compactBusy: boolean;
  /** The compact Re-check control's in-flight state; the container owns it.
      Optional so presentational harnesses can render the strip without it. */
  recheckBusy?: boolean;
  overflowOpen: boolean;
  onStop: () => void;
  onCompact: () => void;
  onRecheck?: () => void;
  onTerminal: () => void;
  onToggleOverflow: () => void;
  status: { kind: "ok" | "info" | "err"; text: string } | null;
}

const visible = (cap: Capability) => cap.state !== "hidden";

/**
 * The strip's status line. Most entries are a finished sentence, decided when
 * the action answered. The interrupt is not: "sent Escape — agent interrupted"
 * asserts something about the TURN, and the card paints that same turn as a
 * running spinner right below. So the interrupt keeps the turn it was aimed at
 * and resolves its wording against the live turn state instead of freezing a
 * claim that the next poll can contradict.
 */
type StripStatus =
  | { kind: "ok" | "info" | "err"; text: string }
  | { kind: "interrupt"; turnStartedAt: number | null };

/**
 * What the interrupt note may truthfully say beside the working spinner. The
 * turn the Escape was aimed at decides, and it decides FIRST:
 *
 *  - the card has moved on to another turn → the note is about a turn the
 *    operator can no longer see, so it retires;
 *  - that same turn is still running → the Escape is on its way, and the card
 *    says exactly that instead of announcing a stop that has not happened;
 *  - that same turn is over → the completed interrupt, as before.
 *
 * Identity, not liveness, is what retires the note — and that makes retirement
 * terminal. Retiring only while the newer turn RAN left the note to come back
 * the moment it ended, telling the operator that a turn nobody interrupted was
 * interrupted, and again after every turn after that.
 */
function resolvedStatus(
  status: StripStatus | null,
  file: Pick<FileEntry, "lastTurn" | "activity">,
  t: TFunction,
): { kind: "ok" | "info" | "err"; text: string } | null {
  if (!status || status.kind !== "interrupt") return status;
  if ((file.lastTurn?.startedAt ?? null) !== status.turnStartedAt) return null;
  return turnIsRunning(file)
    ? { kind: "ok", text: t("composer.escapeSentWaiting") }
    : { kind: "ok", text: t("composer.escapeSent") };
}

/**
 * Operator-facing text for a compact that did not start. Receipt reasons are
 * machine tokens (`busy-turn`, `stale-generation`, …) meant for the durable
 * record, so they go through the same reason→sentence map the composer's
 * receipt chips use; anything unmapped falls back to the generic failure line
 * rather than showing a token to someone reading Ukrainian.
 */
function compactFailureText(
  t: TFunction,
  reason: string | null | undefined,
  error: string | undefined,
  code: string | undefined,
): string {
  const key = humanReceiptReasonKey(reason);
  if (key) return t(key);
  /* A refusal that never became a receipt still has a machine code. The
     capability body's `error` is a server-side English sentence, so the code is
     what gets translated. */
  if (code === "unsupported-capability") return t("receipt.human.unsupportedCapability");
  return error ?? t("composer.failedCompact");
}

/**
 * What the durable compact receipt turned out to be (#1214). The strip's own
 * "sent" line is optimistic by necessity — it is written the moment the journal
 * admits the operation — so the receipt replaces it as soon as the operation
 * terminalizes. The Claude path has two endings of its own, and the operator is
 * told both in words rather than left to guess: `uncertain` means the command
 * was typed and no boundary was ever witnessed, while a `failed`
 * `compact-declined` means the engine answered the command and compacted
 * nothing.
 */
function compactReceiptStatus(
  t: TFunction,
  receipt: RuntimeReceipt | undefined,
): { kind: "ok" | "info" | "err"; text: string } | null {
  if (!receipt) return null;
  if (receipt.status === "delivered") return { kind: "ok", text: t("composer.compactObserved") };
  if (receipt.status === "uncertain") {
    return {
      kind: "info",
      text: humanReceiptReasonKey(receipt.reason)
        ? t(humanReceiptReasonKey(receipt.reason)!)
        : t("receipt.human.compactSentUnobserved"),
    };
  }
  if (receipt.status === "rejected" || receipt.status === "failed") {
    return { kind: "err", text: compactFailureText(t, receipt.reason, undefined, undefined) };
  }
  return null;
}

/**
 * Presentational unified control strip (issue #241). Pure — its control set,
 * disabled-with-tooltip vs. hidden treatment, 44px mobile targets, and busy
 * states are DOM-tested against capability fixtures. Mounted by a pane that
 * has no composer (a review round, a superseded one): where a composer is on
 * screen the same actions sit in its bottom row instead (2026-10-11).
 */
export function AgentControlStripView({
  t,
  isMobile,
  caps,
  layout,
  compactArmed,
  stopBusy,
  compactBusy,
  recheckBusy = false,
  overflowOpen,
  onStop,
  onCompact,
  onRecheck = () => undefined,
  onTerminal,
  onToggleOverflow,
  status,
}: AgentControlStripViewProps) {
  const { controls, surface } = caps;
  /* Owner-critical controls always stay on the face (§3): Stop. The runtime
     control moved into the composer's bottom row as the RuntimePill (issue
     #390). Compact and Terminal fold into the overflow on narrow/mini and on
     the phone. */
  const foldsSecondary = isMobile || layout !== "full";
  const overflowNeeded =
    foldsSecondary && (visible(controls.compact) || visible(controls.terminal));

  const stopBtn = visible(controls.stop) ? (
    <StripButton
      t={t}
      isMobile={isMobile}
      cap={controls.stop}
      ariaLabel="composer.interruptAria"
      hint="composer.interruptTitle"
      busy={stopBusy}
      onClick={onStop}
      className="hover:text-danger"
    >
      <Square className="h-4 w-4" fill="currentColor" aria-hidden />
    </StripButton>
  ) : null;

  /* Re-check (issue #561 item 4): a compact icon standing beside the interrupt
     state, never a wide banner button. It forces a fresh runtime snapshot, so
     it is the one recovery route that stays reachable in every surface state —
     including the blocked ones where Stop itself is disabled. It therefore
     stays on the face at every width instead of folding into the overflow. */
  const recheckBtn = (
    <StripButton
      t={t}
      isMobile={isMobile}
      cap={{ state: "enabled" }}
      ariaLabel="deadHost.recheck"
      hint="strip.recheckHint"
      busy={recheckBusy}
      onClick={onRecheck}
      className="hover:text-accent"
    >
      <RotateCw className="h-4 w-4" aria-hidden />
    </StripButton>
  );

  const compactBtn = visible(controls.compact) ? (
    <StripButton
      t={t}
      isMobile={isMobile}
      cap={controls.compact}
      ariaLabel="composer.compactAria"
      hint={compactArmed ? "composer.compactConfirmTitle" : "composer.compactTitle"}
      busy={compactBusy}
      onClick={onCompact}
      className={compactArmed ? "bg-info/10 text-info" : "hover:text-info"}
    >
      {compactArmed ? (
        <>
          <Check className="h-4 w-4" aria-hidden />
          <span className="text-[10.5px] font-bold">{t("composer.compactConfirm")}</span>
        </>
      ) : (
        <FoldVertical className="h-4 w-4" aria-hidden />
      )}
    </StripButton>
  ) : null;

  const terminalBtn = visible(controls.terminal) ? (
    <StripButton
      t={t}
      isMobile={isMobile}
      cap={controls.terminal}
      ariaLabel="attach.copyTerminalCommand"
      hint="attach.copyTerminalCommandHint"
      onClick={onTerminal}
      className="hover:text-accent"
    >
      <SquareTerminal className="h-4 w-4" aria-hidden />
    </StripButton>
  ) : null;

  return (
    <div
      data-agent-control-strip
      data-strip-surface={surface}
      data-strip-layout={layout}
      className="flex shrink-0 flex-col gap-1 border-t border-border bg-card px-2.5 py-1.5"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <ModeChip t={t} surface={surface} />
        {stopBtn}
        {recheckBtn}
        {/* Secondary controls: inline on the full desktop face, folded otherwise. */}
        {foldsSecondary ? null : compactBtn}
        {foldsSecondary ? null : terminalBtn}
        {overflowNeeded ? (
          <Hint label={t("strip.moreActions")}>
            <button
              type="button"
              aria-expanded={overflowOpen}
              aria-label={t("strip.moreActions")}
              onClick={onToggleOverflow}
              className={`inline-flex shrink-0 items-center justify-center rounded-control text-muted hover:bg-sunken hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${
                isMobile ? "h-11 w-11" : "p-2"
              }`}
            >
              <MoreHorizontal className="h-4 w-4" aria-hidden />
            </button>
          </Hint>
        ) : null}
      </div>
      {overflowNeeded && overflowOpen ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {compactBtn}
          {terminalBtn}
        </div>
      ) : null}
      {status ? (
        <span
          role="status"
          aria-live={status.kind === "err" ? "assertive" : "polite"}
          className={`truncate text-caption font-semibold ${status.kind === "ok" ? "text-success" : status.kind === "info" ? "text-warning" : "text-danger"}`}
        >
          {status.text}
        </span>
      ) : null}
    </div>
  );
}

/**
 * What the strip's actions are, apart from the strip that draws them.
 *
 * Mobile v2 lane 3 (docs/design/mobile-v2/README.md §4.2, §8 row 3): on the
 * phone the strip itself does not render — every one of its controls is a
 * labelled row in the conversation's `⋯` menu, because an icon-only control
 * has no touch route to its meaning (2026-08 audit finding 18). So the
 * capability matrix, the busy flags, the status line and the four actions live
 * here, and both the desktop strip and `MobileConversationMenu` read the same
 * hook. Neither surface owns a second copy of what Stop, Compact, Re-check or
 * Copy terminal command do.
 */
export interface AgentControlActions {
  caps: StripCapabilities;
  /** True when no control applies at all: the strip renders nothing. */
  empty: boolean;
  compactArmed: boolean;
  stopBusy: boolean;
  compactBusy: boolean;
  recheckBusy: boolean;
  /** The host itself says a turn runs, whatever the board has seen of it. */
  turnRunning: boolean;
  status: { kind: "ok" | "info" | "err"; text: string } | null;
  stop: () => void;
  /** Desktop arms first, then compacts; the phone acts on the tap it names
      (README §2 rule 9, Q4), so it passes `{ immediate: true }`. */
  compact: (options?: { immediate?: boolean }) => void;
  recheck: () => void;
  terminal: () => void;
  /** The attach dialog the terminal action falls back to; the host renders it. */
  attachOpen: boolean;
  closeAttach: () => void;
}

export function useAgentControlActions(file: FileEntry): AgentControlActions {
  return useAgentControlActionsWith(file, useAgentCapabilities(file));
}

/** The same actions over a capability read the caller already holds — the
    composer's, so its controls and its Send never tell two host stories. */
export function useAgentControlActionsWith(
  file: FileEntry,
  { caps, structuredSession }: Pick<ReturnType<typeof useAgentCapabilities>, "caps" | "structuredSession">,
): AgentControlActions {
  const { t } = useLocale();

  const interrupt = useConversationControl(caps.surface === "structured-subagent" && structuredSession
    ? { conversationId: structuredSession.session.conversationId }
    : { ...(file.conversationId ? { conversationId: file.conversationId } : {}), path: file.path }, "interrupt");
  const stopBusy = interrupt.busy;
  const interruptTurn = useRef<number | null>(null);
  const [interruptNoteActive, setInterruptNoteActive] = useState(false);
  const [compactBusy, setCompactBusy] = useState(false);
  const [recheckBusy, setRecheckBusy] = useState(false);
  const [compactArmed, setCompactArmed] = useState(false);
  /** The durable operation a confirmed compact gesture owns until it lands. */
  const compactOperationRef = useRef<string | null>(null);
  /** The admitted compact operation whose durable receipt the strip is still
      waiting on, so its real outcome replaces the optimistic line (#1214). */
  const [compactWatch, setCompactWatch] = useState<string | null>(null);
  const [attachOpen, setAttachOpen] = useState(false);
  const [status, setStatus] = useState<StripStatus | null>(null);

  /** Every action starts from a clean line — including a settled compaction
      outcome, which would otherwise sit on the status line forever and hide the
      note the NEXT action wants to show (#1214). */
  const clearStatus = () => {
    setInterruptNoteActive(false);
    setStatus(null);
    setCompactWatch(null);
  };

  /* One click, one command (operator request): the terminal button copies the
     COMPLETE resume command (cd + env + CLI) straight to the clipboard and
     confirms via the strip's own status toast — no dialog hop. The dialog
     remains the fallback for any fetch/clipboard failure. */
  const copyAttachCommand = async () => {
    clearStatus();
    try {
      const response = await fetch(`/api/attach-command?path=${encodeURIComponent(file.path)}`);
      const body = (await response.json()) as { fullCommand?: string; error?: string };
      if (response.ok && body.fullCommand) {
        const { copyText } = await import("@/components/feed/CopyButton");
        if (await copyText(body.fullCommand)) {
          setStatus({ kind: "ok", text: t("attach.copiedFull") });
          return;
        }
      }
    } catch {
      /* fall through to the dialog */
    }
    setAttachOpen(true);
  };

  useEffect(() => {
    if (!compactArmed) return;
    const id = window.setTimeout(() => setCompactArmed(false), 4000);
    return () => window.clearTimeout(id);
  }, [compactArmed]);

  /* A claude-broker host has no compact subtype in its transport, so its
     compaction is a typed `/compact` whose completion the Viewer can only
     witness in the transcript (#1214). The strip's wording follows. */
  const claudeCompact = structuredSession?.session.hostKind === "claude-broker";
  const compactOutcome = compactReceiptStatus(
    t,
    compactWatch
      ? structuredSession?.receipts.find((receipt) =>
          receipt.kind === "compact" && receipt.operationId === compactWatch)
      : undefined,
  );

  const stop = async () => {
    if (stopBusy) return;
    clearStatus();
    interruptTurn.current = file.lastTurn?.startedAt ?? null;
    setInterruptNoteActive(true);
    await interrupt.run();
  };


  const recheck = async () => {
    if (recheckBusy) return;
    setRecheckBusy(true);
    clearStatus();
    try {
      const ok = await refreshRuntime();
      if (!ok) setStatus({ kind: "err", text: t("deadHost.recheckFailed") });
    } finally {
      setRecheckBusy(false);
    }
  };

  const compact = async (options?: { immediate?: boolean }) => {
    if (!compactArmed && !options?.immediate) {
      setCompactArmed(true);
      return;
    }
    setCompactArmed(false);
    if (compactBusy) return;
    setCompactBusy(true);
    clearStatus();
    /* #862: one durable operation per confirmed gesture. On a structured host
       this admits a real compaction, so a retry after a timeout or a failed
       response must replay that same operation — the id is only released once
       the request is known to have landed. `mintIdempotencyKey` is used for the
       same reason the composer does: `crypto.randomUUID` needs a secure
       context, and LAN http access gets the fallback. */
    const operationId = compactOperationRef.current ?? mintIdempotencyKey();
    compactOperationRef.current = operationId;
    try {
      const response = await fetch("/api/conversation-host", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "compact", path: file.path, operationId }),
      });
      const body = (await response.json()) as {
        ok?: boolean;
        error?: string;
        code?: string;
        receipt?: { status?: string; reason?: string | null };
      };
      /* A structured control answers 202 `ok` for an admitted receipt AND for
         one the journal refused, so the receipt — not the HTTP status — decides
         what the operator is told. Announcing a compaction that was rejected
         (a live turn is the ordinary case) would leave them waiting for a band
         that never arrives. */
      const settled = body.receipt?.status === "rejected" || body.receipt?.status === "failed";
      const accepted = response.ok && Boolean(body.ok) && !settled;
      /* The gesture's operation is released as soon as the journal reaches a
         verdict, refusal included. Idempotency replays a stored receipt for the
         same key forever, so holding the id past a rejection would answer every
         later click with that same stale refusal — the button would never
         compact this conversation again. It is held only while the outcome is
         genuinely unknown: a transport failure, or a throw below. */
      if (accepted || settled) compactOperationRef.current = null;
      setCompactWatch(accepted ? operationId : null);
      setStatus(accepted
        /* The Claude path reaches compaction by typing `/compact` into the
           conversation, so the admitted line promises a sent command and
           nothing more; the durable receipt says how it ended. */
        ? { kind: "ok", text: t(claudeCompact ? "composer.compactSentClaude" : "composer.compactSent") }
        : { kind: "err", text: compactFailureText(t, body.receipt?.reason, body.error, body.code) });
    } catch {
      setStatus({ kind: "err", text: t("common.serverUnavailable") });
    } finally {
      setCompactBusy(false);
    }
  };

  return {
    caps,
    empty: !stripHasVisibleControls(caps),
    compactArmed,
    stopBusy,
    compactBusy,
    recheckBusy,
    turnRunning: structuredSession?.session.turn === "running",
    status: interruptNoteActive
      ? interrupt.outcome === "done"
        ? resolvedStatus({ kind: "interrupt", turnStartedAt: interruptTurn.current }, file, t)
        : interrupt.outcome === "failed"
          ? { kind: "err", text: interrupt.error ?? t("composer.failedInterrupt") }
          : { kind: "info", text: t(interrupt.outcome === "unknown" ? "task.controlUnknown" : "task.interruptPending") }
      : compactOutcome ?? resolvedStatus(status, file, t),
    stop: () => void stop(),
    compact: (options) => void compact(options),
    recheck: () => void recheck(),
    terminal: () => void copyAttachCommand(),
    attachOpen,
    closeAttach: () => setAttachOpen(false),
  };
}

/** What the mode chip says, for the surfaces whose routing it names. */
function modeWord(t: TFunction, surface: StripSurface): string | null {
  switch (surface) {
    case "structured":
    case "dead":
      return null;
    case "live-subagent":
      return t("composer.root");
    case "resume":
      return t("strip.resume");
    default:
      return t("strip.live");
  }
}

/**
 * Stop, beside Send (operator, 2026-10-11: the third round's variant 2, and
 * a separate button rather than Send turning into Stop): there only while the
 * agent works, so Send stays Send and a message typed meanwhile queues behind
 * the turn. The strip's own Stop rules apply: hidden where the surface has no
 * Stop, disabled with its reason where it has one it cannot use. No menu
 * repeats it (operator, 2026-12-22).
 */
export function AgentInterruptButton({ actions, working }: { actions: AgentControlActions; working: boolean }) {
  const { t } = useLocale();
  const phone = useIsMobile();
  const cap = actions.caps.controls.stop;
  /* The phone's Stop follows its bar: a working turn can be stopped there also
     before the host that runs it is resolved, through this same route. */
  if (!working || (!phone && !visible(cap))) return null;
  const disabled = cap.state === "disabled";
  const explain = disabled ? t(cap.reason) : cap.state === "enabled" && cap.note ? t(cap.note) : "";
  return (
    <Hint label={explain || `${t("composer.interrupt")} · Esc`} align="right">
      <button
        type="button"
        data-composer-interrupt
        aria-label={explain ? `${t("composer.interruptAria")} — ${explain}` : t("composer.interruptAria")}
        aria-disabled={disabled || undefined}
        disabled={disabled || actions.stopBusy}
        onClick={actions.stop}
        className="fld-stop"
      >
        {actions.stopBusy ? <Loader2 className="animate-spin" aria-hidden /> : <Square fill="currentColor" aria-hidden />}
        {phone ? null : <span>{t("composer.stop")}</span>}
      </button>
    </Hint>
  );
}

/**
 * «⋯ More actions» at the end of the composer's bottom row: Talk,
 * Compact, Re-check and the terminal command, each a labelled row
 * (operator, 2026-10-11, answer 4a), and then the other ways to send. The mode the strip's chip named rides in
 * the menu's heading, where it still says where a message goes.
 */
export function AgentMoreMenu({ actions, talk = null, delivery = [] }: {
  /** Absent where the agent's own actions have another place (the phone's ⋯). */
  actions: AgentControlActions | null;
  /** Talking to the agent by voice, or why this one cannot. */
  talk?: ConversationTalk | null;
  /** The other ways to send the draft, after the agent's own actions. */
  delivery?: readonly SendMenuAction[];
}) {
  const { t } = useLocale();
  const mode = actions ? modeWord(t, actions.caps.surface) : null;
  const controls = actions?.caps.controls;
  const items: SendMenuAction[] = !actions || !controls || actions.empty ? [] : [
    ...(talk ? [{ id: "talk", icon: Phone, label: talk.label, description: talk.reason, disabled: Boolean(talk.reason), onSelect: talk.start }] : []),
    ...(visible(controls.compact) ? [{
      id: "compact",
      icon: FoldVertical,
      label: t("mobile2.chat.menuCompact"),
      description: controls.compact.state === "disabled" ? t(controls.compact.reason) : "/compact",
      disabled: controls.compact.state === "disabled" || actions.compactBusy,
      onSelect: () => actions.compact({ immediate: true }),
    }] : []),
    { id: "recheck", icon: RotateCw, label: t("mobile2.chat.menuRecheck"), disabled: actions.recheckBusy, onSelect: actions.recheck },
    ...(visible(controls.terminal) ? [{
      id: "terminal",
      icon: SquareTerminal,
      label: t("attach.copyTerminalCommand"),
      description: controls.terminal.state === "disabled" ? t(controls.terminal.reason) : t("attach.copyTerminalCommandHint"),
      disabled: controls.terminal.state === "disabled",
      onSelect: actions.terminal,
    }] : []),
  ];
  return (
    <FieldMenu
      label={items.length ? (mode ? `${t("strip.moreActions")} · ${mode}` : t("strip.moreActions")) : t("composer.sendMenuTitle")}
      busy={Boolean(actions?.compactBusy || actions?.recheckBusy)}
      actions={[...items, ...delivery.map((action) => (items.length ? { ...action, group: t("composer.sendMenuTitle") } : action))]}
    />
  );
}

/** «⋯» in the field's row of tools and the menu it opens. */
function FieldMenu({ label, actions, busy = false }: { label: string; actions: SendMenuAction[]; busy?: boolean }) {
  const { t } = useLocale();
  const anchor = useRef<HTMLButtonElement>(null);
  /* Where the menu opens and the document it opens in, read once on the
     click: a docked or floating composer can live in another window. */
  const [position, setPosition] = useState<{ bottom: number; right: number; owner: Document } | null>(null);
  const toggle = () => {
    const rect = anchor.current?.getBoundingClientRect();
    const view = anchor.current?.ownerDocument.defaultView;
    if (!rect || !view) return;
    setPosition((open) => open ? null : {
      bottom: Math.max(8, view.innerHeight - rect.top + 6),
      right: Math.max(8, view.innerWidth - rect.right),
      owner: view.document,
    });
  };
  if (!actions.length) return null;
  return (
    <>
      <Hint label={t("strip.moreActions")} align="right">
        <button
          ref={anchor}
          type="button"
          data-composer-more-actions
          aria-label={t("strip.moreActions")}
          aria-haspopup="menu"
          aria-expanded={position !== null}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={toggle}
          className="fld-icon"
        >
          {busy ? <Loader2 className="animate-spin" aria-hidden /> : <MoreHorizontal aria-hidden />}
        </button>
      </Hint>
      {position ? (
        <ComposerMenu
          label={label}
          actions={actions}
          onClose={() => setPosition(null)}
          position={position}
          owner={position.owner}
          testId="composer-more-actions-menu"
        />
      ) : null}
    </>
  );
}

/** The line an agent action answers on, under the composer's field. */
export function AgentControlStatus({ status }: { status: AgentControlActions["status"] }) {
  if (!status) return null;
  return (
    <span
      role="status"
      data-agent-control-status={status.kind}
      aria-live={status.kind === "err" ? "assertive" : "polite"}
      className={`truncate text-caption font-semibold ${status.kind === "ok" ? "text-success" : status.kind === "info" ? "text-warning" : "text-danger"}`}
    >
      {status.text}
    </span>
  );
}

/**
 * Container: computes the capability matrix for this conversation and wires
 * the stop/compact/attach actions. The header keeps only identity + status;
 * the runtime control lives in the composer's RuntimePill (issue #390).
 *
 * On the phone it renders NOTHING: the same actions are rows in the
 * conversation menu (mobile v2 lane 3). The hook above is the shared owner.
 */
export function AgentControlStrip({ file }: { file: FileEntry }) {
  const { t } = useLocale();
  const isMobile = useIsMobile();
  const actions = useAgentControlActions(file);
  const observerRef = useRef<ResizeObserver | null>(null);
  const [layout, setLayout] = useState<StripLayout>("full");
  const [overflowOpen, setOverflowOpen] = useState(false);
  /* Width is the collapse trigger (§3) — scheme nodes vary continuously with
     zoom, so a ResizeObserver on the strip beats any media query. A callback
     ref (not a mount-once effect) attaches it, because the strip root can mount
     LATE: an unresolved/gated surface renders nothing at first and the observed
     div only appears once host evidence arrives (#257). */
  const rootRef = useCallback((el: HTMLDivElement | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 999;
      setLayout(width >= 430 ? "full" : width >= 300 ? "narrow" : "mini");
    });
    observer.observe(el);
    observerRef.current = observer;
  }, []);
  if (isMobile || actions.empty) return null;
  return (
    <div ref={rootRef}>
      <AgentControlStripView
        t={t}
        isMobile={false}
        caps={actions.caps}
        layout={layout}
        compactArmed={actions.compactArmed}
        stopBusy={actions.stopBusy}
        compactBusy={actions.compactBusy}
        recheckBusy={actions.recheckBusy}
        overflowOpen={overflowOpen}
        onStop={actions.stop}
        onCompact={() => actions.compact()}
        onRecheck={actions.recheck}
        onTerminal={actions.terminal}
        onToggleOverflow={() => setOverflowOpen((open) => !open)}
        status={actions.status}
      />
      {actions.attachOpen ? <AttachTerminalDialog file={file} onClose={actions.closeAttach} /> : null}
    </div>
  );
}
