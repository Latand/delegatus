"use client";

import { FileText, Images } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { GlyphIcon, Loader2, X } from "@/components/icons";
import { MaterialSourceLine, type PictureObject } from "@/components/preview/MaterialSourceLine";
import { ImageGalleryProvider, Lightbox, useThumbnail, type GalleryImage } from "@/components/feed/Lightbox";
import { Z } from "@/components/layers";
import { attemptOrdinal } from "@/components/kanban/pipelineGraph";
import { stageDisplayName } from "@/components/pipelines/pipelineModel";
import { fmtAge } from "@/components/utils";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useOverlayEscape } from "@/hooks/useOverlayEscape";
import { formatConversationHash } from "@/lib/accounts/identity";
import { useLocale, type TFunction } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";
import type { AlbumItem, AlbumPage } from "@/lib/taskAlbum/album";
import type { AlbumSource } from "@/lib/taskAlbum/sources";
import { cleanTitle } from "@/lib/title";
import type { FileEntry } from "@/lib/types";

import { albumOpened } from "./albumSummaries";
import { TaskFiles } from "./TaskFiles";

/**
 * A task's album: every picture its agents looked at, were handed or named,
 * newest first, grouped by the stage or conversation it came from. Each group
 * names its source and links to it; a picture new since the operator last
 * opened the album says so. A tap opens the feed's full-screen viewer, whose
 * arrows step through the album in the order it is drawn. On a phone the
 * album takes the whole screen.
 */

export interface TaskAlbumProps {
  taskId: string;
  title: string;
  /** The task's pipelines, to name a stage the way its lane row does. */
  pipelines: readonly Pipeline[];
  /** Loaded conversations, to name one by its title. */
  files: readonly FileEntry[];
  /** The task has lanes whose committed files can be listed: the dialog gets
      a Files view beside Images. Without it the dialog is the image album alone. */
  filesAvailable?: boolean;
  /** The view the dialog opens on. Images load only once that view is shown. */
  initialView?: AlbumView;
  onClose: () => void;
}

export type AlbumView = "images" | "files";

interface Group {
  source: AlbumSource;
  items: AlbumItem[];
}

/** While the Viewer is still indexing, how often the album asks again, and how many times. */
const INDEXING_POLL_MS = 1500;
const INDEXING_POLLS = 20;

export function albumSourceLabel(t: TFunction, source: AlbumSource, pipelines: readonly Pipeline[], files: readonly FileEntry[]): string {
  if (source.stage) {
    const pipeline = pipelines.find((entry) => entry.id === source.stage!.pipelineId);
    const stage = pipeline?.stages.find((entry) => entry.id === source.stage!.stageId);
    const name = stage ? stageDisplayName(t, stage) : source.stage.stageId;
    /* The attempt the graph shows, counted among the stage's own attempts. */
    const n = pipeline ? attemptOrdinal(pipeline, source.stage.stageId, source.stage.attempt) : source.stage.attempt;
    /* Beside a group of pictures a bare «· 2» reads as how many there are, so
       the attempt is spelled out, and named whenever a round follows it. */
    const attempt = n > 1 || source.stage.round ? `${name} · ${t("kanban.attemptWord", { n })}` : name;
    return source.stage.round ? t("album.review", { stage: attempt, n: source.stage.round }) : attempt;
  }
  const file = files.find((entry) => (source.conversationId && entry.conversationId === source.conversationId) || entry.path === source.path);
  return cleanTitle(file?.title ?? "", 90) || t("album.conversation");
}

function groupsOf(items: readonly AlbumItem[]): Group[] {
  const groups = new Map<string, Group>();
  for (const item of items) {
    const group = groups.get(item.source.key);
    if (group) group.items.push(item);
    else groups.set(item.source.key, { source: item.source, items: [item] });
  }
  return [...groups.values()];
}

function itemName(t: TFunction, item: AlbumItem): string {
  return item.name ?? (item.via === "pasted" ? t("album.pasted") : t("album.inline"));
}

const exactTime = (ts: number) => new Date(ts).toLocaleString();

/** Images or Files, in the preview's own toggle style. */
function ViewToggle({ view, onView, phone }: { view: AlbumView; onView: (view: AlbumView) => void; phone: boolean }) {
  const { t } = useLocale();
  const item = (value: AlbumView, label: string) => (
    <button
      type="button"
      aria-pressed={view === value}
      data-album-view={value}
      onClick={() => onView(value)}
      className={`${phone ? "h-11 flex-1 px-4" : "h-7 px-2.5"} text-[12px] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${view === value ? "bg-accent/15 text-accent" : "bg-canvas text-muted hover:text-primary"}`}
    >
      {label}
    </button>
  );
  return (
    <div role="group" aria-label={t("album.viewAria")} className={`inline-flex shrink-0 overflow-hidden rounded-[8px] border border-border ${phone ? "w-full" : ""}`}>
      {item("images", t("album.title"))}
      <span aria-hidden className="w-px bg-border" />
      {item("files", t("files.title"))}
    </div>
  );
}

export function TaskAlbum({ taskId, title, pipelines, files, filesAvailable = false, initialView = "images", onClose }: TaskAlbumProps) {
  const { t } = useLocale();
  const phone = useIsMobile();
  const [items, setItems] = useState<AlbumItem[]>([]);
  const [page, setPage] = useState<Omit<AlbumPage, "items"> | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  /* A failed «Load more» with pictures on screen says so beside the button,
     which doubles as Retry, until the next press (audit F1). */
  const [moreFailed, setMoreFailed] = useState(false);
  const [open, setOpen] = useState<(GalleryImage & { thumbnail?: PictureObject }) | null>(null);
  const [view, setView] = useState<AlbumView>(filesAvailable ? initialView : "images");
  /* Each view loads when it is first shown: a dialog opened on Files marks no
     picture seen, and one opened on Images reads no file list. */
  const [filesShown, setFilesShown] = useState(filesAvailable && initialView === "files");
  const [imagesShown, setImagesShown] = useState(!filesAvailable || initialView === "images");
  const showView = useCallback((next: AlbumView) => {
    setView(next);
    if (next === "files") setFilesShown(true);
    else setImagesShown(true);
  }, []);
  const marked = useRef(false);
  /* The mark the album found when it opened (null: never opened). Every
     later read is judged against it, so the album's own mark moving
     underneath it clears nothing while it stays open. */
  const baseline = useRef<number | null | undefined>(undefined);
  /* The newest picture's timestamp among every answer shown. */
  const newest = useRef(0);
  const polls = useRef(0);
  const shown = useRef(0);

  useOverlayEscape(onClose, open === null);

  const endpoint = `/api/tasks/${encodeURIComponent(taskId)}/album`;
  const load = useCallback(async (cursor: string | null, limit?: number) => {
    setLoading(true);
    if (cursor) setMoreFailed(false);
    else setFailed(false);
    try {
      const query = new URLSearchParams();
      if (cursor) query.set("cursor", cursor);
      if (limit) query.set("limit", String(limit));
      if (baseline.current !== undefined) query.set("since", String(baseline.current ?? 0));
      const res = await fetch(`${endpoint}?${query.toString()}`, { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as AlbumPage;
      if (baseline.current === undefined) baseline.current = body.lastOpenedAt;
      const since = baseline.current;
      const { items: answered, ...rest } = body;
      const next = answered.map((item) => ({ ...item, isNew: since === null || item.ts > since }));
      newest.current = next.reduce((max, item) => Math.max(max, item.ts), newest.current);
      setItems((held) => {
        const merged = cursor ? [...held, ...next.filter((item) => !held.some((own) => own.id === item.id))] : next;
        shown.current = merged.length;
        return merged;
      });
      setPage((held) => (cursor && held ? { ...rest, lastOpenedAt: held.lastOpenedAt } : rest));
      if (!marked.current && !body.indexing) {
        /* Seen once the whole album has been indexed and shown, and only up
           to the newest picture shown: a picture found later stays new. */
        marked.current = true;
        albumOpened(taskId, body.total);
        const through = newest.current;
        if (through > 0) {
          void fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ through }) }).catch(() => {});
        }
      }
    } catch {
      if (cursor) setMoreFailed(true);
      else setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [endpoint, taskId]);

  useEffect(() => {
    if (imagesShown) void load(null);
  }, [imagesShown, load]);

  /* A cold task is indexed over several reads: ask again while the Viewer
     says it is still reading, keeping as many pictures as are shown. */
  useEffect(() => {
    if (!page?.indexing || loading || polls.current >= INDEXING_POLLS) return;
    const timer = setTimeout(() => {
      polls.current += 1;
      void load(null, Math.max(shown.current, 60));
    }, INDEXING_POLL_MS);
    return () => clearTimeout(timer);
  }, [page, loading, load]);

  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  const groups = useMemo(() => groupsOf(items), [items]);
  const labels = useMemo(() => new Map(groups.map((group) => [group.source.key, albumSourceLabel(t, group.source, pipelines, files)] as const)), [groups, t, pipelines, files]);
  /* The viewer steps through the pictures in the order the album draws them. */
  const gallery = useMemo<GalleryImage[]>(() => groups.flatMap((group) => group.items.map((item) => ({
    src: item.src,
    alt: itemName(t, item),
    caption: itemName(t, item),
    detail: `${labels.get(group.source.key)} · ${fmtAge(item.ts / 1000)}`,
  }))), [groups, labels, t]);
  const galleryRef = useRef(gallery);
  galleryRef.current = gallery;
  const readGallery = useCallback(() => galleryRef.current, []);
  const body = useRef<HTMLDivElement>(null);
  const moreFailedLine = useRef<HTMLParagraphElement>(null);
  /* The refusal line comes into view when it appears: «Show older» sits at the
     foot of the scroller, so a line after it would start below the edge. */
  useEffect(() => {
    if (moreFailed) moreFailedLine.current?.scrollIntoView({ block: "nearest" });
  }, [moreFailed]);
  /* The header's «N new» brings the first new picture into view and onto
     the keyboard's focus, wherever its group sits. */
  const showFirstNew = useCallback(() => {
    const tile = body.current?.querySelector<HTMLElement>("[data-album-item-new='1'] > button");
    if (!tile) return;
    tile.scrollIntoView({ block: "center", behavior: "smooth" });
    tile.focus({ preventScroll: true });
  }, []);

  const total = page?.total ?? 0;
  const newCount = page?.newCount ?? 0;
  const frame = phone
    ? "h-full w-full"
    : "h-[min(88vh,960px)] w-[min(1120px,calc(100vw-48px))] rounded-surface border border-border shadow-2";

  return createPortal(
    <div
      className={`fixed inset-0 ${Z.modal} flex items-center justify-center ${phone ? "" : "bg-black/40 p-6"}`}
      data-task-album={taskId}
      /* Portalled, yet a React child of the card that opened it: a press here
         must not start the card's drag or its keyboard moves. */
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div role="dialog" aria-modal="true" aria-label={t(filesAvailable ? "album.dialogAriaFiles" : "album.dialogAria", { title })} className={`flex min-h-0 flex-col overflow-hidden bg-card ${frame}`}>
        <header className={`flex shrink-0 items-center gap-2 border-b border-border px-4 ${phone ? "min-h-14 pt-[env(safe-area-inset-top)]" : "py-3"}`}>
          {view === "files" ? <FileText className="h-4 w-4 shrink-0 text-accent" aria-hidden /> : <Images className="h-4 w-4 shrink-0 text-accent" aria-hidden />}
          <div className="min-w-0 flex-1">
            <h2 className="m-0 truncate text-body font-bold text-primary">{view === "files" ? t("files.title") : t("album.title")}</h2>
            <p className="m-0 truncate text-label text-muted">
              {view === "files" ? null : <><span className="tabular-nums">{t("album.count", { count: total })}</span><span> · </span></>}
              <span>{title}</span>
            </p>
          </div>
          {filesAvailable && !phone ? <ViewToggle view={view} onView={showView} phone={false} /> : null}
          {newCount && view === "images" ? (
            <button
              type="button"
              data-album-new-count={newCount}
              title={t("album.jumpToNew")}
              aria-label={`${t("album.newCount", { count: newCount })}. ${t("album.jumpToNew")}`}
              className="inline-flex h-11 shrink-0 items-center gap-1 rounded-full bg-accent-soft px-3 text-label font-semibold tabular-nums text-accent hover:bg-accent/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 sm:h-8"
              onClick={showFirstNew}
            >
              <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-accent" />
              {t("album.newCount", { count: newCount })}
            </button>
          ) : null}
          <button
            type="button"
            data-album-close=""
            aria-label={t("common.close")}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-border bg-canvas text-muted hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 sm:h-8 sm:w-8"
            onClick={onClose}
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </header>
        {filesAvailable && phone ? (
          <div className="shrink-0 border-b border-border px-3 py-2">
            <ViewToggle view={view} onView={showView} phone />
          </div>
        ) : null}

        {filesShown ? (
          <div data-album-files-body="" hidden={view !== "files"} className={`min-h-0 flex-1 overflow-y-auto overscroll-contain ${phone ? "px-3 pb-[max(16px,env(safe-area-inset-bottom))] pt-3" : "px-4 py-4"}`}>
            <TaskFiles taskId={taskId} pipelines={pipelines} taskTitle={title} />
          </div>
        ) : null}
        <div ref={body} hidden={view !== "images"} data-album-body="" className={`min-h-0 flex-1 overflow-y-auto overscroll-contain ${phone ? "px-3 pb-[max(16px,env(safe-area-inset-bottom))] pt-3" : "px-4 py-4"}`}>
          {failed && !items.length ? (
            <div role="alert" className="flex flex-col items-start gap-2 rounded-control border border-danger/45 bg-danger-soft px-3 py-2 text-label font-semibold text-danger">
              {t("album.failed")}
              <button type="button" className="min-h-11 rounded-control border border-border bg-canvas px-3 text-label font-semibold text-secondary sm:min-h-8" onClick={() => void load(null)}>
                {t("album.retry")}
              </button>
            </div>
          ) : !items.length && loading ? (
            <p role="status" className="m-0 flex items-center gap-2 py-6 text-label font-semibold text-muted">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> {t("common.loadingCap")}
            </p>
          ) : !items.length ? (
            <p data-album-empty="" className="m-0 py-6 text-center text-ui text-muted">{page?.indexing ? t("album.indexing") : t("album.empty")}</p>
          ) : (
            <div className="flex flex-col gap-6">
              {groups.map((group) => {
                const label = labels.get(group.source.key) ?? "";
                return (
                  <section key={group.source.key} data-album-group={group.source.key} className="flex flex-col gap-2">
                    <div className="flex min-w-0 items-baseline gap-2">
                      <h3 className="m-0 min-w-0 truncate text-ui font-semibold text-secondary" title={label}>{label}</h3>
                      <span className="shrink-0 text-label tabular-nums text-muted" title={exactTime(group.items[0]!.ts)}>{fmtAge(group.items[0]!.ts / 1000)}</span>
                      <a
                        href={formatConversationHash({ conversationId: group.source.conversationId ?? undefined, path: group.source.path })}
                        data-album-source={group.source.key}
                        className="ml-auto inline-flex min-h-11 shrink-0 items-center text-label font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 sm:min-h-0"
                        onClick={onClose}
                      >
                        {t("album.openConversation")}
                      </a>
                    </div>
                    <ul className={`m-0 grid list-none gap-2 p-0 ${phone ? "grid-cols-2" : "grid-cols-[repeat(auto-fill,minmax(176px,1fr))]"}`}>
                      {group.items.map((item) => (
                        <AlbumTile key={item.id} item={item} label={label} onOpen={thumbnail => setOpen({ thumbnail, src: item.src, alt: itemName(t, item), caption: itemName(t, item), detail: `${label} · ${fmtAge(item.ts / 1000)}` })} />
                      ))}
                    </ul>
                  </section>
                );
              })}
              {page?.indexing ? <p className="m-0 text-label text-muted">{t("album.indexing")}</p> : null}
              {page?.nextCursor ? (
                <button
                  type="button"
                  data-album-more=""
                  disabled={loading}
                  className="inline-flex min-h-11 items-center justify-center gap-1.5 self-center rounded-control border border-border bg-canvas px-4 text-label font-semibold text-secondary hover:border-accent/45 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50 sm:min-h-9"
                  onClick={() => void load(page.nextCursor)}
                >
                  {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
                  {t("album.loadMore")}
                </button>
              ) : null}
              {moreFailed && page?.nextCursor ? <p ref={moreFailedLine} role="alert" data-album-more-failed="" className="m-0 self-center text-label text-danger">{t("album.loadMoreFailed")}</p> : null}
            </div>
          )}
        </div>
      </div>
      {open ? (
        <ImageGalleryProvider value={readGallery}>
          <Lightbox thumbnail={open.thumbnail} src={open.src} alt={open.alt} caption={open.caption} detail={open.detail} onClose={() => setOpen(null)} />
        </ImageGalleryProvider>
      ) : null}
    </div>,
    document.body,
  );
}

function AlbumTile({ item, label, onOpen }: { item: AlbumItem; label: string; onOpen: (thumbnail?: PictureObject) => void }) {
  const thumbnail = useThumbnail(item.src);
  const { t } = useLocale();
  const [broken, setBroken] = useState(false);
  const name = itemName(t, item);
  const age = fmtAge(item.ts / 1000);
  return (
    <li className="min-w-0" data-album-item={item.id} data-album-item-new={item.isNew ? "1" : "0"}>
      <button
        type="button"
        aria-label={t("album.imageAria", { name, source: label, age })}
        /* A new picture is marked on the thumbnail itself — an accent frame
           and a «new» mark in its corner — so it stands out before any
           caption is read. */
        className={`relative block h-[132px] w-full overflow-hidden rounded-control border bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${item.isNew ? "border-accent ring-1 ring-accent" : "border-border"}`}
        disabled={!thumbnail.url || broken}
        onClick={() => onOpen(thumbnail.inspected)}
      >
        {item.isNew ? (
          <span data-album-new-mark="" aria-hidden className="absolute left-1.5 top-1.5 z-[1] inline-flex h-5 items-center rounded-full bg-accent px-1.5 text-[10px] font-bold text-white">
            {t("album.new")}
          </span>
        ) : null}
        {thumbnail.pending ?? (broken ? (
          <span className="flex h-full w-full items-center justify-center text-muted">
            <GlyphIcon name="image" className="h-5 w-5" />
          </span>
        ) : (
          /* eslint-disable-next-line @next/next/no-img-element -- a fenced local file or transcript bytes; next/image cannot serve either */
          <img src={thumbnail.url} alt="" loading="lazy" decoding="async" className="h-full w-full object-contain" onError={() => setBroken(true)} />
        ))}
      </button>
      {!thumbnail.pending && !broken && <MaterialSourceLine {...thumbnail.reading} />}
      <div className="mt-1 flex min-w-0 items-baseline gap-1.5 text-label">
        {item.isNew ? (
          <span data-album-new="" className="inline-flex shrink-0 items-center gap-1 font-semibold text-accent" title={t("album.newHint")}>
            <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-accent" />
            {t("album.new")}
          </span>
        ) : null}
        <span className={`min-w-0 truncate text-secondary ${item.name ? "font-mono" : ""}`} title={item.name ?? undefined}>{name}</span>
      </div>
      <p className="m-0 truncate text-caption text-muted">
        <span className="tabular-nums" title={exactTime(item.ts)}>{age}</span> · {t(`album.via.${item.via}`)}
      </p>
    </li>
  );
}
