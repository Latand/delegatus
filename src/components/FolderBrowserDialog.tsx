"use client";

import { ArrowUp, ChevronRight, Folder, FolderGit2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Z } from "@/components/layers";
import { useModalLayer } from "@/components/modalLayer";
import { useLocale } from "@/lib/i18n";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
const BUTTON = `rounded-[9px] border border-border bg-card px-2.5 py-1.5 text-[12px] font-semibold hover:bg-canvas disabled:opacity-60 ${FOCUS}`;
const CANCEL = `rounded-[9px] px-2.5 py-1.5 text-[12px] font-semibold text-muted hover:bg-canvas disabled:opacity-60 ${FOCUS}`;
const CONFIRM = `rounded-[9px] bg-brand px-3 py-1.5 text-[12px] font-semibold text-on-brand hover:opacity-90 disabled:opacity-60 ${FOCUS}`;

export interface FolderBrowserEntry { path: string; name: string; repository: boolean }

export interface FolderBrowserAnswer {
  roots: string[];
  directory: string | null;
  parent: string | null;
  entries: FolderBrowserEntry[];
  truncated: boolean;
}

/** The server's one-level answer; the bound and the WSL path translation live there. */
export async function fetchFolderLevel(directory: string | null, fetcher: typeof fetch = fetch): Promise<FolderBrowserAnswer> {
  const query = directory ? `?dir=${encodeURIComponent(directory)}` : "";
  const response = await fetcher(`/api/projects/directories/browse${query}`, { cache: "no-store" });
  if (!response.ok) throw new Error(`browse ${response.status}`);
  return await response.json() as FolderBrowserAnswer;
}

/**
 * The clickable trail from the root that holds `directory` down to it. The
 * longest matching root wins, so a nested root (`/mnt/d/projects` under a
 * `/mnt/d` root) starts the trail where the operator's place starts. Pure.
 */
export function breadcrumbTrail(directory: string, roots: readonly string[]): { label: string; path: string }[] {
  const root = [...roots]
    .filter((candidate) => directory === candidate || directory.startsWith(candidate.endsWith("/") ? candidate : `${candidate}/`))
    .sort((a, b) => b.length - a.length)[0];
  if (!root) return [{ label: directory, path: directory }];
  const trail = [{ label: root, path: root }];
  let current = root;
  for (const segment of directory.slice(root.length).split("/").filter(Boolean)) {
    current = `${current.replace(/\/$/, "")}/${segment}`;
    trail.push({ label: segment, path: current });
  }
  return trail;
}

/**
 * A folder window for the create-project form: places on the left, the
 * current folder's subfolders on the right, a path field and a breadcrumb on
 * top. It reads one level at a time from `/api/projects/directories/browse`,
 * which keeps every answer inside the allowed places, so whatever is chosen
 * here is a folder create-project accepts.
 */
export function FolderBrowserDialog({ initial, onChoose, onClose, fetcher }: {
  /** Where the window opens: the folder already chosen, or nothing for the places list. */
  initial: string;
  onChoose: (directory: string) => void;
  onClose: () => void;
  /** Test seam for the network. */
  fetcher?: typeof fetch;
}) {
  const { t } = useLocale();
  const [answer, setAnswer] = useState<FolderBrowserAnswer | null>(null);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [pathText, setPathText] = useState(initial);
  const outer = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const pathInput = useRef<HTMLInputElement>(null);
  const sequence = useRef(0);
  useModalLayer({ containerRef: dialog, onClose, manageFocus: false });

  /* State changes only once the answer lands, so the opening effect can start
     a request without setting state in its own body. */
  const request = useCallback((directory: string | null) => {
    const ticket = ++sequence.current;
    return fetchFolderLevel(directory, fetcher).then((next) => {
      if (ticket !== sequence.current) return;
      setAnswer(next);
      setSelected(null);
      setPathText(next.directory ?? "");
      setNotice(directory && !next.directory ? t("folderBrowser.outside") : null);
      setLoading(false);
    }, () => {
      if (ticket !== sequence.current) return;
      setNotice(t("folderBrowser.failed"));
      setLoading(false);
    });
  }, [fetcher, t]);
  const load = (directory: string | null) => {
    setLoading(true);
    setNotice(null);
    return request(directory);
  };

  useEffect(() => {
    /* Everything behind the window is out of reach while it is open. */
    const held = [...document.body.children].filter((child): child is HTMLElement => child instanceof HTMLElement && child !== outer.current && !child.hasAttribute("inert"));
    for (const child of held) child.setAttribute("inert", "");
    pathInput.current?.focus();
    void request(initial.trim() || null);
    return () => { for (const child of held) child.removeAttribute("inert"); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- opens once, on the folder it was given
  }, []);

  const current = answer?.directory ?? null;
  const target = selected ?? current;
  const choose = () => { if (target) onChoose(target); };
  const listLabel = current ? t("folderBrowser.listAria", { folder: current }) : t("folderBrowser.placesListAria");

  if (typeof document === "undefined") return null;
  return createPortal(
    <div
      ref={outer}
      className={`fixed inset-0 ${Z.modal} flex items-center justify-center bg-black/40 p-3`}
      role="presentation"
      onPointerDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="folder-browser-title"
        tabIndex={-1}
        data-folder-browser=""
        className="flex h-[min(78vh,640px)] w-[760px] max-w-full flex-col overflow-hidden rounded-[12px] border border-border bg-card shadow-2 outline-none"
      >
        <div className="flex items-center gap-2 border-b border-border px-4 py-3">
          <h2 id="folder-browser-title" className="flex-1 text-[14px] font-bold text-primary">{t("folderBrowser.title")}</h2>
          <button type="button" aria-label={t("common.cancel")} className={`rounded-[7px] p-1 text-muted hover:bg-canvas ${FOCUS}`} onClick={onClose}>
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>

        <form
          className="flex items-center gap-1.5 border-b border-border px-4 py-2"
          onSubmit={(event) => {
            /* React bubbles a portal's events through the component tree, so
               without this the create-project form that opened the window
               would submit too. */
            event.preventDefault();
            event.stopPropagation();
            void load(pathText.trim() || null);
          }}
        >
          <button
            type="button"
            data-folder-browser-up=""
            aria-label={t("folderBrowser.up")}
            title={t("folderBrowser.up")}
            disabled={loading || !current}
            className={`${BUTTON} px-2`}
            onClick={() => void load(answer?.parent ?? null)}
          >
            <ArrowUp className="h-3.5 w-3.5" aria-hidden />
          </button>
          <input
            ref={pathInput}
            data-folder-browser-path=""
            aria-label={t("folderBrowser.pathAria")}
            placeholder={t("folderBrowser.pathPlaceholder")}
            value={pathText}
            spellCheck={false}
            onChange={(event) => setPathText(event.target.value)}
            className={`min-w-0 flex-1 rounded-[9px] border border-border bg-canvas px-2.5 py-1.5 font-mono text-[12px] outline-none ${FOCUS}`}
          />
          <button type="submit" data-folder-browser-go="" disabled={loading} className={BUTTON}>{t("folderBrowser.go")}</button>
        </form>

        <nav aria-label={t("folderBrowser.pathAria")} className="flex min-h-[34px] flex-wrap items-center gap-0.5 px-4 py-1.5 text-[12px]">
          <button type="button" className={`rounded-[6px] px-1.5 py-0.5 font-semibold text-muted hover:bg-canvas hover:text-primary ${FOCUS}`} onClick={() => void load(null)}>
            {t("folderBrowser.allPlaces")}
          </button>
          {current ? breadcrumbTrail(current, answer?.roots ?? []).map((crumb, index, all) => (
            <span key={crumb.path} className="flex items-center gap-0.5">
              <ChevronRight className="h-3 w-3 text-muted" aria-hidden />
              <button
                type="button"
                aria-current={index === all.length - 1 ? "location" : undefined}
                className={`max-w-[260px] truncate rounded-[6px] px-1.5 py-0.5 font-mono hover:bg-canvas ${index === all.length - 1 ? "font-semibold text-primary" : "text-muted hover:text-primary"} ${FOCUS}`}
                title={crumb.path}
                onClick={() => void load(crumb.path)}
              >
                {crumb.label}
              </button>
            </span>
          )) : null}
        </nav>

        <div className="flex min-h-0 flex-1 border-t border-border">
          <aside className="hidden w-[210px] shrink-0 flex-col overflow-y-auto border-r border-border bg-canvas/40 p-2 sm:flex">
            <div className="px-1.5 pb-1 text-[10px] font-bold uppercase tracking-wide text-muted">{t("folderBrowser.places")}</div>
            {(answer?.roots ?? []).map((root) => {
              const active = current === root || (current?.startsWith(`${root}/`) ?? false);
              return (
                <button
                  key={root}
                  type="button"
                  data-folder-browser-place={root}
                  title={root}
                  className={`flex items-center gap-1.5 rounded-[7px] px-1.5 py-1 text-left font-mono text-[11px] ${active ? "bg-card font-semibold text-primary" : "text-muted hover:bg-card hover:text-primary"} ${FOCUS}`}
                  onClick={() => void load(root)}
                >
                  <Folder className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  <span className="min-w-0 truncate">{root}</span>
                </button>
              );
            })}
          </aside>

          <div className="flex min-w-0 flex-1 flex-col">
            {notice ? <p role="alert" data-folder-browser-notice="" className="px-4 pt-2 text-[11px] font-semibold text-danger">{notice}</p> : null}
            <ul role="listbox" aria-label={listLabel} aria-busy={loading} data-folder-browser-list="" className="min-h-0 flex-1 overflow-y-auto p-2">
              {loading && !answer ? <li className="px-2 py-1.5 text-[12px] text-muted">{t("folderBrowser.loading")}</li> : null}
              {answer && !answer.entries.length && !loading ? <li className="px-2 py-1.5 text-[12px] text-muted">{t("folderBrowser.empty")}</li> : null}
              {answer?.entries.map((entry) => {
                const isSelected = selected === entry.path;
                const Icon = entry.repository ? FolderGit2 : Folder;
                return (
                  <li key={entry.path} role="option" aria-selected={isSelected}>
                    <button
                      type="button"
                      data-folder-browser-entry={entry.path}
                      title={entry.path}
                      className={`group flex w-full items-center gap-2 rounded-[7px] px-2 py-1.5 text-left text-[12px] ${isSelected ? "bg-brand/15 text-primary" : "hover:bg-canvas"} ${FOCUS}`}
                      onClick={() => setSelected(entry.path)}
                      onDoubleClick={() => void load(entry.path)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") { event.preventDefault(); void load(entry.path); }
                        else if (event.key === "ArrowRight") { event.preventDefault(); void load(entry.path); }
                        else if (event.key === "ArrowLeft" && answer?.parent !== undefined) { event.preventDefault(); void load(answer.parent); }
                      }}
                    >
                      <Icon className={`h-4 w-4 shrink-0 ${entry.repository ? "text-accent" : "text-muted"}`} aria-hidden />
                      <span className="min-w-0 flex-1 truncate font-medium">{current ? entry.name : entry.path}</span>
                      {entry.repository ? (
                        <span aria-label={t("folderBrowser.repositoryAria")} className="rounded-[5px] border border-border px-1 text-[10px] font-semibold text-muted">{t("folderBrowser.repository")}</span>
                      ) : null}
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted opacity-0 group-hover:opacity-100" aria-hidden />
                    </button>
                  </li>
                );
              })}
              {answer?.truncated ? <li className="px-2 py-1.5 text-[11px] text-muted">{t("folderBrowser.truncated", { count: String(answer.entries.length) })}</li> : null}
            </ul>
          </div>
        </div>

        <div className="flex items-center gap-2 border-t border-border px-4 py-3">
          <p data-folder-browser-target="" className="min-w-0 flex-1 truncate text-[11px] text-muted" title={target ?? undefined}>
            {target ? <>{t("folderBrowser.selected")} <span className="font-mono font-semibold text-primary">{target}</span></> : t("folderBrowser.nothingSelected")}
          </p>
          <button type="button" className={CANCEL} onClick={onClose}>{t("common.cancel")}</button>
          <button type="button" data-folder-browser-choose="" className={CONFIRM} disabled={!target || loading} onClick={choose}>{t("folderBrowser.choose")}</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
