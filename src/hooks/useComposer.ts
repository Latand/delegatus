"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { useImageAttachments } from "@/components/imageAttachments";
import { performVoiceSend } from "@/hooks/composerVoiceSend";
import { scrolledByHand } from "@/hooks/useAutosizePinned";
import { useDictation } from "@/hooks/useDictation";
import { useIsMobile } from "@/hooks/useIsMobile";
import { cardComposerCeiling, caretAtEnd, keyboardInset, keyboardPan, MOBILE_STAGED_STRIP_PX, mobileComposerCeiling, visibleViewportHeight, wholeLineCeiling } from "@/lib/composerScroll";
import { draftFromLiveField } from "@/lib/composerLiveOverlay";
import type { RuntimeImageCapability } from "@/lib/runtime/structuredContent";

/* Live VISIBLE viewport height, tracked the same way as `useIsMobile`
   (external store, no setState-in-effect) so the phone grow ceiling
   re-measures on rotation and the server render stays stable. The on-screen
   keyboard is the reason both event sources matter (#983): browsers honoring
   the app's interactive-widget=resizes-content shrink the layout viewport and
   fire window `resize`, but iOS Safari ignores that meta — there the keyboard
   shrinks only `window.visualViewport`, whose own `resize` is the one signal
   that the visible area halved. */
function subscribeViewport(onChange: () => void) {
  window.addEventListener("resize", onChange);
  const visual = window.visualViewport;
  visual?.addEventListener("resize", onChange);
  return () => {
    window.removeEventListener("resize", onChange);
    visual?.removeEventListener("resize", onChange);
  };
}
const noViewportSubscription = () => () => {};
function useViewportHeight(active: boolean): number {
  return useSyncExternalStore(active ? subscribeViewport : noViewportSubscription, () => visibleViewportHeight(window.innerHeight, window.visualViewport), () => 800);
}
/* The LAYOUT viewport height, tracked beside the visible one. The composer
   box's own maximum height is written in `dvh`, which the on-screen keyboard
   does not shrink (#983), so the ceiling needs both numbers: the visible one
   says what fits above the keyboard, this one says how tall the composer's own
   scroll box is allowed to be (#1483). */
function useLayoutViewportHeight(active: boolean): number {
  return useSyncExternalStore(active ? subscribeViewport : noViewportSubscription, () => window.innerHeight, () => 800);
}

/* The visible area can also move without changing size: Safari pans it to reach
   the caret, and tells the visual viewport's `scroll`. */
function subscribeVisibleArea(onChange: () => void) {
  const stop = subscribeViewport(onChange);
  const visual = window.visualViewport;
  visual?.addEventListener("scroll", onChange);
  return () => {
    stop();
    visual?.removeEventListener("scroll", onChange);
  };
}

/**
 * The on-screen keyboard's overlap with the layout viewport (#983): how much of
 * a full-height (100dvh) surface's bottom the keyboard covers when the browser
 * refuses to shrink the layout viewport (iOS Safari), less what the browser
 * has panned into view (`useKeyboardPan`). The mobile focus root pads this
 * away so the composer's controls stay above the keyboard and the browser
 * never scrolls the window to reach the focused field. Zero whenever the two
 * viewports agree — keyboard closed, resizes-content honored, no
 * visualViewport, desktop — so every other layout is byte-identical.
 */
export function useKeyboardInset(): number {
  return useSyncExternalStore(subscribeVisibleArea, () => keyboardInset(window.innerHeight, window.visualViewport) - keyboardPan(window.innerHeight, window.visualViewport), () => 0);
}

/** How much of a full-height surface's top the browser has panned out of sight
    with the keyboard up. A surface pads it beside `useKeyboardInset`, and what
    it holds is then exactly the visible area, wherever that was left. */
export function useKeyboardPan(): number {
  return useSyncExternalStore(subscribeVisibleArea, () => keyboardPan(window.innerHeight, window.visualViewport), () => 0);
}

/**
 * Keeps the page itself at its top. A full-height phone surface is the whole
 * page, so a page scroll is only ever the browser's, left behind by its reach
 * for the focused field, and shows as an empty band above the keyboard. A pan
 * that outlives the keyboard is the same thing and is asked back once; with
 * the keyboard up Safari may need the pan, so the surface pads it.
 */
export function usePageAtTop(): void {
  useEffect(() => {
    const settle = () => {
      const visual = window.visualViewport;
      if (visual && Math.abs(visual.scale - 1) > 0.01) return;
      const leftOver = keyboardInset(window.innerHeight, visual) === 0 && (visual?.offsetTop ?? 0) >= 1;
      if (window.scrollY > 0 || leftOver) window.scrollTo(0, 0);
    };
    const stop = subscribeVisibleArea(settle);
    window.addEventListener("scroll", settle);
    return () => {
      stop();
      window.removeEventListener("scroll", settle);
    };
  }, []);
}

export interface ComposerStatus {
  /** `info` is a neutral/pending tone (e.g. a message held for a migration). */
  kind: "ok" | "err" | "info";
  text: string;
}

export interface UseComposerOptions {
  /** Suspend view-local viewport listeners while delivery remains mounted. */
  viewActive?: boolean;
  /** The draft's initial text, read once on mount (e.g. a persisted draft or a
      seeded prompt). Passed as a lazy initializer so it runs a single time. */
  initialText: () => string;
  /** Persist the draft after every edit; called with "" when the draft empties
      so each caller can drop its own storage key. */
  persistText: (value: string) => void;
  /** Delivers the current draft with the caller's own send semantics. The hook
      only invokes it from the one-tap voice path; the form/Enter path reads it
      back off the returned object. */
  submit: (overrideText?: string) => void | Promise<void>;
  /** An extra reason the fields are locked beyond a send/voice in flight (e.g.
      a draft pane waiting on the agent it just spawned). Folds into
      `fieldsDisabled` and `canSend` exactly like the in-flight flags. */
  disabled?: boolean;
  imageCapability?: RuntimeImageCapability | null;
  /** Whether this composer can deliver a non-image attachment (issue #1224):
      the pane composer writes it to the conversation's inbox and names its path
      in the message, so it takes any file. A composer without that road refuses
      one by name instead of dropping it. */
  acceptFiles?: boolean;
  /** The project a streamed upload is made for (the conversation's). */
  uploadProject?: string;
  /** An attachment held outside this hook's tray (the task composer's
      upload-on-add store) is unfinished or failed: Send waits for it as it does
      for the tray's own. */
  blocked?: boolean;
  /** Whether an in-flight delivery locks the text field. Queue-first composers
      (issue #561) pass `false`: a submitted message is already in the durable
      queue, so the input must stay typable while it is delivered — there is no
      long-lived "sending" state holding the draft hostage. */
  holdInputWhileBusy?: boolean;
  /** How many surfaces the accessory region above the field holds right now —
      a docked call, the native queue, sends awaiting an answer, receipts of the
      ones that failed (#1629). They share this composer's ONE bounded box with
      the field, so the field's ceiling stops short of the room they need to
      stay reachable, and hands it back the moment they are gone. */
  accessorySurfaces?: number;
  /** The conversation box this composer is laid out in, in px, from
      `useComposerBox`. Zero is "not measured": the ceiling is the fixed cap
      then, which is also what an unbounded box gets, because the form's own
      percentage budget does not resolve there either. */
  boxHeight?: number;
  /** What the form may take so the transcript keeps its floor, measured from
      the box's own rows (`useComposerBox`); null where the box holds no
      transcript, whose budget is then a share of `boxHeight`. */
  boxBudget?: number | null;
  /** Rows drawn inside the composer's box besides the field and the
      accessory region — the phone's undelivered chip and own-message
      navigator (2026-10-11) — whose height comes off the field's ceiling. */
  innerRows?: number;
  /** Whether the caller's phone box grows by the staged pictures' row
      (`MOBILE_STAGED_STRIP_PX`) while any are staged. Then the transcript
      gives that row up and the field keeps the height it had without them;
      `stripRoom` is how much the box grows right now. */
  stripGrowsBox?: boolean;
  /** The draft's own storage key. Dictation keeps a recording's audio in this
      browser under it until a transcription succeeds, so the retry is offered by
      this composer, also after a reload. Without one no audio is kept. */
  dictationScope?: string;
}

/**
 * The composer state machine shared by the pane composer and the spawn draft:
 * the ref-backed draft with persistence, dictation wiring (batch + realtime
 * overlay), image attachments, the auto-growing textarea measurement, one-tap
 * voice send, and the busy/status/canSend derivations. Each caller keeps its
 * own delivery (`submit`) and its own surrounding chrome; everything below the
 * text lives in `ComposerBar`.
 */
export function useComposer({ initialText, persistText, submit, disabled = false, imageCapability = null, acceptFiles = false, uploadProject, blocked = false, holdInputWhileBusy = true, viewActive = true, accessorySurfaces = 0, boxHeight = 0, boxBudget = null, innerRows = 0, stripGrowsBox = false, dictationScope }: UseComposerOptions) {
  /* A remount mid-typing (column reshuffles, draft handovers) restores the
     draft from storage; the ref always holds the latest text so async
     dictation callbacks append to what the user typed meanwhile instead of
     overwriting it.

     The draft is NOT React state of whoever called this hook. A keystroke
     re-rendered the owner of that state, which for the pane composer is the
     6,000-line `ConversationComposerCore` subtree, once per character. The text lives in
     the ref and tells its readers through `subscribeText`: the textarea
     (`ComposerBar`) subscribes to the text itself, and the owner subscribes only
     to the one derived fact it renders from, whether there is anything to send. */
  const [initialDraft] = useState(initialText);
  const textRef = useRef(initialDraft);
  const draft = textRef;
  const draftRevision = useRef(0);
  const textListeners = useRef(new Set<() => void>());
  const subscribeText = useCallback((onChange: () => void) => {
    textListeners.current.add(onChange);
    return () => { textListeners.current.delete(onChange); };
  }, []);
  const getText = useCallback(() => draft.current, [draft]);
  const publishText = useCallback((next: string) => {
    draftRevision.current += 1;
    draft.current = next;
    for (const listener of [...textListeners.current]) listener();
  }, [draft]);
  const setText = (value: string | ((prev: string) => string)) => {
    const next = typeof value === "function" ? value(draft.current) : value;
    publishText(next);
    persistText(next);
  };
  /* The field shows realtime dictation's unfinished words after the draft. An
     edit read from the field becomes the draft without them; an edit that
     changed them is refused (false), because the provider still owns them. */
  const liveTextRef = useRef("");
  const setFieldText = (value: string): boolean => {
    const next = draftFromLiveField(value, liveTextRef.current);
    if (next === null) return false;
    setText(next);
    return true;
  };
  /* The draft as a render input for the owner: only whether there is any text,
     because that is all the owner's render reads of it. */
  const readHasText = () => draft.current.trim() !== "";
  const hasText = useSyncExternalStore(subscribeText, readHasText, readHasText);

  const [busy, setBusy] = useState(false);
  const [voiceSending, setVoiceSending] = useState(false);
  const [status, setStatus] = useState<ComposerStatus | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  /* IME-safe input across live board/feed refreshes (issue #272). While an IME
     composition is in flight — every word on a mobile keyboard: CJK, Cyrillic,
     autocorrect, emoji — the browser suppresses React's controlled-input change
     event, so the `text` state falls behind the half-composed DOM value. A
     background board/feed refresh then re-renders this controlled textarea, and
     React re-asserts the stale `text` over the field: the composition is wiped
     and the caret jumps to the end mid-word.

     The mirror must read the field in the browser's own order. `compositionupdate`
     fires BEFORE the engine applies that step's composed value to the field, so
     reading `el.value` there captures the previous value and still lags a step
     behind (the exact clobber). The native `input` event — which every engine
     fires on each composition step, unlike the unreliable synthetic
     composition events — fires AFTER the value is applied, so reading `el.value`
     there mirrors the true half-composed DOM value into the draft. A refresh
     then re-renders identical text and never disturbs the caret. Outside a
     composition React's own onChange already owns the value, so the input
     listener is gated on an in-flight composition to avoid double-persisting
     each keystroke; `compositionend` does the authoritative final sync some
     engines omit a trailing change for and clears the gate. The listeners
     outlive any single render, so they read the latest `setText` through a ref
     kept current in an effect.

     Attached through a callback ref rather than a mount-time effect: the voice
     card's `ComposerBar` moves between the card and the floating PiP document
     mid-call, which remounts the textarea while this hook stays put — a one-shot
     effect would leave the new element without its IME mirror. */
  const setTextRef = useRef(setFieldText);
  useLayoutEffect(() => { setTextRef.current = setFieldText; });
  const detachInput = useRef<(() => void) | null>(null);
  /* The field as a render input, so a remounted one is sized on arrival: the
     autosize below otherwise re-measures only when the text changes, and a
     fresh empty field kept its one default row under a two-line placeholder
     (the phone's composer right after a rotation). */
  const [field, setField] = useState<HTMLTextAreaElement | null>(null);
  const attachInput = useCallback((el: HTMLTextAreaElement | null) => {
    detachInput.current?.();
    detachInput.current = null;
    inputRef.current = el;
    setField(el);
    if (!el) return;
    let composing = false;
    const onCompositionStart = () => { composing = true; };
    const onInput = () => { if (composing) setTextRef.current(el.value); };
    const onCompositionEnd = () => { composing = false; setTextRef.current(el.value); };
    el.addEventListener("compositionstart", onCompositionStart);
    el.addEventListener("input", onInput);
    el.addEventListener("compositionend", onCompositionEnd);
    detachInput.current = () => {
      el.removeEventListener("compositionstart", onCompositionStart);
      el.removeEventListener("input", onInput);
      el.removeEventListener("compositionend", onCompositionEnd);
    };
  }, []);

  /* Grow ceiling: the desktop keeps its fixed ~6-row cap; the phone budgets
     against the live VISIBLE viewport height so the field can open into a tall
     multi-line input and re-measures on rotation/resize (issue #177 item 3).
     With the on-screen keyboard up the visible viewport is roughly half the
     screen — budgeting against the full layout height there grew the field
     past what fits above the keyboard and pushed the picker/send controls out
     of view (#983); on a short rotated viewport even the 160px cap overflows,
     so the ceiling yields the chrome's share first and shrinks below it.
     The LAYOUT height goes in beside it because the composer box's own cap is
     written in `dvh`, which the keyboard leaves alone: with the keyboard DOWN
     the visible viewport says the field has room it does not have, and the
     field grew until the tools row holding Stop fell out of its own box
     (#1483). The card composer now budgets the same way against the box it is
     in — the conversation is a card of whatever height the board gave it, not
     the screen — and both take the accessory region's reserve off the top, so
     a grown draft cannot squeeze a surface the operator still has to reach
     (#1629). One rule, two boxes. And on both the box itself takes no more
     than the transcript's floor leaves it (2026-10-11). */
  const isMobile = useIsMobile(viewActive);
  const viewportH = useViewportHeight(viewActive);
  const layoutH = useLayoutViewportHeight(viewActive);
  const attachments = useImageAttachments({
    onError: (message) => setStatus({ kind: "err", text: message }),
    onAdded: () => setStatus(null),
    imageCapability,
    acceptFiles,
    uploadProject,
  });

  /* A caller whose phone box grows by the staged strip (`stripGrowsBox`) has
     that row from the transcript, so it costs the field nothing in the box. */
  const stripRoom = isMobile && stripGrowsBox && attachments.attachments.length > 0 ? MOBILE_STAGED_STRIP_PX : 0;
  const ceiling = isMobile
    ? mobileComposerCeiling(viewportH, layoutH, accessorySurfaces, boxBudget, innerRows, stripRoom)
    : cardComposerCeiling(boxHeight, accessorySurfaces, boxBudget === null ? null : boxBudget - innerRows);
  /* On the phone the field stops at a whole line, so the top line of a long
     draft is never cut by the field's edge. */
  const maxPx = useMemo(() => {
    if (!isMobile || !field) return ceiling;
    const style = field.ownerDocument.defaultView?.getComputedStyle(field);
    if (!style) return ceiling;
    const chrome = style.boxSizing === "border-box"
      ? parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth)
      : 0;
    return wholeLineCeiling(ceiling, parseFloat(style.lineHeight), chrome);
  }, [isMobile, field, ceiling]);

  /* `live` is a segment of a dictation still under way: it lands while the
     operator may be reading back, so a field they scrolled by hand stays. */
  const insertSpoken = (spoken: string, live = false) => {
    /* An operator editing inside the typed draft while dictation continues
       keeps the caret there; the words are appended after it. */
    const field = inputRef.current;
    const editing = field && field.ownerDocument.activeElement === field
      && Math.max(field.selectionStart, field.selectionEnd) < draft.current.trimEnd().length
      ? [field.selectionStart, field.selectionEnd, field.selectionDirection] as const : null;
    const reading = live && field && scrolledByHand(field) ? field.scrollTop : null;
    setText((prev) => (prev ? prev.trimEnd() + " " + spoken : spoken));
    setStatus(null);
    /* After the state-driven value updates, drop the caret at the end and
       scroll the newest words into view — an insert always follows the text,
       so the batch/unclaimed transcript never lands off-screen.

       `preventScroll` is what keeps that promise to the field alone (#1483):
       an unqualified focus() lets the browser scroll every ancestor to bring
       the field into view, and dictation calls this on EVERY segment, so each
       chunk yanked the operator's viewport back up — off the Stop control they
       had just scrolled down to reach. The field's own scrollTop below shows
       the newest words without moving anything outside the textarea. */
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      if (editing && el === field && el.ownerDocument.activeElement === el) {
        /* Only a caret the new text pushed to the end is brought back: one the
           operator has moved since is theirs. */
        if (caretAtEnd(el.selectionStart, el.selectionEnd, el.value.length)) el.setSelectionRange(...editing);
        return;
      }
      el.focus({ preventScroll: true });
      const end = el.value.length;
      el.setSelectionRange(end, end);
      el.scrollTop = reading !== null && el === field && scrolledByHand(el) ? reading : el.scrollHeight;
    });
  };
  /* onUnclaimedText catches the cap auto-stop, whose transcript no stop()
     promise waits for — it goes into the input for review, never auto-sent.
     onLiveCommit lands realtime segments in the draft while still talking. */
  /* A retried transcription replaces the words a failure kept in the field for the
     same audio, where they still stand unedited; otherwise it is appended. */
  const replaceSpoken = (text: string, shown: string) => {
    const current = draft.current;
    const at = shown ? current.lastIndexOf(shown) : -1;
    if (at < 0) { if (text) insertSpoken(text); return; }
    if (text && text !== shown) setText(current.slice(0, at) + text + current.slice(at + shown.length));
    setStatus(null);
  };
  const dictation = useDictation({
    onError: (message) => setStatus({ kind: "err", text: message }),
    onUnclaimedText: (text) => insertSpoken(text),
    onLiveCommit: (text) => insertSpoken(text, true),
    onRecoveredText: replaceSpoken,
    scope: dictationScope,
  });
  useLayoutEffect(() => { liveTextRef.current = dictation.liveText; });

  /* Realtime dictation overlays the in-flight transcript on the draft; the
     draft itself stays clean until stop() resolves and insertSpoken appends
     the final text, so the two never double up. The textarea composes the
     overlay with the live draft (`ComposerBar`).

     Grow-to-max plus pin-to-newest also runs there, beside the text it
     measures (`autosize`): while a live dictation overlays the draft the field
     pins to the bottom on every update so the latest spoken words stay visible;
     while typing it pins only when the caret is at the end. */
  const autosize = useMemo(
    () => ({ active: viewActive, field, maxPx, pinned: Boolean(dictation.liveText), liveTail: dictation.liveText.length }),
    [viewActive, field, maxPx, dictation.liveText],
  );

  /* The Send button and Enter read `canSend`; dictation and a surface's own
     menu actions do not, so each asks this before it takes the draft: a send
     with a slot unfinished or failed would leave without it. The reason is the
     line already standing under the field. */
  const attachmentsUnsent = () => attachments.attachmentsRef.current.some((slot) => slot.status !== "ready");
  const submitDraft = (overrideText?: string) => (attachmentsUnsent() ? undefined : submit(overrideText));

  /* One-tap voice send: stop the recording in flight, wait for the transcript,
     append it to whatever is already typed, then hand off to submit — no
     second tap on a separate send button. A transcription failure leaves the
     typed text untouched and never submits; useDictation already reported the
     error through onError above. The orchestration lives in a pure, injected
     helper (`performVoiceSend`) so the "same submit as click/Enter" unification
     is provable without a leaky useDictation module mock (round-1 P1#1). The
     draft is read live through the ref: realtime commits and typing may have
     grown it while this closure's render was in flight. */
  const stopAndSend = () => performVoiceSend({
    busy,
    voiceSending,
    setVoiceSending,
    stop: dictation.stop,
    currentText: () => textRef.current,
    setText,
    submit: submitDraft,
  });

  const dictationRecording = dictation.phase === "rec";
  const dictationBusy = dictation.phase === "busy";
  const fieldsDisabled = (holdInputWhileBusy && busy) || voiceSending || disabled;
  /* An attachment still decoding, or one that failed to read, blocks Send with a
     visible reason (issue #419): a send now would silently drop that image, so
     the composer waits for every slot to settle (or be removed/retried). */
  const attachmentsBlocked = blocked || attachments.hasReading || attachments.hasError;
  const canSend =
    !fieldsDisabled && !dictationBusy && !attachmentsBlocked
    && (dictationRecording || hasText || attachments.images.length > 0 || attachments.files.length > 0);

  return {
    /* Whether the draft holds anything but whitespace — the only fact about the
       text the owner renders from. The text itself is `textRef.current`. */
    hasText,
    textRef,
    draftRevision,
    subscribeText,
    getText,
    setText,
    /* Applies an edit read from the field, which may show dictation's
       unfinished words after the draft; false when the edit changed them. */
    setFieldText,
    /* Restores an already-persisted draft from outside (a link-arrow drop)
       without re-persisting it through setText. */
    setTextState: publishText,
    autosize,
    inputRef,
    /* The textarea's ref: keeps `inputRef` current AND (re)wires the IME mirror,
       so the field keeps working after a move between documents. */
    attachInput,
    status,
    setStatus,
    busy,
    setBusy,
    voiceSending,
    dictation,
    attachments,
    stripRoom,
    insertSpoken,
    stopAndSend,
    submit: submitDraft,
    attachmentsUnsent,
    dictationRecording,
    dictationBusy,
    fieldsDisabled,
    canSend,
    attachmentsBlocked,
  };
}

export type UseComposerReturn = ReturnType<typeof useComposer>;
