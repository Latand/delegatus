"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import type { CSSProperties, ReactNode } from "react";

import { ChevronDown, Loader2, Mic, Play, Square, X } from "@/components/icons";
import type { LucideIcon } from "lucide-react";
import { scrolledByHand, useAutosizePinned } from "@/hooks/useAutosizePinned";
import { useIsMobile } from "@/hooks/useIsMobile";
import { COMPOSER_FIELD_RESIZE_EVENT, watchComposerFocus } from "@/lib/composerFocus";
import { composeLiveField } from "@/lib/composerLiveOverlay";
import { useLocale } from "@/lib/i18n";
import { watchTypingLatency } from "@/lib/typingLatencyBeacon";
import type { UseComposerReturn } from "@/hooks/useComposer";
import { prewarmLiveToken } from "@/hooks/useDictation";
import { useMicPermissionHint } from "@/hooks/useMicPermissionHint";

import { recallHistory } from "./composerHistory";
import { Hint } from "./Hint";
import { ImagePickerButton, ImagePreviewStrip } from "./imageAttachments";
import { MicButtonView } from "./MicButton";
import { Z } from "@/components/layers";

/**
 * The composer's field. It owns the text it shows: the draft lives in the
 * composer's ref and this component subscribes to it, so a keystroke renders
 * this one element instead of the bar and the pane composer around it.
 *
 * The callback ref keeps `inputRef` current and re-attaches the IME mirror when
 * the field remounts — which it does whenever the bar moves between the card and
 * the floating PiP document. Realtime dictation overlays its in-flight
 * transcript on the draft here, and the grow-and-pin measurement runs beside
 * the text it measures. The draft before that transcript stays editable
 * (`setFieldText` maps the edited value back to the draft).
 */
function ComposerTextarea({ composer, ...props }: Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "defaultValue" | "ref"> & { composer: UseComposerReturn }) {
  const { subscribeText, getText, attachInput, autosize, dictation } = composer;
  const draft = useSyncExternalStore(subscribeText, getText, getText);
  const value = composeLiveField(draft, dictation.liveText);
  const fieldRef = useRef<HTMLTextAreaElement | null>(null);
  const liveShown = useRef(false);
  const focusWatch = useRef<{ document: Document; stop: () => void } | null>(null);
  const attach = useCallback((el: HTMLTextAreaElement | null) => {
    fieldRef.current = el;
    attachInput(el);
    /* The focus watch follows the document the field is in: a bar portalled
       into the floating PiP window remounts its field there. */
    const document = el?.ownerDocument ?? null;
    if (focusWatch.current?.document === document) return;
    focusWatch.current?.stop();
    focusWatch.current = document ? { document, stop: watchComposerFocus(document) } : null;
  }, [attachInput]);
  // Native input already set the live value. Rewriting its default text on
  // every key also mutates its child node and invalidates layout observers.
  // History, restored drafts and dictation still synchronize before paint.
  useLayoutEffect(() => {
    const el = fieldRef.current;
    const live = Boolean(dictation.liveText) || liveShown.current;
    liveShown.current = Boolean(dictation.liveText);
    if (!el || el.value === value) return;
    // Unfinished dictated words change while the operator may be editing the
    // draft in front of them: a caret inside the text both values share stays put.
    const keep = live && el.ownerDocument.activeElement === el
      && Math.max(el.selectionStart, el.selectionEnd) <= sharedPrefix(el.value, value)
      ? [el.selectionStart, el.selectionEnd, el.selectionDirection] as const : null;
    // Writing the value may scroll the field; a place read back by hand stays.
    const top = live && scrolledByHand(el) ? el.scrollTop : null;
    el.value = value;
    if (keep) el.setSelectionRange(...keep);
    if (top !== null) el.scrollTop = top;
  }, [value, dictation.liveText, autosize.field]);
  useLayoutEffect(() => {
    const el = fieldRef.current;
    const view = el?.ownerDocument.defaultView;
    if (!el || !view?.ResizeObserver) return;
    const observer = new view.ResizeObserver(() => {
      el.dispatchEvent(new view.Event(COMPOSER_FIELD_RESIZE_EVENT, { bubbles: true }));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [autosize.field]);
  useAutosizePinned(fieldRef, value, autosize);
  return <textarea ref={attach} data-composer-field="" {...props} />;
}
function sharedPrefix(a: string, b: string): number {
  let at = 0;
  while (at < a.length && at < b.length && a[at] === b[at]) at++;
  return at;
}

export interface SendMenuAction {
  id: string;
  label: string;
  description?: string;
  disabled?: boolean;
  tone?: "ok";
  /** The row's glyph; an action without one shows the menu's play mark. */
  icon?: LucideIcon;
  /** A setting rather than an action: rendered as a checkbox item, and choosing
      it leaves the menu open so the new state can be read. */
  checked?: boolean;
  onSelect: () => void;
}

/**
 * The phone's ONE inline control (docs/design/mobile-v2/README.md §2 rule 8):
 * the composer box's send slot. There is no status row and no live-tail pill
 * under it any more — the slot itself says what the one thing to do now is.
 *
 *  - `send`    the ordinary submit;
 *  - `stop`    the agent is working and the operator has typed nothing, so the
 *              useful action is stopping it — the first keystroke flips the
 *              slot back to `send` and the message queues behind the turn;
 *  - `queue`   the runtime is offline: the text is taken and delivered on
 *              reconnect, and the slot says so instead of pretending it sent.
 *
 * A conversation whose host has gone gets the ordinary `send`: the message is
 * what brings the agent back, so the slot offers no separate restart
 * (operator, 2026-12-01).
 */
export type ComposerSlotKind = "send" | "stop" | "queue";

export interface ComposerSendSlot {
  kind: ComposerSlotKind;
  /** Accessible name of the slot in its current kind. */
  label: string;
  /** Visible on the wide kind (`queue`); the icon kinds stay square. */
  text?: string;
  /** Runs the non-send kinds. `send` and `queue` submit the form instead. */
  onAct?: () => void;
  busy?: boolean;
}

/**
 * Which kind the slot takes.
 *
 * A runtime bus that is down cannot admit anything, so the queue is the honest
 * word for what happens to the draft. Below that, a running turn with an empty
 * draft is the Stop case, and everything else is an ordinary send — a host
 * that has gone included, because the send itself raises it again.
 */
export function composerSlotKind({ offline, working, hasDraft }: {
  offline: boolean;
  working: boolean;
  hasDraft: boolean;
}): ComposerSlotKind {
  if (offline) return "queue";
  if (working && !hasDraft) return "stop";
  return "send";
}

/** Room, in px, that the open receipts list keeps under its first card's
    controls: the card's own padding and a sliver of what follows it, so the
    controls do not sit on the list's closing edge. The list reports its first
    card's space with this added, and the region does not scroll for it. */
export const RECEIPTS_FIRST_ROW_CLOSING = 11;

/** What the phone's list keeps under its first card's controls: the card's own
    4 px gap before its message. The phone's box is the 38dvh cap and its region
    holds the queue's header line and the staged tile beside the list; with the
    full closing the three floors together run 7 px past a 390 x 844 region, and
    the list's closing frame, with it the card's continuation, falls outside the
    region. The list's own frame then ends under the controls, inside the region,
    and it takes the rest of the room the grid has. */
export const RECEIPTS_FIRST_ROW_CLOSING_PHONE = 4;

/** Height, in px, of a queue panel that shows its header and its first row's
    controls whole: the header line (26), the row's top padding (6) and the
    row of controls (22), with a pixel to spare. */
const QUEUE_CONTROLS_WHOLE = 56;

export interface ComposerBarProps {
  composer: UseComposerReturn;
  placeholder: string;
  textareaAriaLabel: string;
  imageAriaLabel: string;
  /** The left side of the bottom row: the mode/target chip and any adjacent
      controls (interrupt/compact on a live pane, a plain label on a draft).
      On the phone this is the FIRST cell of the composer box's tools row —
      the model/reasoning chip inside the box, not a row beneath it (§2 rule 8). */
  leftSlot: ReactNode;
  /** What the phone's send slot is right now (§2 rule 8). Absent, or on the
      desktop, the slot is the ordinary send button it has always been. */
  sendSlot?: ComposerSendSlot | null;
  /** Send-button accessible label, one for each dictation state. */
  sendLabelIdle: string;
  sendLabelRecording: string;
  /** Tooltip while recording (the pane composer explains stop-and-send). */
  sendTitleRecording?: string;
  /** Idle-state send-button appearance: the pane composer paints itself with
      the accent classes, the draft with an inline engine tint. */
  sendIdleClassName: string;
  sendIdleStyle?: CSSProperties;
  sendMenuLabel?: string;
  sendMenuActions?: SendMenuAction[];
  /** The phone composer moves the image picker behind the leftSlot toggle;
      this hides the inline one so the picker exists only once. */
  showImage?: boolean;
  /** Overrides both the inline picker and the paste/drop target — the task
      composer routes attachments to its durable, upload-on-add store instead of
      the in-memory `useImageAttachments`. When set, the in-memory preview strip
      is suppressed (the caller renders its own from staged refs).

      It receives EVERY file the operator hands over, images or not, so whatever
      is on the other end owes each one an answer: staged, or refused by name.
      The name says `files` for that reason — it was `onImageFiles`, and the
      task composer behind it went on screening for images alone and losing the
      rest (#1224). Both sides now screen through `@/lib/attachmentIntake`. */
  onAttachFiles?: (files: File[]) => void;
  imageDisabled?: boolean;
  imageDisabledReason?: string;
  /** When set, Send is disabled with this tooltip and no submit is attempted.
      Reserved for a surface with nowhere to send at all — never for a host that
      is only stopped, which the send path raises on its way to delivering.
      The reason also renders as inline status text (issue #499): a phone has
      no hover, so a tooltip-only explanation leaves the blocked action mute. */
  sendDisabledReason?: string;
  sendBlockOnMessage?: boolean;
  /** Recovery route for a blocked Send (issue #499): rendered as a Re-check
      action beside the inline reason (e.g. force a runtime snapshot refresh
      while the host is unresolved/offline). */
  onSendBlockedRecover?: () => void;
  /** The recovery action's words, when it is not Re-check — the launch
      preflight's «Sign in to Claude first» (#2170). */
  sendBlockedRecoverLabel?: string;
  /** A caller-owned immutable generation can supply the payload while the
      editable textarea and image tray are empty. */
  sendPayloadAvailable?: boolean;
  /** Durable runtime receipt chips for the last sends on this target (issue
      #25). A delivery that failed or has no answer yet, with the controls that
      settle it — so they live in the accessory region with the rest of what a
      send produced, above the input rather than under it (#1629). Absent while
      the runtime bus is off, so the composer is unchanged on the
      landing-disabled path. */
  receipts?: ReactNode;
  /** Sends still waiting for their answer, newest last — the caller's own row
      list (#561). Rendered in the accessory region beside the receipts, which
      are the same thing one state later. */
  deliveries?: ReactNode;
  /** Previously submitted messages, newest first — queued ones ahead of sent
      ones (issue #561). ArrowUp/ArrowDown recall them while the composer is
      empty; absent (the default) leaves the arrows as plain caret movement. */
  history?: readonly string[];
  voiceControl?: ReactNode;
  voicePanel?: ReactNode;
  /** Codex's own queue, above the composer (#1629). Rendered here rather than
      by the card, so it sits with the field that fills it and moves with the
      composer into a floating window. */
  queuePanel?: ReactNode;
  /** The composer's form is a bounded box that scrolls its own content, so the
      input unit pins to its bottom edge and stays visible whatever else the
      composer gained (#1629). A bar rendered in a box with no budget of its own
      — a floating call window, a task form — passes nothing: there is nothing
      to pin against, and `sticky` would otherwise catch on whatever page
      scroller is above it. */
  pinInput?: boolean;
  /**
   * Alt+Enter, when this surface has a second submission (#1629).
   *
   * Enter keeps its meaning — an ordinary send, which for Codex interrupts the
   * running turn — and this is the one beside it. A surface without a second
   * submission passes nothing and the chord does nothing, so the default is
   * never quietly changed for a card that has no queue.
   */
  onAlternateSubmit?: () => void;
  /** Ctrl/⌘+Shift+Enter: «ask in parallel» on an orchestrator seat's own
      conversation (docs/design/ghost-seat.md §6.6). Absent everywhere else,
      where the chord does nothing. */
  onParallelSubmit?: () => void;
  /** The glyph of the idle send control; `Play` when absent. */
  sendIcon?: LucideIcon;
  /** The right end of the desktop's bottom row (operator, 2026-10-11): the
      undelivered chip, the own-message navigator and «⋯ More actions» — so
      nothing is drawn above the input field. The phone has no bottom row and
      ignores it. */
  rowControls?: ReactNode;
  /** The receipts draw nothing in the region right now (the undelivered
      list waiting behind its chip, 2026-10-11): they stay mounted, and the
      region takes no room for them. */
  receiptsHidden?: boolean;
  /** While the receipts list is open, the height (px) its first row needs to
      be whole; the region keeps that much for it and the other surfaces yield
      first. Null leaves the equal shares of the region as they are. */
  receiptsMinHeight?: number | null;
  /** The desktop's Stop, its own button beside Send (operator, 2026-10-11):
      there while the agent works, so Send stays Send and a message typed
      meanwhile still queues behind the turn. The phone's send slot is its
      Stop already and ignores it. */
  stopControl?: ReactNode;
  /** The phone's one row above its composer box: the undelivered chip and the
      own-message navigator. Part of the pinned input unit, so it stays with
      the field. The desktop ignores it. */
  statusLine?: ReactNode;
  /** `context` paints the input box as an injection target (dashed info
      border). Colour and border only, so a mode flip never moves geometry. */
  mode?: "context";
}

const NO_HISTORY: readonly string[] = [];

/** The composer's menu of actions, rendered above the control that opened it:
    Send's own menu, and the agent's «⋯ More actions» in the bottom row. */
export function ComposerMenu({ label, actions, onClose, position, owner, testId = "composer-send-menu" }: {
  label: string;
  actions: SendMenuAction[];
  onClose: () => void;
  position: { bottom: number; right: number };
  owner: Document;
  testId?: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const away = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) onClose();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("pointerdown", away);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", away);
      window.removeEventListener("keydown", key);
    };
  }, [onClose]);

  /* THE MENU IS THE COMPOSER'S, NOT THE BOX'S. The composer's own box is
     bounded and scrolls its own content (#1629), and an in-flow absolute menu
     is clipped by exactly that: in a 600 x 500 card it opened taller than the
     box and lost its head above the top edge, with no scroll that could reveal
     it — the menu is anchored to an input pinned to the bottom, so scrolling
     the box moves the two together. It renders through a portal with fixed
     positioning instead, the same way the account menu escapes a card header
     that clips (`AccountBadge`), into the document the bar is actually in —
     which in a floating call window is not this one. The first action takes
     focus, because a portal leaves the tab order behind at the trigger. */
  useEffect(() => {
    rootRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus();
  }, []);

  return createPortal(
    <div
      ref={rootRef}
      role="menu"
      aria-label={label}
      data-testid={testId}
      /* BOUNDED, BECAUSE IT GROWS UPWARD. The menu is anchored by its bottom
         edge, so each action added pushes its head further toward the top of
         the viewport — with the injection action (#1560) a Codex conversation
         can offer four. Past the edge there is no scroll that could reveal the
         first item, which is the same way this menu was clipped before it
         became a portal. The ceiling is the space actually above the anchor,
         so the list scrolls instead of running off. */
      style={{
        bottom: position.bottom,
        right: position.right,
        maxHeight: `calc(100dvh - ${position.bottom}px - 16px)`,
      }}
      className={`fixed ${Z.popover} w-[220px] overflow-y-auto rounded-surface border border-border bg-raised p-1.5 shadow-2`}
    >
      {/* Menu group-label: sentence-case label recipe (design doc §3.6). */}
      <div className="px-2 pb-1 pt-1.5 text-label font-semibold text-secondary">
        {label}
      </div>
      {actions.map((action) => (
        <button
          key={action.id}
          type="button"
          role={action.checked === undefined ? "menuitem" : "menuitemcheckbox"}
          aria-checked={action.checked}
          disabled={action.disabled}
          onClick={() => {
            action.onSelect();
            if (action.checked === undefined) onClose();
          }}
          className={`flex w-full items-start gap-2 rounded-control px-2 py-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50 ${
            action.tone === "ok" ? "hover:bg-success/10" : "hover:bg-sunken"
          }`}
        >
          {action.checked === undefined ? (
            (() => {
              const Glyph = action.icon ?? Play;
              return <Glyph className={`mt-[2px] h-3.5 w-3.5 shrink-0 ${action.tone === "ok" ? "text-success" : "text-muted"}`} aria-hidden />;
            })()
          ) : (
            <span
              aria-hidden
              className={`mt-[2px] inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[4px] border text-[10px] leading-none ${action.checked ? "border-info bg-info text-white" : "border-border text-transparent"}`}
            >
              ✓
            </span>
          )}
          <span className="min-w-0 flex-1">
            <span className="block text-ui font-semibold text-primary">{action.label}</span>
            {action.description ? <span className="block text-caption leading-snug text-muted">{action.description}</span> : null}
          </span>
        </button>
      ))}
    </div>,
    owner.body,
  );
}

export function ComposerBar({
  composer,
  placeholder,
  textareaAriaLabel,
  imageAriaLabel,
  leftSlot,
  sendSlot = null,
  sendLabelIdle,
  sendLabelRecording,
  sendTitleRecording,
  sendIdleClassName,
  sendIdleStyle,
  sendMenuLabel,
  sendMenuActions = [],
  showImage = true,
  onAttachFiles,
  imageDisabled = false,
  imageDisabledReason,
  sendDisabledReason,
  sendBlockOnMessage,
  onSendBlockedRecover,
  sendBlockedRecoverLabel,
  sendPayloadAvailable = false,
  receipts,
  deliveries,
  history = NO_HISTORY,
  voiceControl,
  voicePanel,
  queuePanel,
  pinInput = false,
  onAlternateSubmit,
  onParallelSubmit,
  sendIcon: SendIcon = Play,
  mode,
  rowControls,
  receiptsHidden = false,
  receiptsMinHeight = null,
  stopControl,
  statusLine,
}: ComposerBarProps) {
  const {
    inputRef,
    dictation,
    setText,
    setFieldText,
    attachments,
    voiceSending,
    insertSpoken,
    stopAndSend,
    submit,
    fieldsDisabled,
    canSend,
    dictationRecording,
    busy,
    status,
    dictationBusy,
    attachmentsBlocked,
  } = composer;
  const { t } = useLocale();
  const isMobile = useIsMobile();
  /* A slow keystroke is recorded (numbers only) for the Viewer's journal. The
     matching pause of the main-thread attention animations while a field has
     the focus is registered by the field itself, per document. */
  useEffect(() => watchTypingLatency(), []);
  const micHint = useMicPermissionHint();
  const [sendMenuOpen, setSendMenuOpen] = useState(false);
  /* Where the menu goes when it opens: measured off the send control, because
     it renders through a portal to escape the composer box's own scroll clip. */
  const [sendMenuPosition, setSendMenuPosition] = useState<{ bottom: number; right: number } | null>(null);
  const sendAnchorRef = useRef<HTMLSpanElement>(null);
  /* Empty-composer history recall (issue #561). -1 is "the operator's own
     draft"; any index at or above 0 is a recalled message, and typing drops
     straight back out of recall so navigation never fights editing. */
  const [historyIndex, setHistoryIndex] = useState(-1);
  const optionsRowId = useId();
  const hasSecondaryRow = Boolean(leftSlot) || showImage || Boolean(rowControls);
  /* The phone's composer unit (mobile v2 §2 rule 8, §3.4): the field on top and
     ONE tools row inside the same box — the model/reasoning chip, attach,
     dictate, and the send slot. What used to sit under the box (the #499 pill
     row) and around it (the #419 attachment fold, the live-tail pill, the turn
     status bar) is gone: the operator photographed three stacked rows above the
     keyboard, and folding them into this one box is the point of the lane.
     Desktop is untouched — it keeps the input row plus one inline options row. */
  const hasSendMenu = sendMenuActions.length > 0;
  const imageSendBlocked = imageDisabled && attachments.images.length > 0;
  /* An attachment still decoding (or one that failed to read) blocks Send with a
     visible reason, so no image is silently dropped mid-read (issue #419). */
  const attachmentBlockedReason = attachments.hasReading
    ? t(attachments.hasFiles ? "attach.blockedReading" : "img.blockedReading")
    : attachments.hasError
      ? t(attachments.hasFiles ? "attach.blockedFailed" : "img.blockedFailed")
      : undefined;
  const sendBlocked = Boolean(sendDisabledReason);
  const effectiveCanSend = canSend || (sendPayloadAvailable && !fieldsDisabled && !dictationBusy && !attachmentsBlocked);
  const sendDisabled = sendBlocked || (!effectiveCanSend && !hasSendMenu) || imageSendBlocked;
  /* Composer action buttons in the phone's composer unit are REAL 44 px boxes
     holding a smaller glyph (§2 rule 7). The old recipe — a 32 px control with
     a pseudo-element hit area — measures 32 px to anything that reads a
     bounding box, which is what the capture's 44 px gate does; desktop keeps
     the compact p-2. */
  const iconBtn = isMobile ? "h-11 w-11" : "p-2";
  /* MicButton's anchored idle face is that same 32 px visual, and MicButton is
     not this lane's file — so the unit sizes the button from its own wrapper.
     While recording the mic is already a 44 px meter and cancel pair, and
     forcing a square on those would crush the meter. */
  const micHit = "inline-flex shrink-0 [&>span>button]:h-11 [&>span>button]:w-11";

  /* The phone's send slot (§2 rule 8). `stop` acts instead of submitting, so
     it stays live exactly where an ordinary send is not: a running turn with
     an empty field. */
  const slotKind: ComposerSlotKind = isMobile && sendSlot && !dictationRecording ? sendSlot.kind : "send";
  const slotActs = slotKind === "stop";
  const slotWide = slotKind === "queue";
  const slotBusy = Boolean(sendSlot?.busy);
  const slotLabel = slotKind === "send"
    ? (sendBlocked ? sendDisabledReason! : dictationRecording ? sendLabelRecording : sendLabelIdle)
    : sendSlot!.label;

  const sendVisual = slotBusy || busy || voiceSending
    ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
    : slotKind === "stop"
      ? <Square className="h-3.5 w-3.5" fill="currentColor" aria-hidden />
      : <SendIcon className="h-4 w-4" aria-hidden />;

  /* The phone paints a 32 px visual inside the 44 px target; the desktop button
     is the control itself, unchanged. Stop takes the primary fill so it never
     reads as another accent send; a slot that cannot act takes the muted one. */
  const slotSubmits = slotKind === "send" || slotKind === "queue";
  const slotFill = slotKind === "stop"
    ? "border-primary bg-primary text-card"
    : slotSubmits && !effectiveCanSend && !hasSendMenu
      ? "border-strong bg-strong text-white"
      : `text-white ${sendIdleClassName}`;
  const toggleSendMenu = () => {
    const rect = sendAnchorRef.current?.getBoundingClientRect();
    const view = sendAnchorRef.current?.ownerDocument.defaultView;
    if (!rect || !view) return;
    setSendMenuPosition({
      bottom: Math.max(8, view.innerHeight - rect.top + 6),
      right: Math.max(8, view.innerWidth - rect.right),
    });
    setSendMenuOpen((open) => !open);
  };
  const sendControl = (
    <span
      ref={sendAnchorRef}
      /* On the phone this span ends the tools row's actions group, which
         holds the row's right edge (#2148, #1484): Send sits at the thumb. */
      className="relative inline-flex shrink-0"
      onContextMenu={(event) => {
        if (!hasSendMenu || dictationRecording || slotActs) return;
        event.preventDefault();
        toggleSendMenu();
      }}
    >
      <Hint label={slotKind === "send" && !sendBlocked && dictationRecording ? (sendTitleRecording ?? sendLabelRecording) : slotLabel} align="right">
        <button
          type={slotActs || (dictationRecording && !sendBlocked) ? "button" : "submit"}
          data-mobile2-send={isMobile ? slotKind : undefined}
          data-composer-send={dictationRecording ? "recording" : slotKind}
          data-composer-send-tone={mode === "context" ? "info" : undefined}
          onClick={
            slotActs
              ? () => sendSlot?.onAct?.()
              : dictationRecording && !sendBlocked
                ? () => void stopAndSend()
                : (event) => {
                    if (sendBlocked || !effectiveCanSend) {
                      event.preventDefault();
                      event.stopPropagation();
                      return;
                    }
                    /* A submitted recall is a new message, not a position in
                       the list: the next ArrowUp starts from the top again. */
                    setHistoryIndex(-1);
                  }
          }
          disabled={slotActs ? slotBusy : sendDisabled}
          aria-disabled={slotActs ? slotBusy : sendBlocked || !effectiveCanSend || imageSendBlocked}
          aria-label={slotLabel}
          /* The caller's engine tint paints the CONTROL. On the phone the
             control is the 32 px visual inside the 44 px target, so the tint
             goes on that span and never on the whole block. */
          style={isMobile || dictationRecording || slotKind !== "send" ? undefined : sendIdleStyle}
          /* Send answers a press (#2148, make-interfaces-feel-better #12)
             where motion is welcome; on the phone the 32 px visual inside the
             44 px target is what scales. */
          className={
            isMobile
              ? `group/send flex h-11 shrink-0 items-center justify-center rounded-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 disabled:opacity-40 aria-disabled:opacity-40 ${slotWide ? "min-w-11 px-0.5" : "w-11"}`
              : `press-scale inline-flex shrink-0 items-center justify-center rounded-control border text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 disabled:opacity-40 aria-disabled:opacity-40 ${iconBtn} ${
                  dictationRecording ? "border-danger bg-danger hover:opacity-90" : sendIdleClassName
                }`
          }
        >
          {isMobile ? (
            <span
              data-composer-send-visual={dictationRecording ? "recording" : slotKind === "stop" ? slotKind : slotSubmits && !effectiveCanSend && !hasSendMenu ? "idle" : "ready"}
              style={slotSubmits && !dictationRecording && effectiveCanSend ? sendIdleStyle : undefined}
              className={`inline-flex h-8 min-w-8 items-center justify-center gap-1.5 rounded-control border text-ui font-semibold transition-[scale] duration-[120ms] ease-out motion-safe:group-enabled/send:group-active/send:scale-[0.96] ${slotWide ? "px-2.5" : ""} ${
                dictationRecording ? "border-danger bg-danger text-white" : slotFill
              }`}
            >
              {sendVisual}
              {slotWide ? sendSlot?.text : null}
            </span>
          ) : (
            sendVisual
          )}
        </button>
      </Hint>
      {hasSendMenu && sendMenuLabel && !dictationRecording && !slotActs ? (
        <button
          type="button"
          aria-label={sendMenuLabel}
          title={sendMenuLabel}
          aria-haspopup="menu"
          aria-expanded={sendMenuOpen}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={toggleSendMenu}
          className={`composer-ghost inline-flex shrink-0 items-center justify-center rounded-control text-secondary hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 ${isMobile ? "h-11 w-11" : "ml-1 p-2"}`}
        >
          <ChevronDown className="h-4 w-4" aria-hidden />
        </button>
      ) : null}
      {sendMenuOpen && hasSendMenu && sendMenuLabel && sendMenuPosition && sendAnchorRef.current ? (
        <ComposerMenu
          label={sendMenuLabel}
          actions={sendMenuActions}
          onClose={() => setSendMenuOpen(false)}
          position={sendMenuPosition}
          owner={sendAnchorRef.current.ownerDocument}
        />
      ) : null}
    </span>
  );

  const micControl = (
    <MicButtonView {...dictation} busy={voiceSending || sendBlocked} onText={insertSpoken} anchored />
  );
  const picker = showImage ? (
    <Hint label={imageAriaLabel}>
      <ImagePickerButton
        acceptFiles={attachments.acceptsFiles}
        ariaLabel={imageAriaLabel}
        className={`composer-ghost inline-flex shrink-0 items-center justify-center rounded-control text-muted hover:bg-sunken hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${iconBtn}`}
        onFiles={onAttachFiles ?? attachments.addFiles}
        /* An unavailable image capability no longer closes the picker
           outright where files are deliverable (#1224) — a document
           needs no such capability; a picked image is refused by name. */
        disabled={imageDisabled && !attachments.acceptsFiles}
        disabledReason={imageDisabledReason}
      />
    </Hint>
  ) : null;

  /* While recording, the mic collapses into a wide meter+timer chip and a
     cancel button (see MicButtonView). Sharing the input's row with those and
     the send button starved the live transcript into a narrow left column
     (issue #188), so recording flips the input to a column: the text spans the
     full width and the controls drop to a right-aligned row beneath it. Idle,
     the controls sit inline at the field's right edge as before. */
  const controls = (
    <>
      {/* Dictation follows Send, and Send is no longer blocked by a host that
          is merely gone — sending is what brings it back — so a dictated
          message is as deliverable there as a typed one. The mic still goes
          inert where Send is genuinely blocked (a superseded round, an
          unresolved host): no affordance that records into a void. */}
      {voiceControl}
      {micControl}
      {isMobile || dictationRecording ? null : stopControl}
      {sendControl}
    </>
  );

  /* The phone's tools row, INSIDE the box under the field (§2 rule 8, the
      §4.2 sketch): the settings (model/effort chip, Context toggle) hold the
      left edge and the actions (attach, voice call, dictate, send slot) the
      right one as one group, where attach and dictate used to sit beside the
      chip with Send alone at the right (#1484). The settings group is the one
      that yields width: the chip truncates its own label. Recording takes the
      chip and the picker off the row so the meter has the width it needs;
      the actions stay right. */
  const unitTools = (
    <div data-mobile2-tools className="flex min-h-11 items-center gap-0.5">
      {dictationRecording || !leftSlot ? null : (
        <div data-mobile2-tools-settings className="flex min-w-0 items-center gap-0.5">{leftSlot}</div>
      )}
      <div data-mobile2-tools-actions className="ml-auto flex shrink-0 items-center gap-0.5">
        {dictationRecording ? null : picker}
        {voiceControl}
        {dictationRecording ? micControl : <span className={micHit}>{micControl}</span>}
        {sendControl}
      </div>
    </div>
  );

  /* THE ACCESSORY REGION: ONE BUDGET FOR EVERYTHING ABOVE THE INPUT (#1629).
     Each of these surfaces used to be a flex sibling of the field with a bound
     of its own, and two repairs in a row fixed one of them and left the next
     one to collapse: in a 600 x 500 card with a live call, six unresolved
     receipts and a twenty-line draft, the queue was a 2px border and the
     receipt list was 0px tall BELOW the pane's bottom edge — a pointer could
     not reach a single recovery control and the keyboard focused invisible
     ones, while Send and 133px of transcript sat there looking correct.

     So they share ONE region and ONE rule. The region is what yields in the
     composer's box (`min-h-0`) and it is the ONE scrollport over all of them
     (`overflow-y-auto`, `overscroll-contain`, so a wheel inside it never
     escapes to the board). Inside it the surfaces are grid ROWS, because that
     is the layout that divides room the way this has to be divided: a grid
     hands each row an equal share of what there is and stops at the row's own
     content, so six receipt chips stay whole beside a 128-row queue and the
     queue gets what the chips did not need. A flex column would have shrunk
     both in proportion to how much they had to show, which is how a 46px
     receipt list ends up with a 10px window next to a 400px queue. Each row
     keeps its own scroller for whatever its share cannot hold. The
     field's ceiling reserves this region's room from the same budget
     (`accessoryReserve`), and the input unit below never yields, so what the
     operator types can never be what removes a control they have to reach. */
  const stagedStrip = isMobile && !onAttachFiles && attachments.attachments.length > 0;
  /* Rendered only with something in it: an empty region is still a row of the
     composer's box and would cost the gap above the input on every conversation
     that has none of these. */
  /* The browser is about to ask for the microphone again on a device that
     already allowed it; the row names the setting that ends the question. It
     sits in the accessory region, in the flow above the input, so it takes
     room and covers nothing: the field and Send stay where they were. The
     dismiss control's touch target is 46 px and lies inside the row: it reaches
     the row's own top and right edges (9 px and 11 px from the button) and
     takes the rest downward and leftward, because the accessory region is a
     scrollport and clips whatever leaves the row. */
  const micHintRow = micHint.hint ? (
    <div
      data-mic-permission-hint={micHint.hint}
      role="note"
      className="flex items-start gap-2 rounded-control border border-border bg-canvas px-2.5 py-2 text-label leading-snug text-secondary"
    >
      <Mic className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
      <span className="min-w-0 flex-1">{t(`mic.hint.${micHint.hint}`)}</span>
      <button
        type="button"
        data-mic-permission-hint-dismiss
        aria-label={t("mic.hint.dismiss")}
        onClick={micHint.dismiss}
        className="relative inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-control text-muted hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 before:absolute before:-top-[9px] before:-right-[11px] before:-bottom-[17px] before:-left-[15px] before:content-['']"
      >
        <X className="h-3.5 w-3.5" aria-hidden />
      </button>
    </div>
  ) : null;
  const regionShown = Boolean(micHintRow || voicePanel || queuePanel || deliveries || (receipts && !receiptsHidden) || stagedStrip);
  const receiptsListHoldsRoom = Boolean(receipts && !receiptsHidden && receiptsMinHeight);
  /* The phone's box is the 38dvh cap, the one place the surfaces beside the
     open list have no room to spare; the desktop pane keeps the equal shares. */
  const yieldingFloors = receiptsListHoldsRoom && isMobile;
  /* What the floors cannot make room for scrolls in the region. While the list
     holds its room the region is scrolled just far enough that the first card's
     status and controls are in view (more when the region is shorter than its
     floors, as when a refusal line takes room below the field), and to the top
     edge of the next surface when it can reach that, so a surface above is
     either whole or out of view rather than cut across its first line. The
     operator's own scrolling further down is left alone. */
  const accessoriesRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const region = accessoriesRef.current;
    if (!region || !yieldingFloors || !receiptsMinHeight) return;
    const keepFirstCard = () => {
      const holder = region.querySelector<HTMLElement>('[data-testid="composer-receipts"]');
      if (!holder || holder.hidden) return;
      const origin = region.getBoundingClientRect().top - region.scrollTop;
      const needed = Math.ceil(holder.getBoundingClientRect().top - origin + receiptsMinHeight - RECEIPTS_FIRST_ROW_CLOSING - region.clientHeight);
      const reach = region.scrollHeight - region.clientHeight;
      if (needed <= region.scrollTop || reach <= 0) return;
      const edges = Array.from(region.children).filter((kid) => kid.getClientRects().length > 0)
        .map((kid) => Math.floor(kid.getBoundingClientRect().top - origin));
      const edge = edges.find((candidate) => candidate >= needed && candidate <= reach);
      region.scrollTop = edge ?? Math.min(needed, reach);
    };
    keepFirstCard();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(keepFirstCard);
    observer.observe(region);
    return () => observer.disconnect();
  }, [yieldingFloors, receiptsMinHeight, regionShown]);
  /* On the desktop pane the queue panel yields to the open list down to its
     header line, never less. While a line is drawn below the field (a refusal
     takes its room from the region) the panel keeps its first row's controls
     whole as well, when the region can hold that, the list's first-card floor
     and what else is in it; otherwise the header alone, exactly its height,
     and the row below it is scrolled to inside the panel rather than shown
     cut across its controls. Decided from the region's own height, which the
     floors do not change while the region is squeezed, so it does not flip. */
  const lineBelowField = Boolean(status) || Boolean(dictation.stored);
  const controlsFloorWanted = receiptsListHoldsRoom && !isMobile && lineBelowField;
  const [queueControlsWhole, setQueueControlsWhole] = useState(false);
  const hasQueuePanel = Boolean(queuePanel);
  useLayoutEffect(() => {
    const region = accessoriesRef.current;
    if (!region || !controlsFloorWanted || !receiptsMinHeight) { setQueueControlsWhole(false); return; }
    const measure = () => {
      const kids = Array.from(region.children).filter((kid) => kid.getClientRects().length > 0) as HTMLElement[];
      const gap = parseFloat(window.getComputedStyle(region).rowGap) || 0;
      const need = kids.reduce((sum, kid) => sum + (kid.matches('[data-testid="native-queue-panel"]')
        ? QUEUE_CONTROLS_WHOLE
        : kid.matches('[data-testid="composer-receipts"]') ? receiptsMinHeight : kid.offsetHeight), 0) + gap * Math.max(0, kids.length - 1);
      setQueueControlsWhole(need <= region.clientHeight + 0.5);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(region);
    return () => observer.disconnect();
  }, [controlsFloorWanted, receiptsMinHeight, regionShown, hasQueuePanel]);
  /* On the phone a line drawn below the field (a refusal) takes its height
     from a region whose floors already fill it: the queue's header line, the
     staged row of tiles and the open list's first card with its status and
     controls. When those floors no longer fit, the list gives up the one thing
     above that card, its own header line, and nothing else: the header is left
     to the list's scroll, one swipe up, and the first card, its status and
     controls, keep the room the floor guarantees. The queue header, the tile and
     the line stay whole and the region has nothing to scroll. Decided from the
     region's own height against the floors, so it does not flip as the list
     shrinks. */
  const [headerYield, setHeaderYield] = useState(0);
  const listFloor = receiptsMinHeight ? receiptsMinHeight - RECEIPTS_FIRST_ROW_CLOSING + RECEIPTS_FIRST_ROW_CLOSING_PHONE : 0;
  useLayoutEffect(() => {
    const region = accessoriesRef.current;
    if (!region || !yieldingFloors || !lineBelowField || !listFloor) { setHeaderYield(0); return; }
    const measure = () => {
      const header = region.querySelector<HTMLElement>("[data-runtime-receipt-stack] > summary");
      const kids = Array.from(region.children).filter((kid) => kid.getClientRects().length > 0) as HTMLElement[];
      const gap = parseFloat(window.getComputedStyle(region).rowGap) || 0;
      const need = kids.reduce((sum, kid) => sum + (kid.matches('[data-testid="composer-receipts"]') ? listFloor
        : kid.matches('[data-testid="native-queue-panel"], [data-testid="attachment-tray"]') ? parseFloat(window.getComputedStyle(kid).minHeight) || kid.offsetHeight
        : kid.offsetHeight), 0) + gap * Math.max(0, kids.length - 1);
      setHeaderYield(header && need > region.clientHeight + 0.5 ? Math.ceil(header.getBoundingClientRect().height) : 0);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(region);
    return () => observer.disconnect();
  }, [yieldingFloors, lineBelowField, listFloor, regionShown, hasQueuePanel]);
  /* While the header is given up, the list is scrolled to its first card once,
     and put back at the top when the room returns. */
  useLayoutEffect(() => {
    const stack = accessoriesRef.current?.querySelector<HTMLElement>("[data-runtime-receipt-stack]");
    if (!stack || !headerYield) return;
    stack.scrollTop = headerYield;
    return () => { stack.scrollTop = 0; };
  }, [headerYield]);
  return (
    <>
      {regionShown || receipts ? (
        <div
          ref={accessoriesRef}
          data-testid="composer-accessories"
          hidden={!regionShown}
          className={`grid min-h-0 auto-rows-[minmax(auto,max-content)] gap-1.5 overflow-y-auto overscroll-contain [&>*]:min-h-0 [&>[data-testid=attachment-tray]]:min-h-16 ${
            /* The staged strip never yields below its row of tiles: a tile
               squeezed to a sliver is an attachment the operator cannot see or
               remove, so what the region cannot hold beside it is scrolled to.
               While the list holds its first card's room, the queue panel also
               yields to a floor of its own, its header line, and no further.
               What then exceeds the region scrolls in the region, and nothing
               is painted over a neighbour. */
            yieldingFloors
              ? "[&>[data-testid=native-queue-panel]]:min-h-[1.625rem]"
              : controlsFloorWanted ? queueControlsWhole ? "[&>[data-testid=native-queue-panel]]:min-h-14" : "[&>[data-testid=native-queue-panel]]:h-[1.625rem] [&>[data-testid=native-queue-panel]]:max-h-[1.625rem] [&>[data-testid=native-queue-panel]]:min-h-[1.625rem]" : ""
          }`}
        >
          {deliveries}
          {micHintRow}
          {voicePanel}
          {queuePanel}
          {/* On phones, staged images are the composer's first bounded row. The
              desktop tray keeps its established position below the controls. */}
          {stagedStrip ? (
            <ImagePreviewStrip
              attachments={attachments.attachments}
              onRemove={attachments.remove}
              onRetry={attachments.retry}
              onClearAll={attachments.clearAll}
            />
          ) : null}
          {/* The receipts keep their own scroller inside their share of the
              region: a run of failed or uncertain deliveries wraps into rows of
              chips, and each chip carries the controls that settle it. */}
          {receipts ? (
            <div data-testid="composer-receipts" hidden={receiptsHidden} style={receiptsListHoldsRoom ? { minHeight: yieldingFloors ? listFloor - headerYield : receiptsMinHeight! } : undefined} className={`flex min-h-0 flex-col items-stretch gap-1.5 overflow-y-auto overscroll-contain${headerYield ? " [&_summary]:static" : ""}`}>{receipts}</div>
          ) : null}
        </div>
      ) : null}
      {/* THE INPUT UNIT NEVER YIELDS AND NEVER SCROLLS AWAY. The field and the
          controls that send what is in it are the two things with no
          alternative, so they are `shrink-0` inside the budget and pinned to
          the bottom edge of the box that holds them: whatever the composer
          gains above, the operator can still type and still send, and what did
          not fit is scrolled to rather than laid out past the pane's edge. */}
      <div
        data-testid="composer-input-unit"
        className={`flex shrink-0 flex-col gap-1.5 ${pinInput ? "sticky bottom-0 z-10 bg-card" : ""}`}
      >
        {isMobile && statusLine ? statusLine : null}
        {/* The input is the anchor (design doc §3.5): a single sunken field that
            owns the mic and send controls. On the phone it is the composer UNIT —
            the field on top, one tools row under it, both inside the same box
            (mobile v2 §2 rule 8) — and the box is the only chrome the operator
            sees above the keyboard. On the desktop, idle lays the controls out at
            the right edge (row) and recording stacks them below the full-width
            transcript (column), exactly as before. */}
        <div
          data-mobile2-composer={isMobile ? slotKind : undefined}
          data-composer-mode={mode}
          className={
            isMobile
              ? `flex flex-col rounded-surface border bg-sunken px-2 pb-0.5 pt-1 ${mode === "context" ? "border-dashed border-info/60 focus-within:border-info" : "border-border focus-within:border-accent/55"}`
              : `flex rounded-control border bg-sunken ${mode === "context" ? "border-dashed border-info/60 focus-within:ring-2 focus-within:ring-info/40" : "border-border focus-within:ring-2 focus-within:ring-accent/40"} ${
                  dictationRecording ? "flex-col gap-1.5 p-2.5" : "items-end gap-1 py-1 pl-2.5 pr-1"
                }`
          }
        >
          <ComposerTextarea
            composer={composer}
            /* Native spelling can block Chromium's renderer on pasted transcripts. */
            spellCheck={false}
            rows={1}
            onChange={(event) => {
              const field = event.target;
              /* While dictation overlays its unfinished words, an edit of the
                 draft in front of them is kept and an edit of the words
                 themselves is undone, with the caret back at the draft's end. */
              if (!setFieldText(field.value)) {
                const shown = composeLiveField(composer.textRef.current, dictation.liveText);
                const end = shown.length - dictation.liveText.length;
                field.value = shown;
                field.setSelectionRange(end, end);
                return;
              }
              setHistoryIndex(-1);
            }}
            /* Focusing the composer often precedes a dictation; minting the live
               token here hides its round-trip from the eventual mic press. */
            onFocus={prewarmLiveToken}
            onPaste={(event) => {
              /* EVERY pasted file, not only images (#1224). `kind` separates a
                 file from the plain text of an ordinary paste, which must keep
                 its default behaviour. */
              const picks = Array.from(event.clipboardData.items)
                .filter((entry) => entry.kind !== "string")
                .map((entry) => entry.getAsFile())
                .filter((entry): entry is File => entry !== null);
              if (!picks.length) return;
              event.preventDefault();
              (onAttachFiles ?? attachments.addFiles)(picks);
            }}
            onDragOver={(event) => {
              /* A file drop only fires when its dragover was cancelled — without
                 this the browser navigates to the dropped file instead of
                 attaching it, which is what a dragged PDF used to do. ANY file
                 drag is claimed, with no per-type exception: the tray is what
                 decides what it can hold, and it decides identically for a paste,
                 a drop and the picker (#1224). A drag waved away here would be a
                 file lost with only a cursor to explain it. */
              const items = Array.from(event.dataTransfer.items).filter((item) => item.kind === "file");
              if (!items.length) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "copy";
            }}
            onDrop={(event) => {
              const files = Array.from(event.dataTransfer.files);
              if (!files.length) return;
              event.preventDefault();
              event.stopPropagation();
              (onAttachFiles ?? attachments.addFiles)(files);
            }}
            onKeyDown={(event) => {
              /* ArrowUp/ArrowDown recall previously queued and sent messages
                 while the composer is empty (issue #561) — the shell convention.
                 Once recall is active the arrows keep walking the list, so a
                 recalled multi-line message can be stepped past; the first edit
                 releases the arrows back to caret movement. */
              if ((event.key === "ArrowUp" || event.key === "ArrowDown") && !dictationRecording && !event.metaKey && !event.ctrlKey && !event.altKey) {
                const recall = recallHistory(historyIndex, event.key, history, event.currentTarget.value.length === 0);
                if (recall) {
                  event.preventDefault();
                  setHistoryIndex(recall.index);
                  setText(recall.text);
                  requestAnimationFrame(() => {
                    const el = inputRef.current;
                    if (!el) return;
                    el.setSelectionRange(el.value.length, el.value.length);
                  });
                  return;
                }
              }
              /* Enter sends like the old single-line input; Shift+Enter makes a
                 new line. Composition guard keeps IME confirms from sending.
                 Enter honors the exact admission gate of the Send button (PR
                 #431): a blocked send — dead host, an attachment still decoding
                 or failed, images disabled with images staged — must do nothing
                 rather than submit and silently drop an attachment. During
                 recording Enter means stop-and-send — a plain submit would fire
                 off just the typed prefix and leave the recording running. */
              /* Alt+Enter is the second submission where a surface has one — the
                 native Codex queue (#1629). It runs through the SAME admission
                 gate as Enter, so a blocked send is blocked both ways, and it is
                 checked first because Enter's own branch ignores modifiers. */
              if (event.key === "Enter" && event.shiftKey && (event.ctrlKey || event.metaKey) && onParallelSubmit && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (sendBlocked || !effectiveCanSend || imageSendBlocked) return;
                setHistoryIndex(-1);
                onParallelSubmit();
                return;
              }
              if (event.key === "Enter" && event.altKey && onAlternateSubmit && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (sendBlocked || !effectiveCanSend || imageSendBlocked) return;
                setHistoryIndex(-1);
                onAlternateSubmit();
                return;
              }
              if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (sendBlocked || !effectiveCanSend || imageSendBlocked) return;
                setHistoryIndex(-1);
                if (dictation.phase === "rec") void stopAndSend();
                else void submit();
              }
            }}
            placeholder={placeholder}
            aria-label={textareaAriaLabel}
            disabled={fieldsDisabled}
            data-mobile2-field={isMobile ? true : undefined}
            className={
              isMobile
                /* 16 px so iOS never zooms the page to reach the field (§5).
                   A scrolled draft draws the line above its window into the
                   4 px top padding, a sliver of cut glyphs over the first whole
                   line; the clip keeps the padding blank, so the field, whose
                   height stops at whole lines, shows only whole lines at rest. */
                ? "block w-full min-w-0 resize-none overflow-y-auto bg-transparent px-1 py-1 [clip-path:inset(4px_0)] text-[16px] leading-[22px] text-primary placeholder:text-muted focus-visible:outline-none disabled:opacity-60"
                : `min-w-0 resize-none overflow-y-auto bg-transparent py-1 text-ui leading-[18px] text-primary placeholder:text-muted focus-visible:outline-none disabled:opacity-60 ${
                    dictationRecording ? "w-full" : "flex-1 self-center"
                  }`
            }
          />
          {isMobile ? unitTools : dictationRecording ? (
            <div className="flex items-center justify-end gap-1">{controls}</div>
          ) : (
            controls
          )}
        </div>
        {/* Secondary controls, desktop only: one quiet borderless row under the
            input, holding the runtime pill and the attachment picker. The phone
            has neither row any more — the chip and the picker are cells of the
            box's tools row (mobile v2 §2 rule 8), which is what removes the
            «pill row above the keyboard» the operator photographed. Part of the
            unit: these are the composer's own controls, so they stay with the
            field rather than scrolling away from it. */}
        {!isMobile && hasSecondaryRow ? (
          <div id={optionsRowId} data-testid="composer-options-row" className={`flex items-center justify-between gap-1.5 ${rowControls ? "@container" : ""}`}>
            {rowControls ? (
              <>
                {/* The picker joins the runtime pill on the left, so the right
                    end is the agent's and the conversation's own controls.
                    The row is their container: below 36rem the undelivered
                    chip, «mine» and the Context toggle drop their words and
                    the pill truncates, so no control ever lies over another. */}
                <div className="flex min-w-0 items-center gap-1.5">{leftSlot}{picker}</div>
                <div data-composer-row-controls className="flex min-w-0 shrink-0 items-center gap-1">{rowControls}</div>
              </>
            ) : (
              <>
                <div className="flex min-w-0 items-center gap-1.5">{leftSlot}</div>
                {picker}
              </>
            )}
          </div>
        ) : null}
      </div>
      {/* The task composer renders its own durable-ref strip; the in-memory one
          stays for the pane/draft composers that still upload at send time. */}
      {!isMobile && !onAttachFiles ? (
        <ImagePreviewStrip
          attachments={attachments.attachments}
          onRemove={attachments.remove}
          onRetry={attachments.retry}
          onClearAll={attachments.clearAll}
        />
      ) : null}
      {/* A blocked Send explains itself inline (issue #499): the tooltip is
          unreachable on a phone, so the reason renders as visible status text
          with the caller's recovery route beside it. */}
      {sendBlocked && !sendBlockOnMessage ? (
        <span
          data-testid="composer-send-blocked"
          role="status"
          aria-live="polite"
          className="flex min-w-0 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 text-caption font-semibold text-warning"
        >
          <span className="min-w-0">{sendDisabledReason}</span>
          {onSendBlockedRecover ? (
            <button
              type="button"
              onClick={onSendBlockedRecover}
              className={isMobile
                ? "group inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-control text-caption font-semibold text-primary hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                : "inline-flex min-h-8 shrink-0 items-center gap-1 rounded-control border border-border bg-card px-2 text-caption font-semibold text-primary hover:border-accent/45 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"}
            >
              {isMobile ? (
                <span className="inline-flex h-8 items-center rounded-control border border-border bg-card px-2 group-hover:border-accent/45">
                  {sendBlockedRecoverLabel ?? t("deadHost.recheck")}
                </span>
              ) : sendBlockedRecoverLabel ?? t("deadHost.recheck")}
            </button>
          ) : null}
        </span>
      ) : null}
      {/* A decoding/failed attachment blocks Send — say why, and never silently
          drop the image (issue #419). Suppressed while a host-death reason
          already occupies the send tooltip. */}
      {!onAttachFiles && !sendBlocked && attachmentBlockedReason ? (
        <span role="status" aria-live="polite" className="text-caption font-semibold text-warning">{attachmentBlockedReason}</span>
      ) : null}
      {/* The status is the refusal surface (#1224), so it holds MORE than one
          line: a refusal names every file it rejected, one reason per line, and
          `truncate` on a single line hid all but the first few characters —
          the mechanism that exists to stop a silent discard, silenced. Lines
          break where the message puts them (`whitespace-pre-line`), long
          filenames wrap instead of overflowing, and the whole thing is capped
          and scrollable so a big batch can never grow the composer off the
          screen. */}
      {status ? (
        <span
          data-testid="composer-status"
          role="status"
          aria-live={status.kind === "err" ? "assertive" : "polite"}
          className={`block max-h-24 shrink-0 overflow-y-auto whitespace-pre-line break-words text-caption font-semibold ${status.kind === "ok" ? "text-success" : status.kind === "info" ? "text-warning" : "text-danger"}`}
        >
          {status.text}
        </span>
      ) : null}
      {/* A recording no transcription accounted for: its audio is kept in this
          browser, the notice says exactly what is kept, and the retry is here. */}
      {dictation.stored ? (
        <span
          data-testid="dictation-stored"
          role="status"
          aria-live="assertive"
          className="flex min-w-0 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 text-caption font-semibold text-danger"
        >
          <span className="min-w-0">{dictation.stored.message}</span>
          <span className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-dictation-retry
              disabled={dictation.retrying}
              onClick={() => void dictation.retryStored()}
              className={`inline-flex ${isMobile ? "min-h-11" : "min-h-8"} shrink-0 items-center gap-1 rounded-control border border-border bg-card px-2 text-caption font-semibold text-primary hover:border-accent/45 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-60`}
            >
              {dictation.retrying ? <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden /> : null}
              {dictation.retrying ? t("dictation.retrying") : t("dictation.retry")}
            </button>
            <button
              type="button"
              aria-label={t("dictation.discardStored")}
              title={t("dictation.discardStored")}
              disabled={dictation.retrying}
              onClick={dictation.dismissStored}
              className={`inline-flex ${isMobile ? "h-11 w-11" : "h-8 w-8"} shrink-0 items-center justify-center rounded-control text-muted hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-60`}
            >
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          </span>
        </span>
      ) : null}
      {imageDisabled && imageDisabledReason ? (
        <span role="status" className="text-caption font-semibold text-muted">{imageDisabledReason}</span>
      ) : null}
    </>
  );
}
