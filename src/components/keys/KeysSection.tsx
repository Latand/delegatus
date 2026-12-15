"use client";

import { Check, ChevronRight, Copy, Eye, EyeOff, MoreHorizontal } from "lucide-react";
import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";

import { CopyButton, copyText } from "@/components/feed/CopyButton";
import { OpenAiServicesList, type ServiceFeature } from "@/components/keys/OpenAiServices";
import { CHATGPT_SETTINGS_URL, PASTE_LIMIT, PASTE_REFUSALS, PLAN_USAGE_URL, type PasteRefusal, type PlanStatus } from "@/lib/chatgptPlan/public";
import { KEYS_CHANGED_EVENT } from "@/components/keys/openKeys";
import { ValueField } from "@/components/keys/ValueField";
import { useCoarsePointer } from "@/hooks/useCoarsePointer";
import { loopbackPage, useLoopbackPage } from "@/hooks/useLoopbackPage";
import { useLocale } from "@/lib/i18n";
import {
  KEY_PROVIDER_NAME, maskedTail, maskKey, maskPastedLines, validKeyValue,
  type ImportConfirmation, type ImportPreview, type ImportRow, type KeyEntry, type KeyId, type KeysAnswer,
} from "@/lib/keys/shared";

/*
 * «Keys» (docs/design/keys-settings.md, Варіант 1 «Сторінка в меню»): every
 * key Delegatus reads, on one page of the header menu (the 232 px panel on the
 * desktop, the menu sheet on the phone), with «Import keys» as a page under it.
 *
 * The list carries states and masked values only. A value comes from
 * `POST /api/keys/<id>/reveal`, one request per press of the eye or of copy,
 * and copy puts it on the clipboard without putting it on screen. A revealed
 * value hides again after 30 s, and at once when the page or the menu closes.
 */


const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";

type Size = "menu" | "sheet";
type T = ReturnType<typeof useLocale>["t"];

/* ---- Reading and writing ------------------------------------------------ */

/** A save sent and not yet answered: its row shows `entry` meanwhile. */
interface Save { entry: KeyEntry; seq: number }

/** What a row does to the list while a save is in flight: show the saved state at once, and take it back if the save is refused. */
interface Optimism {
  hold: (entry: KeyEntry) => Save;
  /** The server took the save: its row (and only its row) becomes what the server answered. */
  accept: (save: Save, answer: KeysAnswer | null) => void;
  /** The server refused the save; the row goes back to its last confirmed state once none is in flight. True when it is the newest save of its row that has been answered. */
  refuse: (save: Save) => boolean;
  /** One row's answer to a write that waited for it. */
  confirm: (id: KeyId, answer: KeysAnswer) => void;
}

function useKeys() {
  const [answer, setAnswer] = useState<KeysAnswer | null>(null);
  const [failed, setFailed] = useState(false);
  /* The saves each row is still answering for, oldest first. The row shows the newest of them over `answer`, whose
     rows stay the last ones the server confirmed, so a refusal needs no copy of what the row was. */
  const pending = useRef(new Map<KeyId, Save[]>());
  const [overlay, setOverlay] = useState<ReadonlyMap<KeyId, KeyEntry>>(new Map());
  /* Counts saves sent: a list read that began before the latest one describes the keys from before it. */
  const sent = useRef(0);
  /* The newest save of each row the server has answered: an older save answering later cannot put its row back. */
  const accepted = useRef(new Map<KeyId, number>());
  /* A list read that began while saves were in flight was not adopted; it is repeated once none is. */
  const deferred = useRef(false);
  const publish = useCallback(() => {
    setOverlay(new Map([...pending.current].flatMap(([id, saves]) => saves.length ? [[id, saves[saves.length - 1].entry] as const] : [])));
  }, []);
  const drop = useCallback((save: Save) => {
    const saves = pending.current.get(save.entry.id) ?? [];
    const rest = saves.filter((candidate) => candidate !== save);
    if (rest.length) pending.current.set(save.entry.id, rest); else pending.current.delete(save.entry.id);
    return rest.length === 0 || rest[rest.length - 1].seq < save.seq;
  }, []);
  const mergeRow = useCallback((entry: KeyEntry) => {
    setAnswer((now) => now && { ...now, keys: now.keys.map((candidate) => candidate.id === entry.id ? entry : candidate) });
  }, []);
  const hold = useCallback((entry: KeyEntry): Save => {
    const save = { entry, seq: ++sent.current };
    pending.current.set(entry.id, [...(pending.current.get(entry.id) ?? []), save]);
    publish();
    return save;
  }, [publish]);
  const accept = useCallback((save: Save, next: KeysAnswer | null) => {
    drop(save);
    /* Only this row is taken from the answer: its other rows were read before saves that may have settled since. */
    if ((accepted.current.get(save.entry.id) ?? 0) < save.seq) {
      accepted.current.set(save.entry.id, save.seq);
      mergeRow(next?.keys.find((candidate) => candidate.id === save.entry.id) ?? save.entry);
    }
    publish();
  }, [drop, mergeRow, publish]);
  const refuse = useCallback((save: Save) => {
    const newest = drop(save);
    publish();
    /* A newer save the server has taken since makes this refusal old news. */
    return newest && (accepted.current.get(save.entry.id) ?? 0) < save.seq;
  }, [drop, publish]);
  const confirm = useCallback((id: KeyId, next: KeysAnswer) => {
    const entry = next.keys.find((candidate) => candidate.id === id);
    if (entry) mergeRow(entry);
  }, [mergeRow]);
  const optimism: Optimism = { hold, accept, refuse, confirm };
  const load = useCallback(() => {
    const began = sent.current;
    const quiet = pending.current.size === 0;
    if (quiet) deferred.current = false;
    return fetch("/api/keys", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const next = await response.json() as KeysAnswer;
        /* A save went out since this read began (or was in flight when it did); the answer to that save re-reads the list. */
        if (sent.current === began && quiet) setAnswer(next); else deferred.current = true;
        setFailed(false);
      })
      .catch(() => setFailed(true));
  }, []);
  useEffect(() => {
    if (overlay.size === 0 && deferred.current) void load();
  }, [overlay, load]);
  useEffect(() => {
    const read = () => { void load(); };
    read();
    window.addEventListener(KEYS_CHANGED_EVENT, read);
    return () => window.removeEventListener(KEYS_CHANGED_EVENT, read);
  }, [load]);
  const shown = useMemo(() => answer && (overlay.size ? { ...answer, keys: answer.keys.map((entry) => overlay.get(entry.id) ?? entry) } : answer), [answer, overlay]);
  return { answer: shown, failed, reload: load, optimism };
}

async function revealValue(id: KeyId, purpose: "reveal" | "copy"): Promise<string | null> {
  try {
    const response = await fetch(`/api/keys/${id}/reveal`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ purpose }), cache: "no-store" });
    if (!response.ok) return null;
    const body = await response.json() as { value?: unknown };
    return typeof body.value === "string" ? body.value : null;
  } catch { return null; }
}

/**
 * Copies a value fetched for this press. Safari keeps the tap's permission to
 * write the clipboard across the request only for a `ClipboardItem` whose data
 * is a promise; elsewhere, and over a plain-http origin, the value is fetched
 * and then copied through the app's own fallback.
 */
async function copyFetched(fetched: Promise<string | null>): Promise<boolean> {
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    try {
      const blob = fetched.then((value) => {
        if (value === null) throw new Error("no value");
        return new Blob([value], { type: "text/plain" });
      });
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
      return true;
    } catch { /* the fallback below */ }
  }
  const value = await fetched;
  return value !== null && copyText(value);
}

type WriteFailure = "invalid" | "telegram" | "failed";
type WriteResult = { ok: true; answer: KeysAnswer | null } | { ok: false; error: WriteFailure };

async function writeValue(id: KeyId, value: string): Promise<WriteResult> {
  try {
    const response = await fetch(`/api/keys/${id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ value }) });
    if (response.ok) {
      const answer = await response.json().catch(() => null) as KeysAnswer | null;
      return { ok: true, answer: answer && Array.isArray(answer.keys) ? answer : null };
    }
    const body = await response.json().catch(() => ({})) as { code?: unknown };
    return { ok: false, error: body.code === "invalid_key" ? "invalid" : body.code === "telegram_refused" ? "telegram" : "failed" };
  } catch { return { ok: false, error: "failed" }; }
}

/** «Remove» on the OpenAI row (docs/design/openai-key-services.md, contract K): the answer is the masked list, or null when the key stayed. */
async function removeValue(id: KeyId): Promise<KeysAnswer | null> {
  try {
    const response = await fetch(`/api/keys/${id}`, { method: "DELETE", cache: "no-store" });
    if (!response.ok) return null;
    const answer = await response.json().catch(() => null) as KeysAnswer | null;
    return answer && Array.isArray(answer.keys) ? answer : null;
  } catch { return null; }
}

export const keyName = (t: T, id: KeyId) => id === "telegram" ? t("keys.name.telegram") : KEY_PROVIDER_NAME[id];
const isSet = (entry: KeyEntry) => entry.source === "file" || entry.source === "env";

/* ---- The Settings row's state ----------------------------------------- */

/** «Задано 3 із 6» beside a dot: green while every read succeeds, amber when one failed. */
export function KeysStateWord({ size = "menu" }: { size?: Size }) {
  const { t } = useLocale();
  const { answer, failed } = useKeys();
  const set = answer?.keys.filter(isSet).length ?? 0;
  const tone = failed || answer?.keys.some((entry) => entry.source === "failed") ? "bg-warning" : set ? "bg-success" : "bg-muted";
  return (
    <span data-keys-state="" className={`inline-flex min-w-0 items-center gap-[5px] whitespace-nowrap font-medium text-muted ${size === "sheet" ? "text-label" : "text-[11px] leading-[14px]"}`}>
      <span aria-hidden className={`h-[7px] w-[7px] shrink-0 rounded-full ${tone}`} />
      <span className="truncate">{failed ? t("keys.state.failed") : answer ? t("keys.rowState", { set, total: answer.keys.length }) : "…"}</span>
    </span>
  );
}

/* ---- Pieces ------------------------------------------------------------ */

const DOT: Record<KeyEntry["source"], string> = {
  file: "bg-success",
  env: "bg-accent",
  missing: "bg-transparent shadow-[inset_0_0_0_1.5px_var(--color-muted)]",
  failed: "bg-warning",
};

const dotWords = (t: T, entry: KeyEntry) => entry.source === "file" ? t("keys.state.file")
  : entry.source === "env" ? t("keys.state.env", { variable: entry.variable })
  : entry.source === "failed" ? t("keys.state.failedHint")
  : t("keys.state.missing");

/*
 * The row's status: a dot whose short note says where the value comes from.
 * The note opens in the row's flow, under the line with the dot: a floating
 * bubble spilled out of the 232 px panel and covered the next row's buttons.
 */
function useDot() {
  const [open, setOpenState] = useState(false);
  const id = useId();
  /* The state as the next event sees it, before React renders; a mouse click pins the note until a press elsewhere. */
  const now = useRef(false);
  const pinned = useRef(false);
  const setOpen = useCallback((next: boolean) => { now.current = next; if (!next) pinned.current = false; setOpenState(next); }, []);
  const leave = useRef<number | null>(null);
  const hoverIn = useCallback(() => { if (leave.current !== null) window.clearTimeout(leave.current); leave.current = null; setOpen(true); }, [setOpen]);
  const hoverOut = useCallback(() => { if (leave.current !== null) window.clearTimeout(leave.current); leave.current = window.setTimeout(() => { leave.current = null; if (!pinned.current) setOpen(false); }, 150); }, [setOpen]);
  useEffect(() => () => { if (leave.current !== null) window.clearTimeout(leave.current); }, []);
  const pin = useCallback(() => { setOpen(true); pinned.current = true; }, [setOpen]);
  const isOpen = useCallback(() => now.current, []);
  return { open, setOpen, id, hoverIn, hoverOut, pin, isOpen };
}

function StatusDot({ entry, dot, coarse }: { entry: KeyEntry; dot: ReturnType<typeof useDot>; coarse: boolean }) {
  const { t } = useLocale();
  const ref = useRef<HTMLSpanElement>(null);
  const { open, setOpen } = dot;
  /* A tap focuses before it clicks: the click answers the state the press found, so a tap opens. */
  const openAtPress = useRef(false);
  const pressType = useRef("");
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => { if (!ref.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [open, setOpen]);
  return (
    <span
      ref={ref}
      role="button"
      tabIndex={0}
      data-keys-dot={entry.source}
      aria-label={t("keys.dotAria", { name: keyName(t, entry.id), state: dotWords(t, entry) })}
      aria-expanded={open}
      aria-describedby={open ? dot.id : undefined}
      className={`relative inline-flex shrink-0 items-center justify-center rounded-full ${FOCUS} ${coarse ? "h-11 w-11" : "h-4 w-4 before:absolute before:-inset-1.5 before:content-['']"}`}
      onPointerEnter={(event) => { if (event.pointerType === "mouse") dot.hoverIn(); }}
      onPointerLeave={(event) => { if (event.pointerType === "mouse") dot.hoverOut(); }}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
      onPointerDown={(event) => { openAtPress.current = dot.isOpen(); pressType.current = event.pointerType; }}
      onClick={(event) => {
        event.stopPropagation();
        if (pressType.current === "mouse") dot.pin(); else setOpen(!openAtPress.current);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") { event.stopPropagation(); setOpen(false); }
        else if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setOpen(!dot.isOpen()); }
      }}
    >
      <span aria-hidden className={`h-[7px] w-[7px] rounded-full ${DOT[entry.source]}`} />
    </span>
  );
}

/** The dot's note, in the row under the line it belongs to. */
function DotNote({ entry, dot }: { entry: KeyEntry; dot: ReturnType<typeof useDot> }) {
  const { t } = useLocale();
  if (!dot.open) return null;
  return (
    <span role="tooltip" id={dot.id}
      onPointerEnter={(event) => { if (event.pointerType === "mouse") dot.hoverIn(); }}
      onPointerLeave={(event) => { if (event.pointerType === "mouse") dot.hoverOut(); }}
      className="block rounded-control border border-border bg-raised px-2.5 py-1.5 text-label leading-4 text-primary shadow-1">
      <span data-keys-pop={entry.source}>{dotWords(t, entry)}</span>
    </span>
  );
}

function IconButton({ label, onClick, pressed, children, data, coarse, buttonRef, disabled }: {
  label: string; onClick: React.MouseEventHandler<HTMLButtonElement>; pressed?: boolean; disabled?: boolean; children: ReactNode; data: Record<string, string>; coarse: boolean; buttonRef?: React.Ref<HTMLButtonElement>;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      {...data}
      className={`inline-flex shrink-0 items-center justify-center rounded-control text-muted hover:bg-sunken hover:text-primary ${FOCUS} ${coarse ? "h-11 w-11" : "h-7 w-7"} ${pressed ? "bg-sunken text-primary" : ""}`}
    >
      {children}
    </button>
  );
}

/** A row's ⋯ opens in the row's flow, under the ⋯, so no edge of it lands on the next row's icons. */
function RowMenu({ anchor, items, onClose, full }: { anchor: HTMLElement; items: { label: string; run: () => void; data: string }[]; onClose: () => void; full: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const coarse = useCoarsePointer();
  useEffect(() => {
    const away = (event: PointerEvent) => { if (!ref.current?.contains(event.target as Node) && !anchor.contains(event.target as Node)) onClose(); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); anchor.focus(); } };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", key, true);
    ref.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    return () => { document.removeEventListener("pointerdown", away, true); document.removeEventListener("keydown", key, true); };
  }, [anchor, onClose]);
  return (
    <div ref={ref} role="menu" data-keys-menu="" className={`rounded-control border border-border bg-raised p-1 shadow-1 ${full ? "" : "w-max self-end"}`}>
      {items.map((item) => (
        <button key={item.data} type="button" role="menuitem" data-keys-menu-item={item.data}
          className={`flex w-full items-center whitespace-nowrap rounded-control px-2 text-left font-semibold text-primary hover:bg-sunken ${FOCUS} ${coarse ? "min-h-11 text-body" : "min-h-[30px] text-[12px]"}`}
          onClick={() => { onClose(); item.run(); }}>
          {item.label}
        </button>
      ))}
    </div>
  );
}

/**
 * The field behind «Replace» and «Add»: write-only, emptied on every submit,
 * never filled from a saved key. `onSave` answers the refusal to show while
 * the field stays open, or null once the row has taken the save over.
 */
function KeyValueEditor({ entry, size, initialError, onSave, onCancel }: {
  entry: KeyEntry; size: Size; initialError: WriteFailure | null;
  onSave: (value: string) => Promise<WriteFailure | null>; onCancel: () => void;
}) {
  const { t } = useLocale();
  const coarse = useCoarsePointer();
  const input = useRef<HTMLInputElement>(null);
  const [has, setHas] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<WriteFailure | null>(initialError);
  useEffect(() => { input.current?.focus(); }, []);
  const name = keyName(t, entry.id);
  const control = coarse ? "min-h-11 text-body" : size === "menu" ? "h-7 text-[11.5px]" : "h-8 text-ui";
  const placeholder = entry.id === "openrouter" ? "sk-or-v1-…" : entry.id === "openai" ? "sk-…" : undefined;
  const save = async () => {
    const value = input.current?.value ?? "";
    if (input.current) input.current.value = "";
    setHas(false);
    setBusy(true);
    const refused = await onSave(value);
    setBusy(false);
    if (refused) setError(refused);
  };
  return (
    <div data-keys-field={entry.id} className="flex w-full flex-col gap-1">
      {/* In the 232 px panel the field takes the whole line and its buttons go under it. */}
      <form className={`flex w-full gap-1 ${size === "menu" ? "flex-wrap items-center" : ""}`} onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <ValueField ref={input} maxLength={4096} aria-label={t("keys.fieldAria", { name })} disabled={busy}
          placeholder={placeholder}
          onChange={(event) => { setHas(Boolean(event.target.value.trim())); setError(null); }}
          onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onCancel(); } }}
          className={`${control} min-w-0 flex-1 ${size === "menu" ? "basis-full" : ""} rounded-control border bg-canvas px-2 font-mono text-primary placeholder:text-muted ${FOCUS} ${error ? "border-danger" : "border-border"}`} />
        <button type="submit" disabled={!has || busy} data-keys-save=""
          className={`${control} shrink-0 whitespace-nowrap rounded-control border border-border bg-card px-2.5 font-semibold text-primary hover:bg-sunken disabled:opacity-45 ${FOCUS}`}>{t("keys.save")}</button>
        <button type="button" data-keys-cancel="" onClick={onCancel}
          className={`shrink-0 whitespace-nowrap px-1 font-semibold text-secondary underline underline-offset-2 hover:text-primary ${FOCUS} ${coarse ? "min-h-11 text-label" : size === "menu" ? "text-[11px]" : "text-label"}`}>{t("keys.cancel")}</button>
      </form>
      {error ? (
        <p role="alert" data-keys-error={error} className={`w-full leading-snug text-danger ${coarse ? "text-label" : "text-[11px]"}`}>
          {error === "invalid" ? t("keys.invalid", { name }) : error === "telegram" ? t("keys.telegramRefused") : t("keys.failed")}
        </p>
      ) : null}
    </div>
  );
}

/* ---- One key ------------------------------------------------------------ */

type Note = { kind: "copied" | "masked" | "saved" | "removed"; text: string } | null;

function useRowActions(entry: KeyEntry, optimism: Optimism) {
  const { t } = useLocale();
  /* A value is shown only for the key it was revealed for: a saved replacement hides it. */
  const [revealed, setRevealed] = useState<{ value: string; masked: string | null } | null>(null);
  const value = revealed && revealed.masked === entry.masked ? revealed.value : null;
  const setValue = useCallback((next: string | null) => setRevealed(next === null ? null : { value: next, masked: entry.masked }), [entry.masked]);
  const [note, setNote] = useState<Note>(null);
  const [editing, setEditing] = useState(false);
  /* The refusal a save met after the row had already taken it: the field comes back with it. */
  const [editError, setEditError] = useState<WriteFailure | null>(null);
  const timer = useRef<number | null>(null);
  /* Every answer to a reveal belongs to the press that asked for it: Hide, a changed key, a save and leaving the page end it. */
  const epoch = useRef(0);
  /* The epoch of the reveal request on its way, null when none. */
  const revealing = useRef<number | null>(null);
  const flash = (next: Note) => {
    setNote(next);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setNote(null), 2000);
  };
  useEffect(() => {
    if (value === null) return;
    const hide = window.setTimeout(() => setValue(null), 30_000);
    return () => window.clearTimeout(hide);
  }, [value, setValue]);
  /* A value revealed for another key is dropped for good, not hidden: the mask coming back must not bring it back. */
  if (revealed && revealed.masked !== entry.masked) setRevealed(null);
  useEffect(() => { epoch.current += 1; }, [entry.masked]);
  useEffect(() => () => { epoch.current += 1; if (timer.current !== null) window.clearTimeout(timer.current); }, []);
  const toggle = async () => {
    if (value !== null) { epoch.current += 1; setValue(null); return; }
    /* A second press before the answer asks for what is already on its way. */
    if (revealing.current === epoch.current) return;
    const mine = ++epoch.current;
    revealing.current = mine;
    const answer = await revealValue(entry.id, "reveal");
    if (revealing.current === mine) revealing.current = null;
    if (epoch.current === mine) setValue(answer);
  };
  const copy = async (text: string) => { if (await copyFetched(revealValue(entry.id, "copy"))) flash({ kind: "copied", text }); };
  const copyMasked = async (text: string) => { if (entry.masked && await copyText(entry.masked)) flash({ kind: "masked", text }); };
  const cancelEdit = () => { setEditing(false); setEditError(null); };
  const open = () => { setEditError(null); setEditing(true); };
  const saved = () => flash({ kind: "saved", text: t("keys.savedNote", { name: keyName(t, entry.id) }) });

  /**
   * Saves a typed value. A key the server needs no one else's word for shows
   * as saved at once (the optimistic entry, the editor closed) and is taken
   * back, with the field and the reason, if the save is refused. The bot's
   * token is checked with Telegram first, so its field waits for the answer.
   */
  const save = async (typed: string): Promise<WriteFailure | null> => {
    const trimmed = typed.trim();
    if (!validKeyValue(entry.id, trimmed)) return "invalid";
    /* A replaced key's old value is gone from the page for good, and a reveal still on its way is void. */
    epoch.current += 1;
    setRevealed(null);
    if (entry.id === "telegram") {
      const result = await writeValue(entry.id, typed);
      if (!result.ok) return result.error;
      if (result.answer) optimism.confirm(entry.id, result.answer);
      window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));
      cancelEdit(); saved();
      return null;
    }
    const shown: KeyEntry = { ...entry, source: "file", masked: maskKey(entry.id, trimmed) };
    const save = optimism.hold(shown);
    cancelEdit(); saved();
    void writeValue(entry.id, typed).then((result) => {
      if (result.ok) {
        optimism.accept(save, result.answer);
        window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));
      } else if (optimism.refuse(save)) {
        if (timer.current !== null) window.clearTimeout(timer.current);
        setNote(null);
        setEditError(result.error);
        setEditing(true);
      }
    });
    return null;
  };
  /* Removing waits for the server: it cannot be taken back, so the row shows nothing removed until it is. */
  const [removal, setRemoval] = useState<"confirm" | "busy" | "failed" | null>(null);
  const askRemove = () => setRemoval("confirm");
  const cancelRemove = () => setRemoval(null);
  const remove = async () => {
    setRemoval("busy");
    epoch.current += 1;
    setRevealed(null);
    const answer = await removeValue(entry.id);
    if (!answer) { setRemoval("failed"); return; }
    setRemoval(null);
    optimism.confirm(entry.id, answer);
    flash({ kind: "removed", text: t("keys.removedNote") });
    window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));
  };
  return { value, note, editing, editError, open, cancelEdit, toggle, copy, copyMasked, save, removal, askRemove, cancelRemove, remove };
}

function KeyRow({ entry, size, staging, owner, focus, focusSeq, optimism }: { entry: KeyEntry; size: Size; staging: boolean; owner: boolean; focus: boolean; focusSeq: number; optimism: Optimism }) {
  const { t } = useLocale();
  const coarse = useCoarsePointer();
  const name = keyName(t, entry.id);
  const actions = useRowActions(entry, optimism);
  const dot = useDot();
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const firstButton = useRef<HTMLButtonElement>(null);
  const set = isSet(entry);
  const writable = owner && !staging && entry.source !== "env";
  const sheet = size === "sheet";
  /* Opened from a place that asked for this key: an unset key opens its field, a set one takes focus on its first button.
     Each request runs once, from the state the row has when it arrives; the row's own Cancel and Escape are not a request. */
  const asked = useRef({ set, writable, open: actions.open });
  useEffect(() => {
    asked.current = { set, writable, open: actions.open };
  });
  useEffect(() => {
    if (!focus) return;
    if (!asked.current.set && asked.current.writable) asked.current.open();
    else firstButton.current?.focus();
  }, [focus, focusSeq]);
  const glyph = coarse ? "h-[18px] w-[18px]" : "h-3.5 w-3.5";
  const icons = owner && set ? (
    <>
      <IconButton buttonRef={firstButton} coarse={coarse} label={actions.value === null ? t("keys.reveal", { name }) : t("keys.hide", { name })} pressed={actions.value !== null} onClick={() => void actions.toggle()} data={{ "data-keys-eye": entry.id }}>
        {actions.value === null ? <Eye className={glyph} aria-hidden /> : <EyeOff className={glyph} aria-hidden />}
      </IconButton>
      <IconButton coarse={coarse} label={t("keys.copy", { name })} onClick={() => void actions.copy(t("keys.copiedShort"))} data={{ "data-keys-copy": entry.id }}>
        {actions.note?.kind === "copied" ? <Check className={`${glyph} text-success`} aria-hidden /> : <Copy className={glyph} aria-hidden />}
      </IconButton>
      <button type="button" aria-label={t("keys.more", { name })} title={t("keys.more", { name })} aria-haspopup="menu" aria-expanded={menuAnchor !== null} data-keys-more={entry.id}
        onClick={(event) => { const anchor = event.currentTarget; setMenuAnchor((open) => open ? null : anchor); }}
        className={`inline-flex shrink-0 items-center justify-center rounded-control text-muted hover:bg-sunken hover:text-primary ${FOCUS} ${coarse ? "h-11 w-11" : "h-7 w-7"} ${menuAnchor ? "bg-sunken text-primary" : ""}`}>
        <MoreHorizontal className={glyph} aria-hidden />
      </button>
    </>
  ) : null;
  const addButton = writable && !set && !actions.editing ? (
    <button ref={firstButton} type="button" data-keys-add={entry.id} onClick={actions.open}
      className={`shrink-0 whitespace-nowrap rounded-control border border-border bg-card font-semibold text-primary hover:bg-sunken ${FOCUS} ${coarse ? "min-h-11 px-3.5 text-body" : "h-7 px-2.5 text-[11.5px]"}`}>
      {entry.source === "failed" ? t("keys.replace") : t("keys.add")}
    </button>
  ) : null;
  const menuItems = [
    { label: t("keys.copyMasked"), data: "masked", run: () => void actions.copyMasked(t("keys.copiedMasked", { masked: maskedTail(entry.masked ?? "") })) },
    ...(writable ? [{ label: t("keys.replace"), data: "replace", run: actions.open }] : []),
    /* Only the OpenAI key has a designed removal: the features moved to it run on their previous providers again. */
    ...(writable && entry.id === "openai" && entry.source === "file" ? [{ label: t("keys.remove"), data: "remove", run: actions.askRemove }] : []),
  ];
  const noteLine = actions.note ? (
    <span role="status" data-keys-note={actions.note.kind} className="min-w-0 truncate font-medium text-success">{actions.note.text}</span>
  ) : null;
  const stateWords = entry.source === "missing" ? t("keys.state.missing") : entry.source === "failed" ? t("keys.state.failedShort") : null;
  /* On a touch screen the dot is a 44 px cell of its own at the row's start; elsewhere it leads the second line. */
  const statusDot = <StatusDot entry={entry} dot={dot} coarse={coarse} />;
  const second = noteLine ?? (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {coarse ? null : statusDot}
      {stateWords ? <span className={entry.source === "failed" ? "truncate text-warning" : "truncate"}>{stateWords}</span>
        : owner ? <span className="truncate"><span data-keys-masked={entry.id} className="font-mono">{maskedTail(entry.masked ?? "")}</span>{entry.source === "env" && sheet ? <span data-keys-env-tail="">{` · ${t("keys.state.envShort")}`}</span> : null}</span>
        : <span className="truncate">{entry.source === "env" ? t("keys.state.envSource") : t("keys.state.file")}</span>}
    </span>
  );
  return (
    <div data-keys-row={entry.id} data-keys-source={entry.source} data-settings-unit="" className={`flex flex-col ${sheet ? "gap-2 px-4 py-2" : "gap-1 rounded-control px-2 py-1"}`}>
      <div className={`flex items-center gap-1 ${sheet ? "min-h-11" : "min-h-[34px]"}`}>
        {coarse ? <span className="-ml-3 flex shrink-0">{statusDot}</span> : null}
        <span className="flex min-w-0 flex-1 flex-col gap-px">
          <span className={`truncate font-semibold text-primary text-body ${sheet ? "leading-5" : "leading-[18px]"}`}>{name}
            {/* The 232 px panel has no room after the masked tail: a key set by a variable says so after its name. */}
            {entry.source === "env" && owner && !sheet ? <span data-keys-env-tail="" className="text-ui font-medium text-muted">{` · ${t("keys.state.envShort")}`}</span> : null}</span>
          <span className={`flex min-w-0 font-medium text-muted ${sheet ? "text-label leading-4" : "text-ui leading-4"}`}>{second}</span>
        </span>
        {icons}{addButton}
      </div>
      {menuAnchor ? <RowMenu anchor={menuAnchor} items={menuItems} onClose={() => setMenuAnchor(null)} full={!sheet} /> : null}
      <DotNote entry={entry} dot={dot} />
      {actions.value !== null ? (
        <div data-keys-revealed={entry.id} className="flex flex-col gap-0.5">
          <code className={`block select-all break-all rounded-control border border-border bg-sunken font-mono text-primary ${sheet ? "px-3 py-2 text-ui leading-5" : "px-2 py-1 text-[11px] leading-[15px]"}`}>{actions.value}</code>
          <span className={`text-muted ${sheet ? "text-label" : "text-[10.5px]"}`}>{t("keys.revealHides")}</span>
        </div>
      ) : null}
      {actions.editing ? <KeyValueEditor entry={entry} size={size} initialError={actions.editError} onSave={actions.save} onCancel={actions.cancelEdit} /> : null}
      {actions.removal ? <RemoveQuestion size={size} busy={actions.removal === "busy"} failed={actions.removal === "failed"} onRemove={() => void actions.remove()} onCancel={actions.cancelRemove} /> : null}
    </div>
  );
}

const planEndpoint = "/api/chatgpt-plan";
const openPlanLink = (url: string) => window.open(url, "_blank", "noopener,noreferrer");
const authorizeLink = (value: string | undefined) => {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.origin === "https://auth.openai.com" && !url.username && !url.password ? url.href : undefined;
  } catch { return undefined; }
};

function useChatGPTPlan(open: boolean) {
  const [status, setStatus] = useState<PlanStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [actionFailed, setActionFailed] = useState(false);
  const [manualUrl, setManualUrl] = useState<string>();
  /*
   * The last refusal of a pasted address lives here, beside the status, so it
   * outlasts the field: a paste after a succession or a Cancel in another tab
   * is refused, the next status read ends the attempt, and the field unmounts.
   * The row then still says why and what to do next until the next action.
   */
  const [pasteRefusal, setPasteRefusal] = useState<PasteRefusal | "failed">();
  const generation = useRef(0);
  const writing = useRef(false);
  const load = useCallback(async () => {
    const reading = ++generation.current;
    try {
      const response = await fetch(planEndpoint, { cache: "no-store" });
      if (!response.ok) throw new Error("status unavailable");
      const next: PlanStatus = await response.json();
      if (reading === generation.current && !writing.current) {
        setStatus(next);
        setFailed(false);
      }
    } catch {
      if (reading === generation.current && !writing.current) {
        setStatus(previous => previous?.state === "connecting" ? previous : { state: "error" });
        setFailed(true);
      }
    }
  }, []);
  const connecting = status?.state === "connecting";
  useEffect(() => {
    if (!open || busy) return;
    let stopped = false;
    let timer: number;
    const next = () => {
      timer = window.setTimeout(() => void load().finally(() => { if (connecting && !stopped) next(); }), connecting ? 2_000 : 0);
    };
    next();
    return () => { stopped = true; window.clearTimeout(timer); generation.current++; };
  }, [open, busy, connecting, load]);
  const post = (body: Record<string, string>) => fetch(planEndpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  /*
   * Drops the saved registration OpenAI rejected, ahead of a new sign-in. The
   * server refuses with `invalid_request` when it holds no such registration
   * (a first sign-in was the rejected one), and the sign-in then starts as is.
   */
  const dropRejectedRegistration = async () => {
    const response = await post({ action: "replace-registration" });
    if (response.ok) return;
    const { reason } = await response.json().catch(() => ({})) as { reason?: unknown };
    if (reason !== "invalid_request") throw new Error("action refused");
  };
  const action = async (action: "sign-in" | "sign-in-again" | "enable-plan" | "cancel" | "acknowledge" | "sign-out") => {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setActionFailed(false);
    setManualUrl(undefined);
    setPasteRefusal(undefined);
    const signingIn = action === "sign-in" || action === "sign-in-again" || action === "enable-plan";
    /*
     * A browser on another computer opens no tab yet. Its sign-in ends on an
     * error page, so the row first says what to expect and shows the tunnel to
     * this attempt's port; the person then opens the page from the row's link.
     */
    const remote = !loopbackPage();
    // Open from the click itself so the asynchronous request survives popup blockers.
    let tab: Window | null = null;
    try {
      if (signingIn && !remote) {
        tab = window.open("about:blank", "_blank");
        if (tab) tab.opener = null;
      }
      if (action === "sign-in-again") await dropRejectedRegistration();
      const response = await (action === "sign-out" ? fetch(planEndpoint, { method: "DELETE" })
        : post({ action: action === "sign-in-again" ? "sign-in" : action }));
      if (!response.ok) throw new Error("action refused");
      if (signingIn) {
        const started = await response.json() as { authorizeUrl?: string; callbackPort?: number };
        const url = authorizeLink(started.authorizeUrl);
        if (!url) throw new Error("authorization unavailable");
        if (tab && !tab.closed) tab.location.replace(url); else if (!remote) setManualUrl(url);
        setStatus({ state: "connecting", awaitingCallback: true, callbackPort: started.callbackPort, pendingAuthorizeUrl: url });
      } else if (action === "acknowledge") {
        setStatus(previous => previous && { ...previous, acknowledged: true });
      } else setStatus(null);
    } catch {
      tab?.close();
      setActionFailed(true);
    } finally {
      writing.current = false;
      setBusy(false);
    }
  };
  /** Sends the address of the page the browser reached after sign-in; `pasteRefusal` then says why it was refused, if it was. */
  const paste = async (address: string) => {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setActionFailed(false);
    setPasteRefusal(undefined);
    let refusal: PasteRefusal | "failed" | undefined;
    try {
      const response = await fetch(planEndpoint, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "paste", address }) });
      if (!response.ok) {
        const reason: unknown = (await response.json().catch(() => ({})) as { reason?: unknown }).reason;
        refusal = PASTE_REFUSALS.find(candidate => candidate === reason) ?? "failed";
      }
    } catch { refusal = "failed"; } finally {
      writing.current = false;
      setBusy(false);
    }
    setPasteRefusal(refusal);
    await load();
  };
  const clearPasteRefusal = useCallback(() => setPasteRefusal(undefined), []);
  return { status, busy, failed, actionFailed, action, paste, pasteRefusal, clearPasteRefusal, manualUrl, load };
}

/**
 * The address of the page a browser on another computer reaches after
 * sign-in. Shown whenever an attempt still waits for its callback, because
 * whether the browser is local cannot be told reliably. The field is
 * write-only and empties when sent. `remote` has its instruction above the row's
 * buttons and adds a clipboard button; a refused clipboard leaves the field to
 * the person's own paste.
 */
function PlanAddressPaste({ size, remote, plan: { busy, paste, pasteRefusal: refusal, clearPasteRefusal } }: { size: Size; remote: boolean; plan: ReturnType<typeof useChatGPTPlan> }) {
  const { t } = useLocale();
  const coarse = useCoarsePointer();
  const input = useRef<HTMLInputElement>(null);
  const fieldId = useId();
  const [has, setHas] = useState(false);
  const [clipboard, setClipboard] = useState<"denied" | "empty">();
  const control = coarse ? "min-h-11 text-body" : size === "menu" ? "h-7 text-[11.5px]" : "h-8 text-ui";
  const send = async () => {
    const value = input.current?.value ?? "";
    if (input.current) input.current.value = "";
    setHas(false);
    setClipboard(undefined);
    await paste(value);
  };
  const fromClipboard = async () => {
    clearPasteRefusal();
    let text: string | undefined;
    // Absent on a plain-HTTP address, and refused when the person or the browser says no.
    try { text = (await navigator.clipboard.readText()).trim(); } catch { /* the field below takes a manual paste */ }
    const field = input.current;
    if (!field) return;
    if (text) {
      field.value = text.slice(0, PASTE_LIMIT);
      setHas(true);
    }
    setClipboard(text ? undefined : text === undefined ? "denied" : "empty");
    field.focus();
  };
  const button = `${control} shrink-0 whitespace-nowrap rounded-control border border-border bg-card px-2.5 font-semibold text-primary hover:bg-sunken disabled:opacity-45 ${FOCUS}`;
  return (
    <div data-chatgpt-plan-paste="" className="flex w-full flex-col gap-1">
      {remote ? null : <p className="text-ui text-secondary">{t("chatgptPlan.paste.hint")}</p>}
      <label htmlFor={fieldId} className="text-ui font-semibold text-primary">{t("chatgptPlan.paste.label")}</label>
      {/* An address is long: the field takes the whole line at every size and its button goes under it. */}
      <form className="flex w-full flex-wrap items-center gap-1" onSubmit={(event) => { event.preventDefault(); void send(); }}>
        <ValueField ref={input} id={fieldId} maxLength={PASTE_LIMIT} disabled={busy} placeholder="http://127.0.0.1:…"
          onChange={(event) => { setHas(Boolean(event.target.value.trim())); setClipboard(undefined); clearPasteRefusal(); }}
          className={`${control} min-w-0 flex-1 basis-full rounded-control border bg-canvas px-2 font-mono text-primary placeholder:text-muted ${FOCUS} ${refusal ? "border-danger" : "border-border"}`} />
        {remote ? <button type="button" disabled={busy} data-chatgpt-plan-clipboard="" onClick={() => void fromClipboard()} className={button}>{t("chatgptPlan.paste.clipboard")}</button> : null}
        <button type="submit" disabled={!has || busy} data-chatgpt-plan-paste-submit="" className={button}>{t("chatgptPlan.paste.submit")}</button>
      </form>
      {clipboard ? <p role="status" data-chatgpt-plan-clipboard-state={clipboard} className="text-ui text-warning">{t(`chatgptPlan.paste.clipboard.${clipboard}`)}</p> : null}
      {refusal ? <PasteRefusalLine refusal={refusal} /> : null}
    </div>
  );
}

/**
 * The way to finish without pasting: a tunnel from this browser's computer to
 * the port the current attempt listens on, so the 127.0.0.1 page loads. The
 * SSH name of the server is not known here (Delegatus's public address can
 * belong to a proxy), so the command leaves a placeholder. It holds the port
 * alone, nothing of the sign-in itself.
 */
function PlanTunnel({ port }: { port: number }) {
  const { t } = useLocale();
  const command = `ssh -N -L ${port}:127.0.0.1:${port} <server>`;
  return (
    <div data-chatgpt-plan-tunnel={port} className="flex w-full flex-col gap-1">
      <p className="text-ui text-secondary">{t("chatgptPlan.remote.tunnel")}</p>
      <div className="flex w-full items-center gap-1">
        <code className="block min-w-0 flex-1 select-all whitespace-pre-wrap break-words rounded-control bg-sunken px-2 py-1 font-mono text-ui leading-5 text-primary">{command}</code>
        <CopyButton text={command} label={t("chatgptPlan.remote.copyTunnel")} />
      </div>
    </div>
  );
}

function PasteRefusalLine({ refusal }: { refusal: PasteRefusal | "failed" }) {
  const { t } = useLocale();
  return <p role="alert" data-chatgpt-plan-paste-refusal={refusal} className="text-ui text-warning">
    {refusal === "failed" ? t("chatgptPlan.failed") : t(`chatgptPlan.reason.${refusal}`)}
  </p>;
}

const visiblePlanReasons = ["declined", "account_mismatch", "registration_incomplete",
  "credential_file", "host_file", "expired", "retry_later", "busy", "not_eligible", "request_invalid", "policy_denied"] as const;

function ChatGPTPlanRow({ size, owner, plan }: { size: Size; owner: boolean; plan: ReturnType<typeof useChatGPTPlan> }) {
  const { t } = useLocale();
  const coarse = useCoarsePointer();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const remote = !useLoopbackPage();
  const { status, busy, failed, actionFailed, action, pasteRefusal, manualUrl, load } = plan;
  // `LLV_CHATGPT_PLAN_CLIENT_ID=off`: the person who set it turned the row off.
  if (!status || status.state === "off") return null;
  const { reason } = status;
  const state: Exclude<PlanStatus["state"], "off"> = status.state;
  const explanation = visiblePlanReasons.find(candidate => candidate === reason);
  // A rejected registration says its one sentence in place of the state, and its one button replaces it and signs in.
  const rejected = state === "reconnect_required" && reason === "client_rejected";
  const sheet = size === "sheet";
  const connected = state === "connected";
  const modelMissing = connected && status.planModels?.voiceBackend === false;
  const waiting = state === "connecting" && status.awaitingCallback === true;
  const remoteWaiting = remote && waiting;
  // A local page opened its tab from the click and keeps a link only when the browser blocked it. A remote page opens
  // the waiting attempt's page from the status, so the link survives a reload and follows an attempt another tab started.
  const ownPage = remote ? (waiting ? authorizeLink(status.pendingAuthorizeUrl) : undefined) : manualUrl;
  const authenticationUrl = state === "connecting" ? authorizeLink(status.authorizeUrl) ?? ownPage : undefined;
  const canStart = state === "not_connected" || state === "reconnect_required" || state === "plan_disabled";
  const canSignOut = connected || state === "plan_disabled" || state === "reconnect_required" || state === "plan_limit" || state === "retry_later";
  const button = `${coarse ? "min-h-11 text-label" : "min-h-7 text-ui"} self-start rounded-control px-2 py-1 font-semibold disabled:opacity-60 ${FOCUS}`;
  const items = [
    { label: t("chatgptPlan.manage"), data: "plan-usage", run: () => openPlanLink(PLAN_USAGE_URL) },
    { label: t("chatgptPlan.signOut"), data: "plan-sign-out", run: () => void action("sign-out") },
  ];
  /* On a touch screen the key rows lead with a 44 px status cell; this row has none and starts where their names do. */
  const box = sheet ? `gap-2 py-2 pr-4 ${coarse ? "pl-[52px]" : "pl-4"}` : `gap-1 rounded-control py-1 pr-2 ${coarse ? "pl-11" : "pl-2"}`;
  return (
    <div data-keys-row="chatgpt-plan" data-chatgpt-plan-state={state} data-settings-unit="" className={`flex flex-col ${box}`}>
      <div className={`flex items-center gap-1 ${sheet ? "min-h-11" : "min-h-[34px]"}`}>
        <div className="flex min-w-0 flex-1 flex-col gap-px">
          <span className="font-semibold text-body text-primary">{t("chatgptPlan.title")}</span>
          <span className={`break-words font-medium leading-4 ${owner && rejected ? "text-warning" : "text-muted"} ${sheet ? "text-label" : "text-ui"}`} role="status">
            {!owner ? t("chatgptPlan.ownerOnly") : rejected ? t("chatgptPlan.reason.client_rejected") : modelMissing ? t("chatgptPlan.modelMissing") : remoteWaiting ? t("chatgptPlan.remote.state") : t(`chatgptPlan.state.${state}`)}
            {owner && !rejected && status.account?.email ? <> · {status.account.email}</> : null}
          </span>
        </div>
        {owner && canSignOut ? <IconButton label={t("chatgptPlan.menu")} coarse={coarse} disabled={busy}
          onClick={event => setAnchor(anchor ? null : event.currentTarget)} data={{ "data-chatgpt-plan-menu": "" }}>
          <MoreHorizontal className="h-4 w-4" aria-hidden />
        </IconButton> : null}
      </div>
      {owner && canSignOut && anchor ? <RowMenu anchor={anchor} items={items} onClose={() => setAnchor(null)} full={!sheet} /> : null}
      {owner && state === "not_connected" && reason !== "declined" ? <p data-chatgpt-plan-intro="" className="text-ui text-secondary">{t("chatgptPlan.intro")}</p> : null}
      {owner && explanation ?
        <p role="status" className="text-ui text-warning">{t(`chatgptPlan.reason.${explanation}`)}</p> : null}
      {/* The attempt ended under the field: the reason stays above the button that starts a new one. */}
      {owner && canStart && pasteRefusal === "paste_no_attempt" ? <PasteRefusalLine refusal={pasteRefusal} /> : null}
      {owner && canStart ? <button data-chatgpt-plan-start="" type="button" className={`${button} bg-brand text-on-brand`} disabled={busy}
        onClick={() => void action(state === "plan_disabled" ? "enable-plan" : rejected ? "sign-in-again" : "sign-in")}>
        {t(state === "plan_disabled" ? "chatgptPlan.enable" : rejected ? "chatgptPlan.signInAgain" : "chatgptPlan.continue")}
      </button> : null}
      {owner && remoteWaiting ? <p data-chatgpt-plan-remote="" className="text-ui text-primary">{t("chatgptPlan.remote.hint")}</p> : null}
      {/* The tunnel has to run before the sign-in page opens, so it reads before that link. */}
      {owner && remoteWaiting && status.callbackPort ? <PlanTunnel port={status.callbackPort} /> : null}
      {owner && state === "connecting" ? (
        <div className="flex flex-wrap gap-1">
          {authenticationUrl ? <a data-chatgpt-plan-open="" className={`${button} ${remoteWaiting ? "inline-flex items-center bg-brand text-on-brand" : "underline"}`} href={authenticationUrl} target="_blank" rel="noopener noreferrer">
            {t(remoteWaiting ? "chatgptPlan.remote.open" : "chatgptPlan.continue")}</a> : null}
          <button type="button" className={`${button} border border-border`} disabled={busy} onClick={() => void action("cancel")}>{t("keys.cancel")}</button>
        </div>
      ) : null}
      {owner && waiting ? <PlanAddressPaste size={size} remote={remote} plan={plan} /> : null}
      {owner && connected && !modelMissing && !status.acknowledged ? (
        <div className="flex flex-col gap-1">
          <p className="text-ui text-secondary">{t("chatgptPlan.firstUse")}</p>
          <button type="button" className={`${button} border border-border`} disabled={busy} onClick={() => void action("acknowledge")}>{t("chatgptPlan.acknowledge")}</button>
        </div>
      ) : null}
      {owner && status.revocationConfirmed === false ? (
        <p className="text-ui text-warning">{t("chatgptPlan.revocation")} <a className="underline" target="_blank" rel="noopener noreferrer" href={CHATGPT_SETTINGS_URL}>{t("chatgptPlan.settings")}</a></p>
      ) : null}
      {actionFailed ? <p role="alert" className="text-ui text-warning">{t("chatgptPlan.failed")}</p> : null}
      {failed ? <p role="alert" className="text-ui text-warning">{t("chatgptPlan.failed")} <button type="button" className="underline" onClick={() => void load()}>{t("keys.retry")}</button></p> : null}
    </div>
  );
}

/** The one line that asks before the OpenAI key is removed, in the row's flow under its line. */
function RemoveQuestion({ size, busy, failed, onRemove, onCancel }: { size: Size; busy: boolean; failed: boolean; onRemove: () => void; onCancel: () => void }) {
  const { t } = useLocale();
  const coarse = useCoarsePointer();
  const go = useRef<HTMLButtonElement>(null);
  useEffect(() => { go.current?.focus(); }, []);
  const control = coarse ? "min-h-11 text-body" : size === "menu" ? "h-7 text-[11.5px]" : "h-8 text-ui";
  return (
    <div data-keys-remove="" className="flex w-full flex-col gap-1">
      <p className={`leading-snug text-secondary ${coarse ? "text-label" : "text-[11.5px]"}`}>{t("keys.removeConfirm")}</p>
      <div className="flex flex-wrap items-center gap-1">
        <button ref={go} type="button" data-keys-remove-go="" disabled={busy} aria-busy={busy || undefined} onClick={onRemove}
          onKeyDown={(event) => { if (event.key === "Escape" && !busy) { event.stopPropagation(); onCancel(); } }}
          className={`${control} shrink-0 whitespace-nowrap rounded-control bg-danger px-2.5 font-semibold text-white hover:opacity-90 disabled:opacity-60 ${FOCUS}`}>{t("keys.remove")}</button>
        <button type="button" data-keys-remove-cancel="" disabled={busy} onClick={onCancel}
          className={`shrink-0 whitespace-nowrap px-1 font-semibold text-secondary underline underline-offset-2 hover:text-primary disabled:opacity-60 ${FOCUS} ${coarse ? "min-h-11 text-label" : size === "menu" ? "min-h-6 text-[11px]" : "min-h-6 text-label"}`}>{t("keys.cancel")}</button>
      </div>
      {failed ? <p role="alert" data-keys-remove-error="" className={`w-full leading-snug text-danger ${coarse ? "text-label" : "text-[11px]"}`}>{t("keys.removeFailed")}</p> : null}
    </div>
  );
}

/* ---- Notices ------------------------------------------------------------ */

function Notices({ answer, failed, reload, size }: { answer: KeysAnswer | null; failed: boolean; reload: () => void; size: Size }) {
  const { t } = useLocale();
  const coarse = useCoarsePointer();
  const box = size === "menu" ? "px-2 py-1.5 text-[11.5px] leading-snug" : "px-3 py-2.5 text-body";
  return (
    <>
      {failed ? (
        <div role="alert" data-keys-failed="" className={`flex flex-col items-start gap-1.5 rounded-control bg-warning-soft text-primary ${box}`}>
          <span>{t("keys.loadFailed")}</span>
          <button type="button" onClick={reload} className={`rounded-control border border-border bg-card px-2.5 font-semibold text-primary hover:bg-sunken ${FOCUS} ${coarse ? "min-h-11 text-body" : "h-7 text-[11.5px]"}`}>{t("keys.retry")}</button>
        </div>
      ) : null}
      {answer?.staging ? <p data-keys-staging="" className={`rounded-control bg-sunken text-secondary ${box}`}>{t("keys.staging")}</p> : null}
      {answer && !answer.owner ? <p data-keys-member="" className={`rounded-control bg-sunken text-secondary ${box}`}>{t("keys.member")}</p> : null}
    </>
  );
}

/* ---- The page ----------------------------------------------------------- */

/** The keys page of the header menu; `onImport` opens the import page under it, `focusKey` the key a place asked for, `focusSeq` which request it was (the same key asked twice opens twice). */
export function KeysMenuPage({ size = "menu", onImport, onOpenService, focusKey = null, focusSeq = 0 }: {
  size?: Size; onImport: () => void; focusKey?: KeyId | null; focusSeq?: number;
  /** Opens one feature's provider page; the features the OpenAI key can serve list under its row when given. */
  onOpenService?: (feature: ServiceFeature) => void;
}) {
  const { t } = useLocale();
  const { answer, failed, reload, optimism } = useKeys();
  const plan = useChatGPTPlan(!!answer);
  const [copied, setCopied] = useState<number | null>(null);
  const sheet = size === "sheet";
  const copyAll = async () => {
    let count = 0;
    const text = fetch("/api/keys/export", { method: "POST", headers: { "content-type": "application/json" }, body: "{}", cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) return null;
        const body = await response.json() as { text?: unknown; count?: unknown };
        count = typeof body.count === "number" ? body.count : 0;
        return typeof body.text === "string" ? body.text : null;
      })
      .catch(() => null);
    if (await copyFetched(text)) setCopied(count);
  };
  const row = sheet
    ? "flex min-h-11 w-full items-center gap-3 px-4 text-left text-body font-semibold text-primary active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40"
    : `flex w-full min-h-10 items-center gap-2 rounded-control px-2 py-1.5 text-left text-body font-semibold text-primary hover:bg-sunken ${FOCUS}`;
  return (
    <div data-keys-page="" className={`flex flex-col font-normal ${sheet ? "pb-4" : "pb-1"}`}>
      <div className={`flex flex-col empty:hidden ${sheet ? "gap-2 px-4 pt-2" : "gap-1.5 px-2"}`}><Notices answer={answer} failed={failed} reload={() => void reload()} size={size} /></div>
      <div data-keys-list="" className="flex flex-col">
        {answer?.keys.map((entry) => (
          <Fragment key={entry.id}>
            <KeyRow entry={entry} size={size} staging={answer.staging} owner={answer.owner} focus={entry.id === focusKey} focusSeq={focusSeq} optimism={optimism} />
            {entry.id === "openai" ? <ChatGPTPlanRow size={size} owner={answer.owner} plan={plan} /> : null}
            {entry.id === "openai" && onOpenService ? <OpenAiServicesList size={size} onOpen={onOpenService}
              planActive={answer.owner && plan.status?.state === "connected" && plan.status.planModels?.voiceBackend !== false} /> : null}
          </Fragment>
        ))}
      </div>
      {answer?.owner ? (
        <div className="mt-1 flex flex-col border-t border-border pt-1">
          <button type="button" data-keys-copy-all="" data-settings-unit="" className={row} onClick={() => void copyAll()}>
            <span className="min-w-0 flex-1 truncate">{t("keys.copyAll")}</span>
          </button>
          {copied !== null ? <p role="status" data-keys-copied-all="" className={`${sheet ? "px-4 pb-1 text-label" : "px-2 pb-1 text-ui leading-snug"} font-medium text-success`}>{t("keys.copiedAll", { count: copied })}</p> : null}
          {answer.staging ? null : (
            <button type="button" data-keys-open-import="" data-settings-unit="" className={row} onClick={onImport}>
              <span className="min-w-0 flex-1 truncate">{t("keys.import")}</span>
              <ChevronRight data-settings-chevron="" className="h-4 w-4 shrink-0 text-muted" aria-hidden />
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
}

/* ---- Import ------------------------------------------------------------- */

const VERDICT: Record<ImportRow["kind"], string> = {
  new: "text-success", replaces: "text-warning", same: "text-muted", env: "text-muted", invalid: "text-danger",
};

const verdictText = (t: T, row: ImportRow, menu: boolean) => row.kind === "replaces"
  ? row.was ? t("keys.import.replaces", { was: maskedTail(row.was) }) : t("keys.import.replacesUnread")
  : row.kind === "env" ? t(menu ? "keys.import.envShort" : "keys.import.env")
  : t(`keys.import.${row.kind}`);

async function postImport(body: { text: string; confirm?: ImportConfirmation }): Promise<Response | null> {
  try { return await fetch("/api/keys/import", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store" }); }
  catch { return null; }
}

/**
 * «Import keys»: the pasted NAME=value lines show masked at once, the server
 * answers what each one would do, and nothing is written until «Apply»,
 * which confirms exactly the rows the preview showed (design §7).
 */
export function KeysImportPage({ size = "menu" }: { size?: Size }) {
  const { t } = useLocale();
  const coarse = useCoarsePointer();
  const [text, setText] = useState("");
  /* The server's preview of the text it was asked about: a later text, or none, shows no stale answer. */
  const [answered, setAnswered] = useState<{ text: string; preview: ImportPreview | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ saved: number; failed: KeyId[] } | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const menu = size === "menu";
  const small = menu ? "text-[11px] leading-[15px]" : "text-label";
  const nameSize = menu ? "text-[12px]" : coarse ? "text-body" : "text-ui";

  useEffect(() => {
    if (!text.trim()) return;
    let current = true;
    void postImport({ text }).then(async (response) => {
      const preview = response?.ok ? await response.json() as ImportPreview : null;
      if (current) setAnswered({ text, preview });
    });
    return () => { current = false; };
  }, [text]);
  const shown = text.trim() && answered?.text === text ? answered : null;
  const preview = shown?.preview ?? null;
  const previewFailed = shown !== null && shown.preview === null;

  const writes = preview?.rows.filter((row) => row.kind === "new" || row.kind === "replaces") ?? [];
  const apply = async () => {
    if (!writes.length || busy) return;
    const confirm: ImportConfirmation = {};
    for (const row of writes) confirm[row.id] = row.kind === "replaces" ? { kind: "replaces", revision: row.revision ?? null } : { kind: "new" };
    setBusy(true);
    const response = await postImport({ text, confirm });
    setBusy(false);
    const outcome = response?.ok ? await response.json() as { saved: KeyId[]; unconfirmed: KeyId[]; failed: { id: KeyId }[] } : null;
    setText("");
    setDone(outcome ? { saved: outcome.saved.length, failed: [...outcome.unconfirmed, ...outcome.failed.map((entry) => entry.id)] } : { saved: 0, failed: writes.map((row) => row.id) });
    window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));
  };
  const again = () => { setText(""); setDone(null); window.setTimeout(() => area.current?.focus(), 0); };

  return (
    /* The panel is as tall as its page: in the 232 px menu the page scrolls inside the window, so «Apply» is always reachable. */
    <div data-keys-import-page="" className={`font-normal ${size === "sheet" ? "px-4 pb-4 pt-1" : "max-h-[calc(100dvh-6rem)] overflow-y-auto px-2 pb-1.5"}`}>
      <div data-keys-import="" className={`flex flex-col ${menu ? "gap-1.5" : "gap-3"}`}>
        <p className={`${menu ? "text-[11px] leading-snug" : "text-body"} text-muted`}>{t("keys.import.hint")}</p>
        {/* Once pasted, the lines show with their values masked, in the small mono of the list: the phone's 16 px input floor made the field the largest text on screen. The box shows eight whole lines and scrolls past them; a wrapped line keeps its height (`shrink-0`) instead of being squeezed over the next. */}
        {text.trim() ? (
          <div className="flex flex-col gap-1">
            <div data-keys-import-masked="" role="group" tabIndex={0} aria-label={t("keys.import.aria")}
              className={`flex flex-col overflow-y-auto rounded-control border border-border bg-sunken font-mono text-secondary ${FOCUS} ${menu ? "max-h-[calc(8lh+6px)] px-2 py-1 text-[10.5px] leading-[14px]" : "max-h-[calc(8lh+10px)] px-3 py-2 text-[11.5px] leading-4"}`}>
              {maskPastedLines(text).map((line, index) => <span key={index} className={`block min-h-[1lh] shrink-0 ${line.startsWith("#") ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "break-all"}`}>{line}</span>)}
            </div>
            <div className={`flex items-center justify-between gap-2 ${small}`}>
              <span className="text-muted">{t("keys.import.maskedNote")}</span>
              <button type="button" data-keys-import-again="" onClick={again}
                className={`shrink-0 font-semibold text-secondary underline underline-offset-2 hover:text-primary ${FOCUS} ${coarse ? "min-h-11" : ""}`}>{t("keys.import.again")}</button>
            </div>
          </div>
        ) : (
          <textarea ref={area} value={text} aria-label={t("keys.import.aria")} spellCheck={false} autoComplete="off" rows={menu ? 4 : 5} data-keys-import-text=""
            onChange={(event) => { setText(event.target.value); setDone(null); }} placeholder="OPENROUTER_API_KEY=sk-or-v1-…"
            className={`w-full resize-none rounded-control border border-border bg-canvas font-mono text-primary placeholder:text-muted ${FOCUS} ${menu ? "px-2 py-1 text-[10.5px] leading-[14px] [overflow-wrap:anywhere]" : "px-3 py-2 text-[11.5px] leading-4"}`} />
        )}
        {previewFailed ? <p role="alert" data-keys-import-failed="" className={`text-danger ${small}`}>{t("keys.import.previewFailed")}</p> : null}
        {preview ? (
          <div data-keys-import-preview="" className="flex flex-col">
            {preview.rows.map((row) => (
              <div key={row.id} data-keys-import-row={row.id} data-keys-import-kind={row.kind} className={`flex flex-wrap items-baseline gap-x-2 border-b border-border py-1 last:border-b-0 ${menu ? "" : "min-h-8"}`}>
                <span className={`shrink-0 font-semibold text-primary ${nameSize}`}>{keyName(t, row.id)}</span>
                {row.masked ? <span className={`shrink-0 font-mono text-secondary ${small}`}>{maskedTail(row.masked)}</span> : null}
                {/* In the 232 px panel the verdict takes its own line under the name. */}
                <span className={`min-w-0 font-medium ${VERDICT[row.kind]} ${small} ${menu ? "basis-full" : "flex-1 text-right"}`}>{verdictText(t, row, menu)}</span>
              </div>
            ))}
            {preview.unknown.length ? <p data-keys-import-unknown="" className={`pt-1 text-muted ${small}`}>{preview.unknown.length > 3
              ? t("keys.import.unknownMore", { names: preview.unknown.slice(0, 2).join(", "), count: preview.unknown.length - 2 })
              : t("keys.import.unknown", { names: preview.unknown.join(", ") })}</p> : null}
            {preview.unparsed.length ? <p data-keys-import-unparsed="" className={`pt-1 text-muted ${small}`}>{t("keys.import.unparsed", { lines: preview.unparsed.join(", ") })}</p> : null}
            {preview.rows.some((row) => row.id === "telegram" && (row.kind === "new" || row.kind === "replaces")) ? (
              <p data-keys-import-bot="" className={`mt-1.5 rounded-control bg-warning-soft text-warning ${menu ? "px-2 py-1 text-[11px] leading-snug" : "px-3 py-2 text-label"}`}>{t("keys.import.bot")}</p>
            ) : null}
          </div>
        ) : null}
        {done ? (
          <div role="status" data-keys-import-done="" className={`flex flex-col gap-0.5 rounded-control bg-success-soft text-success ${menu ? "px-2 py-1 text-[11px] leading-snug" : "px-3 py-2 text-label"}`}>
            <span>{t("keys.import.done", { count: done.saved })}</span>
            {done.failed.length ? <span data-keys-import-not-saved="" className="text-danger">{t("keys.import.notSaved", { names: done.failed.map((id) => keyName(t, id)).join(", ") })}</span> : null}
          </div>
        ) : null}
        {preview ? (
          <button type="button" data-keys-import-apply="" disabled={!writes.length || busy} onClick={() => void apply()}
            className={`self-start rounded-control bg-brand px-4 font-semibold text-on-brand disabled:opacity-50 ${FOCUS} ${menu ? "h-7 px-3 text-[11.5px]" : coarse ? "min-h-11 text-body" : "h-9 text-ui"}`}>
            {t("keys.import.apply", { count: writes.length })}
          </button>
        ) : null}
      </div>
    </div>
  );
}
