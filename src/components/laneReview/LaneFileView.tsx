"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { DiffLine } from "@/components/feed/diff";
import { ArtifactBody, documentKind, useArtifact } from "@/components/preview/ArtifactBody";
import type { ArtifactFailure } from "@/components/preview/artifactResource";
import { useAwake, ViewPill, Waiting, type PaneZoom } from "@/components/preview/previewControls";
import type { PreviewFile } from "@/components/preview/previewQueue";
import { useDocumentHand } from "@/components/preview/useDocumentHand";
import { classifyArtifact } from "@/lib/artifact/classify";
import type { TFunction } from "@/lib/i18n";
import { numberRows, type NumberedRow } from "@/lib/laneReview/model";
import type { LaneChangeFile } from "@/lib/pipelines/laneChanges";
import { laneFileSource } from "./client";
import { Notice, PRIMARY, Refusal } from "./laneReviewParts";
import type { DiffEntry } from "./useLaneChanges";

/* One file of a lane: a picture, a PDF or a new document as itself, every
   other file as the lines that changed. */

export type LaneFace = "look" | "lines";

/** The address a file's committed bytes are read from; a deleted file has none. */
export function laneFileOf(taskId: string | null, pipelineId: string, head: string, file: LaneChangeFile): PreviewFile | null {
  if (!taskId || file.op === "delete" || !classifyArtifact(file.path)) return null;
  return { path: file.path, target: { kind: "file", path: file.path, line: null, column: null, anchor: null }, source: laneFileSource(taskId, pipelineId, head, file.path) };
}

/** A file that has nothing to open: it keeps its place and says why. */
export function refusedFileOf(path: string, refused: ArtifactFailure): PreviewFile {
  return { path, target: { kind: "file", path, line: null, column: null, anchor: null }, refused };
}

/** The address of a picture the task holds outside the branch. One read from a
    file is asked for as any link to it is; one kept inside a conversation is
    only its bytes. */
export function pictureFileOf(name: string, src: string): PreviewFile {
  const query = src.startsWith("/api/artifact?") ? new URLSearchParams(src.slice(src.indexOf("?"))) : null;
  const path = query?.get("path") ?? name;
  const taskId = query?.get("taskId");
  return {
    path,
    target: { kind: "file", path, line: null, column: null, anchor: null },
    ...(query ? (taskId ? { grant: { taskId } } : {}) : { source: { contentUrl: src } }),
  };
}

/** The faces a file has, the one it opens on first. */
export function facesOf(file: LaneChangeFile, address: PreviewFile | null): readonly LaneFace[] {
  const kind = classifyArtifact(file.path)?.kind;
  const looks = address !== null && (kind === "image" || kind === "pdf" || (documentKind(file.path) === "markdown" && !file.binary));
  if (!looks) return ["lines"];
  if (file.binary || kind === "pdf") return ["look"];
  return kind === "text" && file.op === "update" ? ["lines", "look"] : ["look", "lines"];
}

export function LaneFileView({ t, file, face, address, entry, phone, onWhole, onAgain, onStep, onBack, onZoom }: {
  t: TFunction;
  file: LaneChangeFile;
  face: LaneFace;
  address: PreviewFile | null;
  entry: DiffEntry | undefined;
  phone: boolean;
  /** Opens the file over the whole window; null where it has no address. */
  onWhole: (() => void) | null;
  onAgain: () => void;
  onStep: (direction: -1 | 1) => void;
  onBack: () => void;
  onZoom: (zoom: PaneZoom | null) => void;
}) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-lane-review-file-view={file.path} data-lane-review-face={face}>
      {face === "look" && address
        ? <LaneFileLook file={address} phone={phone} onStep={onStep} onBack={onBack} onZoom={onZoom} />
        : <LaneFileLines t={t} file={file} entry={entry} refusable={address === null} phone={phone} onWhole={onWhole} onAgain={onAgain} onStep={onStep} onZoom={onZoom} />}
    </div>
  );
}

interface LookProps { file: PreviewFile; phone: boolean; onStep: (direction: -1 | 1) => void; onBack: () => void; onZoom: (zoom: PaneZoom | null) => void }

/** A picture the work shows that is no file of its branch. */
export function LanePictureView({ name, ...look }: LookProps & { name: string }) {
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-lane-review-file-view={name} data-lane-review-face="look"><LaneFileLook {...look} /></div>;
}

/** The file itself, in the preview's own pane. */
function LaneFileLook({ file, phone, onStep, onBack, onZoom }: LookProps) {
  const [again, setAgain] = useState(0);
  const read = useArtifact(file, `${file.source?.contentUrl}:${again}`);
  const ignore = useCallback(() => {}, []);
  return <ArtifactBody file={file} read={read} mobile={phone} wide={!phone} onReload={() => setAgain((was) => was + 1)} onStep={onStep} onClose={onBack} onZoom={onZoom} onFacts={ignore} />;
}

function LaneFileLines({ t, file, entry, refusable, phone, onWhole, onAgain, onStep, onZoom }: {
  t: TFunction;
  file: LaneChangeFile;
  entry: DiffEntry | undefined;
  /** The file has no address of its own, so its picture or document cannot be shown. */
  refusable: boolean;
  phone: boolean;
  onWhole: (() => void) | null;
  onAgain: () => void;
  onStep: (direction: -1 | 1) => void;
  onZoom: (zoom: PaneZoom | null) => void;
}) {
  const paneRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { scale, zoom } = useDocumentHand(scrollRef, { min: 0.6, max: 4, onStep });
  const awake = useAwake(paneRef, scale);
  useEffect(() => {
    onZoom(zoom);
    return () => onZoom(null);
  }, [zoom, onZoom]);
  const rows = useMemo(() => (entry?.kind === "ready" ? numberRows(entry.file.hunks) : []), [entry]);
  /* One column counts one version: the new one, or, for a deleted file, the only one it had. */
  const shown = file.op === "delete" ? "old" : "new";
  const digits = useMemo(() => rows.reduce((most, row) => Math.max(most, String(row[shown] ?? "").length), 2), [rows, shown]);
  const kind = classifyArtifact(file.path)?.kind;
  const picturable = kind === "image" || kind === "pdf";
  const said = entry?.kind === "ready" && (entry.file.binary || !rows.length)
    ? t(file.op === "delete" ? "laneReview.deletedWhole" : entry.file.binary ? (picturable && refusable ? "laneReview.noTask" : "laneReview.noLines") : "laneReview.noText")
    : null;
  return (
    <div ref={paneRef} className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scrollRef} data-preview-scroll="" data-lane-review-diff="" className="flex min-h-0 flex-1 touch-pan-x touch-pan-y flex-col overflow-auto">
        {!entry ? <Waiting /> : entry.kind === "error" ? <Refusal t={t} failure={entry.failure} phone={phone} onRetry={onAgain} />
          : said ? <Notice phone={phone} say={said} mark="no-lines" /> : (
            <div className="pb-[calc(0.5rem+var(--sheet-foot,0px))] pt-2 font-mono text-ui leading-6" style={{ zoom: scale }} data-lane-review-rows="">
              {rows.map((row, at) => (
                <Fragment key={at}>
                  {row.start ? <Skipped t={t} count={skippedBefore(rows, at)} first={at === 0} /> : null}
                  <Line line={row.line} number={row[shown]} digits={digits} phone={phone} />
                </Fragment>
              ))}
              {entry.file.truncated ? (
                <div className={`flex flex-wrap items-center gap-x-3 gap-y-2 pb-3 pt-5 font-sans ${phone ? "px-4" : "pl-14 pr-5"}`} data-lane-review-cut="">
                  <p className="text-body text-primary">{t("laneReview.cut")}</p>
                  {onWhole ? <button type="button" className={`${PRIMARY} ${phone ? "h-11" : "h-8"}`} data-lane-review-cut-whole="" onClick={onWhole}>{t("laneReview.wholeFile")}</button> : null}
                </div>
              ) : null}
            </div>
          )}
      </div>
      {scale === 1 ? null : <ViewPill zoom={zoom} scale={scale} zoomed awake={awake} mobile={phone} />}
    </div>
  );
}

/** How many lines of the new version stand between this hunk and the one above it. */
export function skippedBefore(rows: readonly NumberedRow[], at: number): number {
  const next = rows.slice(at).find((row) => row.new !== undefined)?.new;
  if (next === undefined) return 0;
  for (let above = at - 1; above >= 0; above -= 1) {
    const last = rows[above]!.new;
    if (last !== undefined) return Math.max(0, next - last - 1);
  }
  return next - 1;
}

/** Where the file skips ahead: how many lines nobody touched. */
function Skipped({ t, count, first }: { t: TFunction; count: number; first: boolean }) {
  if (first && !count) return null;
  return (
    <div className={`flex select-none items-center gap-3 px-4 font-sans text-secondary ${first ? "mb-1" : "my-2"}`} data-lane-review-break={count}>
      <span className="whitespace-nowrap">{count ? t("laneReview.unchanged", { count }) : "⋯"}</span>
      <span aria-hidden className="h-px flex-1 bg-border" />
    </div>
  );
}

const TINT: Record<DiffLine["t"], string> = { "+": "bg-diff-add-soft", "-": "bg-diff-del-soft", " ": "" };
const STRONG: Record<DiffLine["t"], string> = { "+": "bg-diff-add-strong", "-": "bg-diff-del-strong", " ": "" };
const SIGN: Record<DiffLine["t"], string> = { "+": "text-diff-add", "-": "text-diff-del", " ": "" };

/** One line: its number, its sign, its text in the reader's own ink. A line
    that is gone has no number, so the numbers only grow. */
function Line({ line, number, digits, phone }: { line: DiffLine; number: number | undefined; digits: number; phone: boolean }) {
  return (
    <div className={`flex ${TINT[line.t]}`} data-lane-review-row={line.t}>
      <span className={`shrink-0 select-none text-right tabular-nums text-muted ${phone ? "pl-2 pr-1.5" : "pl-4 pr-2"}`} style={{ width: `calc(${digits}ch + ${phone ? "0.875rem" : "1.5rem"})` }} data-lane-review-number="">{number}</span>
      <span className={`w-[2ch] shrink-0 select-none text-center ${SIGN[line.t]}`}>{line.t === "-" ? "−" : line.t}</span>
      <span className={`min-w-0 flex-1 whitespace-pre-wrap text-primary [overflow-wrap:anywhere] ${phone ? "pr-3" : "pr-5"}`}>
        {line.intraline ? line.intraline.map((span, at) => (span.changed ? <span key={at} className={`rounded-[3px] ${STRONG[line.t]}`}>{span.text}</span> : span.text)) : line.text || " "}
      </span>
    </div>
  );
}
