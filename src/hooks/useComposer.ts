"use client";

import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { useImageAttachments } from "@/components/imageAttachments";
import { usePhoneVoiceLive } from "@/components/voiceCompanion/phoneVoiceStore";
import { performVoiceSend } from "@/hooks/composerVoiceSend";
import { fieldInteraction, readingBack } from "@/hooks/useAutosizePinned";
import { useDictation } from "@/hooks/useDictation";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useMeasuredHeight } from "@/hooks/useMeasuredHeight";
import { usePhoneField } from "@/hooks/usePhoneField";
import { cardComposerCeiling, caretAtEnd, keyboardInset, keyboardPan, PHONE_LINE_PX, visibleViewportHeight, wholeLineCeiling } from "@/lib/composerScroll";
import { composeLiveField, draftFromLiveField, speechPrefix } from "@/lib/composerLiveOverlay";
import { getLocale, translate } from "@/lib/i18n";
import { dictationAudioStore } from "@/lib/transcribe/dictationAudioStore";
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
/**
 * The on-screen keyboard's overlap with the layout viewport (#983): how much of
 * a full-height (100dvh) surface the keyboard covers when the browser refuses
 * to shrink the layout viewport (iOS Safari). The mobile focus root pads this
 * away so the composer's controls stay above the keyboard and the browser
 * never scrolls the window to reach the focused field. Zero whenever the two
 * viewports agree — keyboard closed, resizes-content honored, no
 * visualViewport, desktop — so every other layout is byte-identical.
 */
export function useKeyboardInset(): number {
  return useSyncExternalStore(subscribePan, () => keyboardInset(window.innerHeight, window.visualViewport), () => 0);
}

// A pan can move the visible area without changing the keyboard's height.
function subscribePan(onChange: () => void) {
  const stop = subscribeViewport(onChange);
  const visual = window.visualViewport;
  visual?.addEventListener("scroll", onChange);
  return () => {
    stop();
    visual?.removeEventListener("scroll", onChange);
  };
}

export function useKeyboardPan(): number {
  return useSyncExternalStore(subscribePan, () => keyboardPan(window.innerHeight, window.visualViewport), () => 0);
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
  /** The conversation and its composer together, and the rows in it that never
      yield (`useComposerBox`): what the phone's field is measured against.
      Zero where this composer stands in no conversation. */
  boxColumn?: number;
  boxRows?: number;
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
export function useComposer({ initialText, persistText, submit, disabled = false, imageCapability = null, acceptFiles = false, uploadProject, blocked = false, holdInputWhileBusy = true, viewActive = true, accessorySurfaces = 0, boxHeight = 0, boxBudget = null, boxColumn = 0, boxRows = 0, dictationScope }: UseComposerOptions) {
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
  // An edit can remove a partial and a later recording can put the very same
  // characters back. Only an uninterrupted span can still be replaced.
  const readingPartials = useRef(Boolean(dictationScope && initialDraft));
  const editedBeforeRead = useRef(false);
  const pendingWords = useRef(new Map<string, { start: number; end: number } | null>());
  const publishText = useCallback((next: string) => {
    if (readingPartials.current && !next.startsWith(draft.current)) editedBeforeRead.current = true;
    for (const [id, span] of pendingWords.current) {
      if (span && !next.startsWith(draft.current.slice(0, span.end))) {
        pendingWords.current.set(id, null);
        void dictationAudioStore()?.forgetPosition(id);
      }
    }
    if (!next) { pendingWords.current.clear(); readingPartials.current = false; }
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
  // During composition the field still contains the overlay it started with.
  // Keep committed speech in the draft (including for recovery and remounts)
  // while each new IME input replaces only the part the keyboard owns.
  const lastInsert = useRef<{ revision: number; draftEnd: number; afterComposition?: boolean } | null>(null);
  const composition = useRef<{ value: string; live: string; spoken: string; draft: string } | null>(null);
  const setFieldText = (value: string, finished = false): boolean => {
    const ime = composition.current;
    if (ime) ime.value = value;
    if (finished) composition.current = null;
    const next = draftFromLiveField(value, ime?.live ?? liveTextRef.current, ime?.draft ?? draft.current);
    if (next === null) {
      if (ime) for (const listener of textListeners.current) listener();
      return !!ime && !finished;
    }
    // The IME owned the field when the words arrived. The first render
    // allowed to show them is this final revision, including its end caret.
    if (finished && ime && (ime.spoken || ime.live !== liveTextRef.current)) {
      lastInsert.current = { revision: draftRevision.current + 1, draftEnd: next.length, afterComposition: true };
    }
    setText(ime ? composeLiveField(next, ime.spoken) : next);
    return true;
  };
  /* The draft as a render input for the owner: only whether there is any text,
     because that is all the owner's render reads of it. */
  const readHasText = () => draft.current.trim() !== "";
  const hasText = useSyncExternalStore(subscribeText, readHasText, readHasText);

  const [busy, setBusy] = useState(false);
  const [voiceSending, setVoiceSending] = useState(false);
  // A second press can reach the same render before React disables the field.
  const voiceInFlight = useRef(false);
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
    const onCompositionStart = () => {
      composition.current = { value: el.value, live: liveTextRef.current, spoken: "", draft: textRef.current };
    };
    const onInput = () => { if (composition.current) setTextRef.current(el.value); };
    const onCompositionEnd = () => setTextRef.current(el.value, true);
    el.addEventListener("compositionstart", onCompositionStart);
    el.addEventListener("input", onInput);
    el.addEventListener("compositionend", onCompositionEnd);
    detachInput.current = () => {
      composition.current = null;
      el.removeEventListener("compositionstart", onCompositionStart);
      el.removeEventListener("input", onInput);
      el.removeEventListener("compositionend", onCompositionEnd);
    };
  }, []);

  const isMobile = useIsMobile(viewActive);
  const viewportH = useViewportHeight(viewActive);
  const attachments = useImageAttachments({
    onError: (message) => setStatus({ kind: "err", text: message }),
    onAdded: () => setStatus(null),
    imageCapability,
    acceptFiles,
    uploadProject,
  });

  const takeSpokenInsert = useCallback(() => {
    const insert = lastInsert.current;
    lastInsert.current = null;
    return insert?.revision === draftRevision.current ? insert : null;
  }, []);
  const insertSpoken = (spoken: string) => {
    /* An operator editing inside the typed draft while dictation continues
       keeps the caret there; the words are appended after it. */
    const field = inputRef.current;
    const active = field?.ownerDocument.activeElement;
    const editing = field && active === field && (field.selectionStart !== field.selectionEnd
      || field.selectionEnd < draft.current.length);
    const interaction = field && fieldInteraction(field);
    const prefix = speechPrefix(draft.current);
    const next = prefix + spoken;
    const revision = draftRevision.current + 1;
    const ime = composition.current;
    if (ime) ime.spoken = composeLiveField(ime.spoken, spoken);
    lastInsert.current = { revision, draftEnd: draft.current.length };
    setText(next);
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
    if (field && !editing && interaction !== null) requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el !== field || !el.isConnected || draftRevision.current !== revision || el.value !== next
        || el.ownerDocument.activeElement !== active || fieldInteraction(el) !== interaction || readingBack(el)
        || !caretAtEnd(el.selectionStart, el.selectionEnd, next.length)) return;
      el.focus({ preventScroll: true });
      const end = el.value.length;
      el.setSelectionRange(end, end);
      el.scrollTop = el.scrollHeight;
    });
    return prefix.length;
  };
  /* onUnclaimedText catches the cap auto-stop, whose transcript no stop()
     promise waits for — it goes into the input for review, never auto-sent.
     onLiveCommit lands realtime segments in the draft while still talking. */
  /* A retried transcription replaces the words a failure kept in the field for the
     same audio, where they still stand unedited; otherwise it is appended. */
  const trackPartial = (id: string, shown: string, at?: number) => {
    if (!shown) { pendingWords.current.delete(id); return; }
    if (pendingWords.current.has(id)) return;
    const valid = at !== undefined && Number.isSafeInteger(at) && at >= 0 && draft.current.startsWith(shown, at);
    pendingWords.current.set(id, valid ? { start: at, end: at + shown.length } : null);
    if (!valid && at !== undefined) void dictationAudioStore()?.forgetPosition(id);
  };
  const replaceSpoken = (text: string, shown: string, id: string) => {
    const at = pendingWords.current.get(id)?.start;
    pendingWords.current.delete(id);
    const current = draft.current;
    if (at === undefined || !current.startsWith(shown, at)) {
      insertSpoken(text);
      return;
    }
    if (text !== shown) setText(current.slice(0, at) + text + current.slice(at + shown.length));
    setStatus(null);
  };
  const dictation = useDictation({
    onError: (message, until) => {
      const error: ComposerStatus = { kind: "err", text: message };
      setStatus(error);
      void until?.then(() => setStatus(current => current === error ? null : current));
    },
    onUnclaimedText: insertSpoken,
    onLiveCommit: insertSpoken,
    onPendingText: trackPartial,
    onStoredRead: rows => {
      for (const { id, shownText, shownStart } of rows) {
        if (pendingWords.current.has(id)) continue;
        // An edit during the initial read may already have removed and
        // recreated the words before we learned their position.
        const edited = editedBeforeRead.current;
        if (edited && shownStart !== undefined) void dictationAudioStore()?.forgetPosition(id);
        trackPartial(id, shownText, edited ? undefined : shownStart);
      }
      readingPartials.current = false;
    },
    onRecoveredText: replaceSpoken,
    scope: dictationScope,
  });
  useLayoutEffect(() => { liveTextRef.current = dictation.liveText; });
  const getFieldValue = () => composition.current?.value ?? composeLiveField(draft.current, dictation.liveText);

  /* How tall the field may be. On the desktop it grows with its text up to what
     the conversation's share leaves inside the composer's own box. On the phone
     its height is one of two while the operator writes, and a few lines while
     they do not (`phoneField`). Both stop at a whole line, so the top line of a
     long draft is never cut by the field's edge. */
  const callLive = usePhoneVoiceLive();
  const phoneField = usePhoneField({
    active: viewActive && isMobile,
    column: boxColumn,
    rows: boxRows,
    visibleHeight: viewportH,
    surfaces: accessorySurfaces,
    dictating: dictation.phase === "rec" || dictation.phase === "busy",
    call: callLive,
  });
  const [waiting, setWaiting] = useState<HTMLElement | null>(null);
  const waitingHeight = useMeasuredHeight(isMobile ? null : waiting);
  const ceiling = cardComposerCeiling(boxHeight, accessorySurfaces, boxBudget === null ? null : boxBudget - waitingHeight);
  const cardMaxPx = useMemo(() => {
    const style = isMobile || !field ? null : field.ownerDocument.defaultView?.getComputedStyle(field);
    if (!style) return ceiling;
    const chrome = style.boxSizing === "border-box"
      ? parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth)
      : 0;
    return wholeLineCeiling(ceiling, parseFloat(style.lineHeight), chrome);
  }, [isMobile, field, ceiling]);
  const maxPx = isMobile ? phoneField.lines * PHONE_LINE_PX : cardMaxPx;
  const minPx = isMobile && phoneField.fixed ? maxPx : 0;

  /* Realtime dictation overlays the in-flight transcript on the draft; the
     draft itself stays clean until stop() resolves and insertSpoken appends
     the final text, so the two never double up. The textarea composes the
     overlay with the live draft (`ComposerBar`).

     Grow-to-max plus pin-to-newest also runs there, beside the text it
     measures (`autosize`): while a live dictation overlays the draft the field
     pins to the bottom on every update so the latest spoken words stay visible;
     while typing it pins only when the caret is at the end. */
  const autosize = useMemo(
    () => ({ active: viewActive, field, maxPx, minPx, pinned: Boolean(dictation.liveText), liveTail: dictation.liveText.length }),
    [viewActive, field, maxPx, minPx, dictation.liveText],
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
    busy: holdInputWhileBusy && busy,
    voiceSending: voiceInFlight.current,
    setVoiceSending: value => {
      voiceInFlight.current = value;
      setVoiceSending(value);
    },
    stop: () => dictation.stop("send"),
    currentText: () => textRef.current,
    setText,
    submit: text => {
      // A completed live recording can be silent. Check the draft as it stands after the drain.
      if (!text?.trim() && !attachments.imagesRef.current.length && !attachments.filesRef.current.length) {
        setStatus({ kind: "err", text: translate(getLocale(), "dictation.batch.noSpeech") });
        return;
      }
      return submitDraft(text);
    },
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
    takeSpokenInsert,
    subscribeText,
    getText,
    getFieldValue,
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
    /* The phone's field: its two heights, and what stands over it. */
    phoneField,
    /* What waits in the desktop's field, whose height the text gives up. */
    measureWaiting: isMobile ? phoneField.measureWaiting : setWaiting,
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
