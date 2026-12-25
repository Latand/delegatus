"use client";

import { CodeXml, FileCode, FileImage, FileText, File as FileIcon, Maximize2 } from "lucide-react";
import { useEffect, useMemo, useRef, type ReactNode } from "react";

import { FileName, FolderName, FOCUS, QuietButton } from "@/components/preview/previewControls";
import { shortNames } from "@/components/preview/previewQueue";
import type { TFunction } from "@/lib/i18n";
import type { ReadFailure } from "./client";
import type { LaneFace } from "./LaneFileView";
import { laneFileKind } from "./laneStory";
import type { LanePage } from "./useLanePages";

/* What the overview, the file view and both shells of the lane review share. */

/** Why a read failed and what to do about it, by the code the server gave. */
export function whyNot(t: TFunction, failure: Pick<ReadFailure, "status" | "code">): { why: string; act: string } {
  const say = (key: "noHead" | "noBase" | "git" | "pathGone" | "access" | "gone" | "unavailable") => ({ why: t(`laneReview.why.${key}`), act: t(`laneReview.do.${key}`) });
  switch (failure.code) {
    case "head_unavailable": return say("noHead");
    case "base_unavailable": return say("noBase");
    case "git_failed": return say("git");
    case "path_not_changed": return say("pathGone");
    case "pipeline_not_found": return say("gone");
    case "operator_only": case "member_required": case "workspace_forbidden": return say("access");
    default: return failure.status === 0 || failure.status >= 500 ? say("unavailable") : { why: t("laneReview.why.refused", { status: failure.status }), act: t("laneReview.do.unavailable") };
  }
}

/** The one shape of a page that has nothing to show: a sentence that says what
    is so, one that says what to do about it, and a way to do it. */
export function Notice({ phone, say, act, mark, alert = false, children }: { phone: boolean; say: string; act?: string; mark: "error" | "empty" | "no-lines"; alert?: boolean; children?: ReactNode }) {
  return (
    <div className={`mx-auto flex w-full max-w-[440px] flex-col items-start gap-2 py-[14vh] ${phone ? "px-4" : "px-6"}`} role={alert ? "alert" : undefined} {...{ [`data-lane-review-${mark}`]: "" }}>
      <p className="text-title font-semibold leading-snug text-primary">{say}</p>
      {act ? <p className="text-body leading-relaxed text-secondary">{act}</p> : null}
      {children}
    </div>
  );
}

/** Why a read was refused, and the way to ask again. */
export function Refusal({ t, failure, onRetry, phone }: { t: TFunction; failure: Pick<ReadFailure, "status" | "code">; onRetry?: () => void; phone: boolean }) {
  const { why, act } = whyNot(t, failure);
  return (
    <Notice phone={phone} say={why} act={act} mark="error" alert>
      {onRetry ? <button type="button" className={`mt-2 ${PRIMARY} ${phone ? "h-11" : "h-9"}`} onClick={onRetry}>{t("laneReview.tryAgain")}</button> : null}
    </Notice>
  );
}

export const PRIMARY = `shrink-0 whitespace-nowrap rounded-control bg-accent px-4 text-body font-semibold text-white hover:opacity-90 disabled:pointer-events-none disabled:opacity-40 ${FOCUS}`;

/** Turns a file that has two faces from its lines to itself and back. */
export function FaceButton({ t, face, phone, onFace }: { t: TFunction; face: LaneFace; phone: boolean; onFace: (face: LaneFace) => void }) {
  const next = face === "look" ? "lines" : "look";
  return (
    <QuietButton label={t(next === "lines" ? "laneReview.showLines" : "laneReview.showFile")} mobile={phone} data-lane-review-show={next} onClick={() => onFace(next)}>
      {next === "lines" ? <CodeXml aria-hidden /> : <FileText aria-hidden />}
    </QuietButton>
  );
}

/** The file over the whole window, where it can also be downloaded, opened in a
    tab of its own and named to somebody else. */
export function WholeButton({ t, phone, onWhole }: { t: TFunction; phone: boolean; onWhole: () => void }) {
  return <QuietButton label={t("laneReview.wholeFile")} mobile={phone} data-lane-review-whole="" onClick={onWhole}><Maximize2 aria-hidden /></QuietButton>;
}

export function splitPath(path: string): { name: string; folder: string } {
  const at = path.lastIndexOf("/");
  return { name: path.slice(at + 1), folder: at < 0 ? "" : path.slice(0, at) };
}

function KindGlyph({ path }: { path: string }) {
  const kind = laneFileKind(path);
  const Glyph = kind === "picture" ? FileImage : kind === "code" ? FileCode : kind === "document" ? FileText : FileIcon;
  return <Glyph className="h-4 w-4 shrink-0 text-secondary" aria-hidden />;
}

/** Lines written and lines taken away. */
export function LineCounts({ added, removed, both = false, className = "text-ui" }: { added: number; removed: number; both?: boolean; className?: string }) {
  if (!both && !added && !removed) return null;
  return (
    <span className={`flex shrink-0 gap-1.5 tabular-nums ${className}`}>
      {both || added ? <span className="text-diff-add">+{added}</span> : null}
      {both || removed ? <span className="text-diff-del">−{removed}</span> : null}
    </span>
  );
}

const GROUPS = ["pictures", "update", "add", "delete"] as const;

/**
 * What the review holds, one line each, under what happened to it: changed,
 * new or deleted is said once, over its group, and each row gives its line
 * counts. `column` is the narrow list beside an open file; it follows the file
 * and also names the pictures that the overview shows as pictures.
 */
export function LaneFileList({ t, pages, current = null, column = false, phone, below, onOpen }: {
  t: TFunction;
  pages: readonly LanePage[];
  current?: string | null;
  below?: (path: string) => ReactNode;
  column?: boolean;
  phone: boolean;
  onOpen: (key: string) => void;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const names = useMemo(() => {
    const short = shortNames(pages.map((page) => page.path));
    return new Map(pages.map((page, at) => [page.key, short[at]!]));
  }, [pages]);
  const tight = column || phone;
  const groups = GROUPS.map((group) => ({ group, inside: pages.filter((page) => (page.file?.op ?? "pictures") === group) }))
    .filter(({ group, inside }) => inside.length > 0 && (column || group !== "pictures"));
  useEffect(() => { if (current !== null) listRef.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" }); }, [current]);
  return (
    <div ref={listRef} className={`flex flex-col ${column ? "gap-3 p-2" : "-mx-4 gap-4"}`} data-lane-review-files={column ? "column" : "list"}>
      {groups.map(({ group, inside }) => (
        <section key={group} aria-label={t(group === "pictures" ? "laneReview.pictures" : `laneReview.group.${group}`)} data-lane-review-group={group}>
          {column ? <h4 className="flex items-baseline gap-1.5 px-2.5 py-1 text-ui font-semibold text-secondary">
            {t(group === "pictures" ? "laneReview.pictures" : `laneReview.group.${group}`)}
            {groups.length > 1 ? <span className="font-normal tabular-nums">{inside.length}</span> : null}
          </h4> : null}
          <ul className={`flex list-none flex-col ${column ? "" : "gap-4"}`}>
            {inside.map((page) => {
              const { name, folder } = splitPath(page.path);
              const { file } = page;
              return (
                <li key={page.key}>
                  <button
                    type="button"
                    title={page.path}
                    data-lane-review-file={page.key}
                    aria-current={page.key === current ? "true" : undefined}
                    className={`flex w-full min-w-0 items-center gap-2.5 text-left text-body text-primary hover:bg-sunken ${column ? "rounded-control px-2.5" : "sticky top-0 z-10 bg-card px-4 font-semibold"} ${FOCUS} ${phone ? "min-h-11" : column ? "min-h-8 scroll-my-12" : "min-h-9"} ${page.key === current ? "bg-sunken font-semibold" : ""}`}
                    onClick={() => onOpen(page.key)}
                  >
                    <KindGlyph path={page.path} />
                    <FileName name={tight ? names.get(page.key)! : name} className={tight ? "flex-1" : "max-w-[60%] shrink-0"} />
                    {tight ? null : <FolderName folder={folder} className="flex-1 text-ui text-secondary" />}
                    {file && (file.added || file.removed) ? <LineCounts added={file.added} removed={file.removed} className="text-ui font-normal" />
                      /* A picture or another file without lines still says that it is not the one it was. */
                      : file?.op === "update" ? <span className="shrink-0 text-ui text-secondary">{t("laneReview.changed")}</span> : null}
                  </button>
                  {below?.(page.path)}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
