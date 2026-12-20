"use client";

import { useEffect, useRef, useState } from "react";

import { newClientRequestId, uploadTaskAttachment } from "@/components/tasks/taskApi";
import { useComposer } from "@/hooks/useComposer";
import { attachmentDisplayName, refusalStatusText, screenAttachments } from "@/lib/attachmentIntake";
import { getLocale, translate } from "@/lib/i18n";
import { isTaskAttachment } from "@/lib/tasks/attachmentModel";
import { defaultTaskDue } from "@/lib/tasks/helpers";
import type { TaskAttachment } from "@/lib/tasks/types";

/** One draft per project, shared by every creation entry point. */
const draftKey = (project: string) => "llvTaskDraft:" + project;
/** The sheet's former per-project text draft, migrated on first read. */
const legacyKey = (project: string) => "llvTaskSheetDraft:" + project;

interface TaskDraftV1 {
  v: 1;
  project: string;
  text: string;
  dueAt?: string;
  dueTz?: string;
  /** Staged, already-uploaded refs — durable, so they survive reload. */
  attachments: TaskAttachment[];
  /** Picked images that are not stored: their bytes do not survive a reload,
      and the draft must go on saying they are missing. */
  unsent?: UnsentImage[];
  updatedAt: string;
}

interface UnsentImage {
  id: string;
  name: string;
}

interface DraftSnapshot {
  text: string;
  dueAt?: string;
  dueTz?: string;
  attachments: TaskAttachment[];
  unsent?: UnsentImage[];
}

/** An image picked but not stored: on its way up (no `error`), or waiting for a
    retry or a removal. `file` is null once only its name survived. */
export interface TaskUpload {
  id: string;
  name: string;
  file: File | null;
  error?: string;
}

function readDraft(project: string): DraftSnapshot {
  if (typeof window === "undefined") return { text: "", attachments: [] };
  try {
    const raw = window.localStorage.getItem(draftKey(project));
    if (raw) {
      const draft = JSON.parse(raw) as Partial<TaskDraftV1>;
      if (draft && draft.v === 1 && typeof draft.text === "string") {
        return {
          text: draft.text,
          dueAt: typeof draft.dueAt === "string" ? draft.dueAt : undefined,
          dueTz: typeof draft.dueTz === "string" ? draft.dueTz : undefined,
          attachments: Array.isArray(draft.attachments) ? draft.attachments.filter(isTaskAttachment) : [],
          unsent: Array.isArray(draft.unsent) ? draft.unsent.filter((slot) => typeof slot?.id === "string" && typeof slot.name === "string") : [],
        };
      }
    }
    /* One-time migration of the legacy sessionStorage sheet text. */
    const legacy = window.sessionStorage.getItem(legacyKey(project));
    if (legacy) {
      window.sessionStorage.removeItem(legacyKey(project));
      return { text: legacy, attachments: [] };
    }
  } catch {
    /* corrupt storage: start clean rather than throw at mount */
  }
  return { text: "", attachments: [] };
}

/** An upload that succeeded after its composer closed. The stored draft may
    have been edited since, so only this image's own place changes, and only
    while the draft still holds it. A late failure writes nothing: the place
    already says the image is missing. */
function storeLateUpload(project: string, id: string, attachment: TaskAttachment): void {
  try {
    const draft = JSON.parse(window.localStorage.getItem(draftKey(project)) ?? "null") as TaskDraftV1 | null;
    if (!draft?.unsent?.some((slot) => slot.id === id)) return;
    const unsent = draft.unsent.filter((slot) => slot.id !== id);
    window.localStorage.setItem(draftKey(project), JSON.stringify({
      ...draft, attachments: [...draft.attachments, attachment], unsent: unsent.length ? unsent : undefined, updatedAt: new Date().toISOString(),
    }));
  } catch {
    /* storage unavailable: the place stays marked missing */
  }
}

/**
 * The shared task-creation draft: `useComposer` (text, voice dictation) plus an
 * optional deadline and durable, content-addressed image attachments, persisted
 * per project in `localStorage`. Images are uploaded the moment they are picked
 * or pasted (not at commit), so the staged refs — text and deadline alongside —
 * survive reload and carry across every entry point. Esc/close keeps the draft;
 * an explicit discard clears it. Nothing is created while a picked image is
 * still uploading or has failed to: it stays on the draft until it is stored or
 * removed.
 */
export function useTaskDraft(project: string, submit: (overrideText?: string) => void | Promise<void>) {
  /* Read the persisted draft once at mount (a stable value, never re-set). */
  const [initial] = useState(() => readDraft(project));
  /* One id per draft lifecycle, reused across commit retries so a double-fire
     dedups to one task; a fresh id is minted after a task lands. */
  const requestIdRef = useRef(newClientRequestId());
  /* Preview only: persisted drafts and create bodies carry picked dates alone. */
  const [defaultDue, setDefaultDue] = useState(() => defaultTaskDue());
  useEffect(() => {
    const refresh = () => setDefaultDue(defaultTaskDue());
    const timer = setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    return () => { clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, []);
  const [dueAt, setDueAt] = useState<string | undefined>(initial.dueAt);
  const [dueTz, setDueTz] = useState<string | undefined>(initial.dueTz);
  const [attachments, setAttachments] = useState<TaskAttachment[]>(initial.attachments);
  const stateRef = useRef<{ dueAt?: string; dueTz?: string; attachments: TaskAttachment[] }>({
    dueAt: initial.dueAt,
    dueTz: initial.dueTz,
    attachments: initial.attachments,
  });

  const [uploads, setUploads] = useState<TaskUpload[]>(() => (initial.unsent ?? []).map((slot) => ({
    ...slot, file: null, error: translate(getLocale(), "attach.notRestored"),
  })));
  const uploadsRef = useRef(uploads);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const persist = (text: string) => {
    if (typeof window === "undefined") return;
    try {
      const { dueAt: at, dueTz: tz, attachments: atts } = stateRef.current;
      const unsent = uploadsRef.current.map(({ id, name }) => ({ id, name }));
      if (!text && !at && atts.length === 0 && unsent.length === 0) {
        window.localStorage.removeItem(draftKey(project));
        return;
      }
      const draft: TaskDraftV1 = { v: 1, project, text, dueAt: at, dueTz: tz, attachments: atts, ...(unsent.length ? { unsent } : {}), updatedAt: new Date().toISOString() };
      window.localStorage.setItem(draftKey(project), JSON.stringify(draft));
    } catch {
      /* storage full / disabled: the draft just won't survive reload */
    }
  };

  const composer = useComposer({
    initialText: () => initial.text,
    persistText: persist,
    dictationScope: draftKey(project),
    blocked: uploads.length > 0,
    /* `blocked` stops the button and Enter; a form submit and dictation arrive
       here, and are judged by the list as it stands now. */
    submit: (overrideText) => (uploadsRef.current.length ? undefined : submit(overrideText)),
  });

  const setDue = (next: { dueAt: string; dueTz: string }) => {
    stateRef.current = { ...stateRef.current, dueAt: next.dueAt, dueTz: next.dueTz };
    setDueAt(next.dueAt);
    setDueTz(next.dueTz);
    persist(composer.textRef.current);
  };

  const clearDue = () => {
    setDefaultDue(defaultTaskDue());
    stateRef.current = { ...stateRef.current, dueAt: undefined, dueTz: undefined };
    setDueAt(undefined);
    setDueTz(undefined);
    persist(composer.textRef.current);
  };

  const commitUploads = (next: TaskUpload[]) => {
    uploadsRef.current = next;
    setUploads(next);
    persist(composer.textRef.current);
  };

  const upload = async (id: string) => {
    const file = uploadsRef.current.find((slot) => slot.id === id)?.file;
    if (!file) return;
    const res = await uploadTaskAttachment(file, project);
    /* A closed composer writes nothing of its own: what it holds is older than
       the draft another one may be editing now. */
    if (!mounted.current) {
      if (!("error" in res)) storeLateUpload(project, id, res.attachment);
      return;
    }
    /* Removed while it was on its way: never bring it back. */
    if (!uploadsRef.current.some((slot) => slot.id === id)) return;
    if ("error" in res) {
      commitUploads(uploadsRef.current.map((slot) => (slot.id === id ? { ...slot, error: res.error } : slot)));
      return;
    }
    stateRef.current = { ...stateRef.current, attachments: [...stateRef.current.attachments, res.attachment] };
    setAttachments(stateRef.current.attachments);
    commitUploads(uploadsRef.current.filter((slot) => slot.id !== id));
  };

  /** Screen the gesture through the ONE shared intake contract every composer
      consumes (#1224), upload each accepted file to the content-addressed store,
      and stage the durable ref (persisted at once so it survives reload).
      This composer has no by-path road for a document — the task's prompt is
      composed and receipted long before anything could be written — so
      `acceptFiles: false` refuses one BY NAME rather than dropping it.

      Every file the screen refuses is written to the status as ONE message. A
      `setStatus` per file overwrote the previous one, so all but the last
      refused file vanished unnamed: the silent discard this issue exists to
      remove, in the second composer instead of the first. That is why the
      contract lives in one module now and not in each. An accepted file holds
      its own place until it is stored, and a failed upload says why there. */
  const addFiles = async (files: File[]) => {
    const { accepted, refusals } = screenAttachments(files, { acceptFiles: false });
    if (refusals.length) composer.setStatus({ kind: "err", text: refusalStatusText(refusals) });
    const added = accepted.map(({ file, kind }): TaskUpload => ({ id: newClientRequestId(), name: attachmentDisplayName(file, kind), file }));
    if (!added.length) return;
    commitUploads([...uploadsRef.current, ...added]);
    for (const slot of added) await upload(slot.id);
  };

  const retryUpload = (id: string) => {
    commitUploads(uploadsRef.current.map((slot) => (slot.id === id ? { ...slot, error: undefined } : slot)));
    void upload(id);
  };

  const removeUpload = (id: string) => commitUploads(uploadsRef.current.filter((slot) => slot.id !== id));

  const removeAttachment = (id: string) => {
    stateRef.current = { ...stateRef.current, attachments: stateRef.current.attachments.filter((att) => att.id !== id) };
    setAttachments(stateRef.current.attachments);
    persist(composer.textRef.current);
  };

  /** The already-uploaded staged refs — the create body owns these. */
  const stagedAttachments = (): TaskAttachment[] => stateRef.current.attachments;

  /** Clears the persisted draft after a successful commit (or explicit discard). */
  const reset = () => {
    setDefaultDue(defaultTaskDue());
    requestIdRef.current = newClientRequestId();
    stateRef.current = { dueAt: undefined, dueTz: undefined, attachments: [] };
    uploadsRef.current = [];
    setUploads([]);
    setDueAt(undefined);
    setDueTz(undefined);
    setAttachments([]);
    composer.setText("");
    composer.attachments.clear();
    if (typeof window !== "undefined") {
      try {
        window.localStorage.removeItem(draftKey(project));
      } catch {
        /* ignore */
      }
    }
  };

  /** What a commit took from the draft, kept so a refused create can hand it back. */
  const capture = (text: string): TaskDraftCapture => ({ text, requestId: requestIdRef.current, ...stateRef.current });

  /** Put a refused create's draft back: its request id (so a retry still
      dedups to one task), deadline and images, and its text before whatever
      was typed since. */
  const restore = (taken: TaskDraftCapture) => {
    requestIdRef.current = taken.requestId;
    stateRef.current = { dueAt: stateRef.current.dueAt ?? taken.dueAt, dueTz: stateRef.current.dueAt ? stateRef.current.dueTz : taken.dueTz, attachments: [...taken.attachments, ...stateRef.current.attachments] };
    setDueAt(stateRef.current.dueAt);
    setDueTz(stateRef.current.dueTz);
    setAttachments(stateRef.current.attachments);
    const typed = composer.textRef.current.trim();
    composer.setText(typed ? `${taken.text}\n\n${typed}` : taken.text);
    persist(composer.textRef.current);
  };

  const discard = () => {
    reset();
    composer.setStatus({ kind: "ok", text: translate(getLocale(), "tasks.draftDiscarded") });
  };

  return {
    project,
    composer,
    uploads,
    retryUpload,
    removeUpload,
    dueAt,
    dueTz,
    defaultDue,
    setDue,
    clearDue,
    attachments,
    addFiles,
    removeAttachment,
    stagedAttachments,
    getRequestId: () => requestIdRef.current,
    reset,
    capture,
    restore,
    discard,
  };
}

export type UseTaskDraftReturn = ReturnType<typeof useTaskDraft>;

export interface TaskDraftCapture { text: string; requestId: string; dueAt?: string; dueTz?: string; attachments: TaskAttachment[] }
