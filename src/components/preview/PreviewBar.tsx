"use client";

import { Check, ChevronDown, ChevronLeft, ChevronRight, CodeXml, Copy, Download, ExternalLink, FileText, Maximize2, PanelRight, Search, WrapText, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";

import { useOverlayEscape } from "@/hooks/useOverlayEscape";
import { useLocale } from "@/lib/i18n";

import { artifactBasename } from "./artifactResource";
import type { DocumentMode } from "./DocumentPanes";
import { FileName, FOCUS, QuietButton } from "./previewControls";
import { shortNames, type PreviewQueue } from "./previewQueue";

/** What the bar offers for the file under it; an absent action has no button. */
export interface PreviewActions {
  mode?: { shown: DocumentMode; onMode: (mode: DocumentMode) => void };
  find?: { open: boolean; onToggle: () => void };
  wrap?: { on: boolean; onToggle: () => void };
  wide?: { on: boolean; onToggle: () => void };
  download?: string;
  external?: string;
}

/**
 * The preview's only row: the file's name, its place among the files it came
 * with, and what this kind of file needs. Everything else about the file (its
 * facts, download, a tab of its own, the other files by name) opens from the name.
 */
export function PreviewBar({ name, path, facts, queue, actions, mobile, onGo, onClose }: {
  name: string;
  path: string;
  facts: readonly string[];
  queue: PreviewQueue;
  actions: PreviewActions;
  mobile: boolean;
  onGo: (index: number) => void;
  onClose: () => void;
}) {
  const { t } = useLocale();
  /* The menu names the file only where the bar had to shorten the name. */
  const [about, setAbout] = useState<{ named: boolean } | null>(null);
  const nameRef = useRef<HTMLButtonElement | null>(null);
  const { files, index } = queue;
  const many = files.length > 1;
  const names = useMemo(() => shortNames(files.map((file) => file.target.path)), [files]);
  const shown = names[index]!.includes("/") ? names[index]! : name;
  const place = t("preview.place", { at: index + 1, of: files.length });
  return (
    <div className={`relative z-[3] flex shrink-0 items-center gap-0.5 border-b border-border bg-card ${mobile ? "h-12 pl-1.5" : "h-11 px-2"}`} data-preview-bar="">
      <button
        ref={nameRef}
        type="button"
        data-preview-about=""
        aria-expanded={about !== null}
        aria-haspopup="dialog"
        aria-label={t("preview.about", { name })}
        title={name}
        onClick={() => setAbout(about ? null : { named: [...(nameRef.current?.querySelectorAll("span") ?? [])].some((part) => part.scrollWidth > part.clientWidth + 1) })}
        className={`flex min-w-0 items-center gap-1.5 rounded-control px-2 text-left hover:bg-sunken ${FOCUS} ${mobile ? "h-11" : "h-8"}`}
      >
        <FileName name={shown} className="text-body font-semibold text-primary" />
        <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-secondary transition-transform motion-reduce:transition-none ${about ? "rotate-180" : ""}`} aria-hidden />
      </button>
      <span className="flex-1" aria-hidden />
      {many ? (
        <span className="flex shrink-0 items-center" role="group" aria-label={t("preview.files")}>
          {mobile ? null : <QuietButton label={t("preview.previousFile")} mobile={mobile} data-preview-step="previous" disabled={index === 0} onClick={() => onGo(index - 1)}><ChevronLeft aria-hidden /></QuietButton>}
          <span data-preview-place="" className="whitespace-nowrap px-1 text-ui tabular-nums text-secondary" aria-label={place}>{index + 1} / {files.length}</span>
          {mobile ? null : <QuietButton label={t("preview.nextFile")} mobile={mobile} data-preview-step="next" disabled={index === files.length - 1} onClick={() => onGo(index + 1)}><ChevronRight aria-hidden /></QuietButton>}
        </span>
      ) : null}
      {actions.mode ? (
        actions.mode.shown === "rendered"
          ? <QuietButton label={t("preview.showSource")} mobile={mobile} data-preview-mode="source" onClick={() => actions.mode!.onMode("source")}><CodeXml aria-hidden /></QuietButton>
          : <QuietButton label={t("preview.showRendered")} mobile={mobile} data-preview-mode="rendered" onClick={() => actions.mode!.onMode("rendered")}><FileText aria-hidden /></QuietButton>
      ) : null}
      {actions.find ? <QuietButton label={t("preview.find")} mobile={mobile} pressed={actions.find.open} data-preview-find-open="" onClick={actions.find.onToggle}><Search aria-hidden /></QuietButton> : null}
      {actions.wide ? (
        <QuietButton label={t(actions.wide.on ? "preview.beside" : "preview.whole")} mobile={mobile} data-preview-wide-toggle="" onClick={actions.wide.onToggle}>
          {actions.wide.on ? <PanelRight aria-hidden /> : <Maximize2 aria-hidden />}
        </QuietButton>
      ) : null}
      <QuietButton label={t("preview.close")} mobile={mobile} onClick={onClose}><X aria-hidden /></QuietButton>
      {about ? (
        <PreviewAbout
          anchor={nameRef}
          name={name}
          shown={shown}
          named={about.named}
          names={names}
          path={path}
          facts={facts}
          queue={queue}
          actions={actions}
          mobile={mobile}
          onGo={onGo}
          onClose={() => setAbout(null)}
        />
      ) : null}
    </div>
  );
}

const ROW = `flex w-full items-center gap-2.5 rounded-control px-2.5 text-left text-body text-primary hover:bg-sunken ${FOCUS} [&_svg]:h-4 [&_svg]:w-4 [&_svg]:shrink-0 [&_svg]:text-secondary`;

/** What is known about the file and what can be done with it, and under them,
    in a list that scrolls by itself, the files it came with. */
function PreviewAbout({ anchor, name, shown, named, names, path, facts, queue, actions, mobile, onGo, onClose }: {
  anchor: React.RefObject<HTMLButtonElement | null>;
  name: string;
  /** The name as the bar gives it, and whether the bar had to cut it. */
  shown: string;
  named: boolean;
  /** The files of the queue by name. */
  names: readonly string[];
  path: string;
  facts: readonly string[];
  queue: PreviewQueue;
  actions: PreviewActions;
  mobile: boolean;
  onGo: (index: number) => void;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const ref = useRef<HTMLDivElement | null>(null);
  const [copied, setCopied] = useState(false);
  const dismiss = () => { onClose(); anchor.current?.focus(); };
  useOverlayEscape(dismiss);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("a, button")?.focus({ preventScroll: true });
    ref.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "center" });
  }, []);
  useEffect(() => {
    const onDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!ref.current?.contains(target) && !anchor.current?.contains(target)) onClose();
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [anchor, onClose]);
  const onKeyDown = (event: ReactKeyboardEvent) => {
    const stops = [...(ref.current?.querySelectorAll<HTMLElement>("a, button") ?? [])];
    const at = stops.indexOf(document.activeElement as HTMLElement);
    const go = event.key === "ArrowDown" ? at + 1 : event.key === "ArrowUp" ? at - 1 : event.key === "Home" ? 0 : event.key === "End" ? stops.length - 1 : null;
    if (go === null) return;
    event.preventDefault();
    stops[(go + stops.length) % stops.length]?.focus();
  };
  const row = `${ROW} ${mobile ? "min-h-11" : "min-h-8"}`;
  const wrap = actions.wrap;
  const line = (icon: ReactNode, label: string) => <>{icon}<span className="min-w-0 flex-1">{label}</span></>;
  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={t("preview.about", { name })}
      data-preview-facts=""
      onKeyDown={onKeyDown}
      className={`absolute left-2 top-full mt-1 flex max-h-[min(640px,calc(100dvh-68px-env(safe-area-inset-top)-env(safe-area-inset-bottom)))] max-w-[calc(100vw-16px)] flex-col overflow-hidden rounded-surface border border-border bg-raised shadow-2 ${mobile ? "w-[340px]" : "w-[320px]"}`}
    >
      <div className="flex shrink-0 flex-col p-1.5">
        {named || facts.length ? (
          <div className="px-2.5 pb-2 pt-1.5">
            {named ? <p className="mb-0.5 break-words text-body font-semibold text-primary" data-preview-full-name="">{shown}</p> : null}
            {facts.length ? <p className="text-ui text-secondary" data-preview-fact-line="">{facts.join(" · ")}</p> : null}
          </div>
        ) : null}
        {actions.download ? <a className={row} href={actions.download} download={name} data-preview-download="" onClick={onClose}>{line(<Download aria-hidden />, t("preview.download"))}</a> : null}
        {actions.external ? <a className={row} href={actions.external} target="_blank" rel="noreferrer" data-preview-open-external onClick={onClose}>{line(<ExternalLink aria-hidden />, t("preview.openExternal"))}</a> : null}
        <button
          type="button"
          className={row}
          data-preview-copy-path=""
          onClick={() => { void navigator.clipboard?.writeText(path).then(() => setCopied(true), () => {}); }}
        >
          {line(copied ? <Check aria-hidden /> : <Copy aria-hidden />, t(copied ? "preview.pathCopied" : "preview.copyPath"))}
        </button>
        {wrap ? (
          <button type="button" role="switch" aria-checked={wrap.on} className={row} onClick={wrap.onToggle}>
            {line(<WrapText aria-hidden />, t("preview.wrapLines"))}
            {wrap.on ? <Check aria-hidden /> : null}
          </button>
        ) : null}
      </div>
      {queue.files.length > 1 ? (
        <div className="min-h-0 overflow-y-auto overscroll-contain border-t border-border p-1.5" role="group" aria-label={t("preview.files")} data-preview-files="">
          {queue.files.map((file, at) => (
            <button
              key={`${at}-${file.path}`}
              type="button"
              data-preview-file={at}
              aria-current={at === queue.index ? "true" : undefined}
              title={artifactBasename(file.target.path)}
              className={`${row} ${at === queue.index ? "bg-sunken font-semibold" : ""}`}
              onClick={() => { onClose(); onGo(at); }}
            >
              <span className={`shrink-0 text-right text-ui font-normal tabular-nums text-secondary ${queue.files.length > 99 ? "w-7" : "w-4"}`}>{at + 1}</span>
              <FileName name={names[at]!} className="flex-1" />
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
