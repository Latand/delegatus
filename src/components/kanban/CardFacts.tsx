"use client";

import { FolderOpen } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { browserZone, clockText, dateTimeText } from "@/components/activity/format";
import { useTaskAlbumSummary } from "@/components/taskAlbum/albumSummaries";
import { TaskAlbum } from "@/components/taskAlbum/TaskAlbum";
import { useLocale, type TFunction } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";
import type { AlbumItem, AlbumPage } from "@/lib/taskAlbum/album";
import type { TaskNote, TaskSummary } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";

import { chronologyEntryText } from "./TaskChronology";
import { laneMergeWord } from "@/components/pipelines/pipelineBlockModel";
import { stageNames } from "@/components/pipelines/pipelineModel";

import type { ChronologyEntry, ChronologyKind } from "./taskChronologyModel";
import { sentBackTo } from "./taskWork";

/*
 * The opened card's reading blocks (docs/design/board-rewrite/README.md): the
 * summary, the two newest events a person would want to know, and the first
 * pictures. Nothing here repeats the chain: a stage that passed or runs is a
 * line of the stage list, never a piece of news.
 */

/** Written by the lane's last stage or the orchestrator; absent until one of them did. */
export function CardSummary({ summary }: { summary: TaskSummary }) {
  const { t } = useLocale();
  return (
    <section className="bc-summary" data-task-summary="" aria-label={t("taskSummary.heading")}>
      <h4 data-task-summary-headline="">{summary.headline}</h4>
      <p data-task-summary-text="">{summary.text}</p>
      {summary.left ? <p data-task-summary-left=""><b>{t("taskSummary.left")}</b> {summary.left}</p> : null}
    </section>
  );
}

/** Events that change what a person knows about the task. The rest are the routine ones the technical details count. */
const NEWS: ReadonlySet<ChronologyKind> = new Set(["merge-merged", "merge-stopped", "merge-queued", "decision-answered", "lane-resumed", "lane-cleared", "need-cleared", "lane-closed", "attempt-failed", "attempt-lost", "attempt-cut"]);
const NEWS_SHOWN = 2;

export interface CardNewsItem { key: string; atMs: number; text: string | null; entry: ChronologyEntry | null }

/** A run that sent the work back did its job: the list of who worked says to whom and why. */
function sentBack(entry: ChronologyEntry, pipelines: readonly Pipeline[]): boolean {
  const pipeline = entry.kind === "attempt-failed" ? pipelines.find((candidate) => candidate.id === entry.pipelineId) : undefined;
  if (!pipeline || !entry.stageId || entry.attempt == null) return false;
  const run = pipeline.runs.find((candidate) => candidate.stageId === entry.stageId)?.attempts.find((attempt) => attempt.n === entry.attempt);
  return Boolean(run?.decisionRequested) || sentBackTo(pipeline, entry.stageId, entry.attempt) !== null;
}

/** The pipeline's heading says that its merge stands stopped, since when and why, so neither the stop nor the wait before it is news. */
function headed(entry: ChronologyEntry, pipelines: readonly Pipeline[]): boolean {
  const pipeline = entry.kind === "merge-stopped" || entry.kind === "merge-queued" ? pipelines.find((candidate) => candidate.id === entry.pipelineId) : undefined;
  return pipeline !== undefined && laneMergeWord(pipeline) === "stopped";
}

/** The newest events first, the agent's note among them, and how many ordinary ones stay untold. Pure. */
export function cardNews(entries: readonly ChronologyEntry[], note: TaskNote | undefined, pipelines: readonly Pipeline[] = []): { news: CardNewsItem[]; routine: number } {
  const told: CardNewsItem[] = entries.filter((entry) => NEWS.has(entry.kind) && !sentBack(entry, pipelines) && !headed(entry, pipelines)).map((entry) => ({ key: entry.key, atMs: entry.atMs, text: null, entry }));
  if (note) told.push({ key: "note", atMs: Date.parse(note.updatedAt), text: note.text, entry: null });
  const news = told.sort((a, b) => b.atMs - a.atMs).slice(0, NEWS_SHOWN);
  return { news, routine: entries.length - news.filter((item) => item.entry).length };
}

/** The event in words; a stage's run goes by the name and the try its row in the list has. */
export function newsText(t: TFunction, entry: ChronologyEntry, pipeline: Pipeline | undefined): string {
  const nth = entry.past?.kind === "attempt" && (entry.past.ordinal ?? 1) > 1 ? entry.past.ordinal : null;
  const name = pipeline && entry.stageId ? stageNames(t, pipeline).get(entry.stageId) ?? entry.stageId : null;
  return chronologyEntryText(t, entry, pipeline, name && [name, nth ? t("taskWork.attempt", { n: nth }) : null].filter(Boolean).join(" "));
}

/** «14:20» today, the date with it on any other day. */
export function useStamp(nowMs: number): (atMs: number) => string {
  const { locale } = useLocale();
  const zone = browserZone();
  const today = new Date(nowMs).toDateString();
  return (atMs) => (new Date(atMs).toDateString() === today ? clockText(atMs, locale, zone) : dateTimeText(atMs, locale, zone));
}

const THUMBS = 3;

/** The newest pictures' files, read when the card opens and again when their number changes. Reading them marks nothing as seen. */
export function useThumbs(taskId: string, count: number, limit = THUMBS): AlbumItem[] {
  const [items, setItems] = useState<AlbumItem[]>([]);
  useEffect(() => {
    if (!count) return;
    const stop = new AbortController();
    void fetch(`/api/tasks/${encodeURIComponent(taskId)}/album?limit=${limit}`, { cache: "no-store", signal: stop.signal })
      .then((answer) => (answer.ok ? answer.json() as Promise<AlbumPage> : null))
      .then((page) => { if (page && !stop.signal.aborted) setItems(page.items.slice(0, limit)); })
      .catch(() => undefined);
    return () => stop.abort();
  }, [taskId, count, limit]);
  return count ? items : [];
}

export interface CardFactsProps {
  /** Null for a card no task owns: it has no album. */
  taskId: string | null;
  title: string;
  news: readonly CardNewsItem[];
  steps: ReactNode;
  pipelines: readonly Pipeline[];
  files: readonly FileEntry[];
  /** The task has lanes whose committed files can be listed. */
  filesAvailable: boolean;
  nowMs: number;
}

/** The files the task's branches committed: one quiet word in the card's foot, which opens the album's list of them. */
export function CardFilesButton({ taskId, title, pipelines, files }: { taskId: string; title: string; pipelines: readonly Pipeline[]; files: readonly FileEntry[] }) {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="bc-files" data-card-files={taskId} aria-label={t("album.buttonAriaFilesOnly", { title })} onClick={() => setOpen(true)}><FolderOpen aria-hidden />{t("files.title")}</button>
    {open ? <TaskAlbum taskId={taskId} title={title} pipelines={pipelines} files={files} filesAvailable initialView="files" onClose={() => setOpen(false)} /> : null}
  </>;
}

export function CardFacts({ taskId, title, news, steps, pipelines, files, filesAvailable, nowMs }: CardFactsProps) {
  const { t } = useLocale();
  const album = useTaskAlbumSummary(taskId);
  const count = album?.count ?? 0;
  const fresh = album?.newCount ?? 0;
  const thumbs = useThumbs(taskId ?? "", count);
  const [open, setOpen] = useState(false);
  const stamp = useStamp(nowMs);
  const byId = new Map(pipelines.map((pipeline) => [pipeline.id, pipeline] as const));
  if (!news.length && !steps && !count && !open) return null;
  return (
    <dl className="bc-facts">
      {news.length ? <>
        <dt>{t("boardCard.news")}</dt>
        <dd data-card-news={news.length}>
          {news.map((item) => (
            <p key={item.key} data-news={item.entry?.kind ?? "note"}>
              <time dateTime={new Date(item.atMs).toISOString()}>{stamp(item.atMs)}</time>
              {item.entry ? newsText(t, item.entry, item.entry.pipelineId ? byId.get(item.entry.pipelineId) : undefined) : item.text}
            </p>
          ))}
        </dd>
      </> : null}
      {steps ? <><dt>{t("boardCard.steps")}</dt><dd>{steps}</dd></> : null}
      {taskId && count ? <>
        <dt>
          <button type="button" className="bc-album" data-album-button={taskId} data-album-fresh={fresh ? "1" : "0"} aria-label={t(fresh ? "album.buttonAriaNew" : "album.buttonAria", { title, count })} onClick={() => setOpen(true)}>{t("cardState.images", { count })}</button>
          {fresh ? <span className="bc-fresh" data-album-card-new={fresh}>{t("album.newCount", { count: fresh })}</span> : null}
        </dt>
        <dd className="bc-shots">
          {thumbs.map((item) => (
            <button key={item.id} type="button" className="bc-shot" aria-label={t("album.buttonAria", { title, count })} onClick={() => setOpen(true)}>
              {/* eslint-disable-next-line @next/next/no-img-element -- a fenced local file or transcript bytes; next/image serves neither */}
              <img src={item.src} alt="" loading="lazy" decoding="async" />
            </button>
          ))}
        </dd>
      </> : null}
      {taskId && open ? <TaskAlbum taskId={taskId} title={title} pipelines={pipelines} files={files} filesAvailable={filesAvailable} initialView="images" onClose={() => setOpen(false)} /> : null}
    </dl>
  );
}
