"use client";

import { useMemo, useState, type ReactNode } from "react";

import { useLocale } from "@/lib/i18n";
import { mcpLinkLabel, type McpCallLink } from "@/lib/mcp/presentation";

import { hhmm } from "../../utils";
import { DiffCard } from "../cards/DiffCard";
import { callDetail, type CallItem } from "../items";
import { useRawLine } from "../rawLine";
import { CopyIcon } from "./parts";
import { PictureRows } from "./Pictures";
import { useTimeline } from "./surface";

/* What a call opens to: its input and its output, each with one Copy in its
   own head, never over the text. */

const SHOWN_LINES = 24;
const SHOWN_CHARS = 4_096;

/** A long text opens at its first lines; a failed command says why at the end. */
function LongText({ text, fromEnd = false, truncated = false }: { text: string; fromEnd?: boolean; truncated?: boolean }) {
  const { t } = useLocale();
  const [all, setAll] = useState(false);
  const lines = text.split("\n");
  const long = lines.length > SHOWN_LINES || text.length > SHOWN_CHARS;
  const part = fromEnd ? lines.slice(-SHOWN_LINES).join("\n").slice(-SHOWN_CHARS) : lines.slice(0, SHOWN_LINES).join("\n").slice(0, SHOWN_CHARS);
  return (
    <>
      <pre tabIndex={0} data-detail-text={all ? "all" : ""}>{all || !long ? text : part}</pre>
      {truncated && (all || !long) ? <div className="tl-detail-note">{t("render.truncated")}</div> : null}
      {long ? <button type="button" className="tl-detail-more" data-closes-above="" aria-expanded={all} onClick={() => setAll(!all)}>{t(all ? "common.collapse" : "common.showAll")}</button> : null}
    </>
  );
}

function Section({ title, copy, copyLabel, children, ...rest }: { title: string; copy?: string; copyLabel?: string; children: ReactNode } & Record<`data-${string}`, string | undefined>) {
  return (
    <section {...rest}>
      <div className="tl-detail-head"><span>{title}</span>{copy ? <CopyIcon text={copy} label={copyLabel!} /> : null}</div>
      {children}
    </section>
  );
}

/** Tasks, pipelines and conversations a call names. */
export function EntityLinks({ links }: { links: readonly McpCallLink[] }) {
  const { t } = useLocale();
  if (!links.length) return null;
  return (
    <div className="tl-links">
      {links.map((link) => (
        <a key={`${link.kind}:${link.id}`} href={link.href} data-entity-link={link.kind} onClick={(event) => {
          if (link.kind === "conversation") return;
          event.preventDefault();
          window.dispatchEvent(new CustomEvent("llv:mcp-navigate", { detail: { kind: link.kind, id: link.id } }));
        }}>{mcpLinkLabel(t, link)}</a>
      ))}
    </div>
  );
}

/** How a call ended, when it ran and where: known also of one that printed nothing. */
function Facts({ item, exitCode, cwd }: { item: CallItem; exitCode: number | null; cwd: string }) {
  const { t } = useLocale();
  const from = hhmm(item.at);
  const to = item.at === null || item.durationMs === null ? "" : hhmm(item.at + item.durationMs);
  if (!from && exitCode === null && !cwd) return null;
  return (
    <div className="tl-detail-facts" data-detail-facts="">
      {exitCode === null ? null : <span>{t("conversation.detail.exit", { code: exitCode })}</span>}
      {from ? <span>{to && to !== from ? `${from}–${to}` : from}</span> : null}
      {cwd ? <span className="tl-detail-folder"><code>{cwd}</code><CopyIcon text={cwd} label={t("conversation.detail.copyFolder")} /></span> : null}
    </div>
  );
}

export function CallDetailView({ item, outputOnly = false }: { item: CallItem; outputOnly?: boolean }) {
  const { t } = useLocale();
  const { phone, stale } = useTimeline();
  const lineAt = useRawLine();
  const detail = useMemo(() => callDetail(item, item.line === null ? undefined : lineAt(item.line) ?? undefined), [item, lineAt]);
  const input = outputOnly ? null : detail.input;
  const { output } = detail;
  const failed = item.state === "failed";
  const text = output?.text.trim() ? output.text : "";
  const errors = output?.stderr.trim() ? output.stderr : "";
  const fields = input?.kind === "fields" ? input.fields : [];
  const nothing = !(input && (input.kind !== "fields" || fields.length)) && !text && !errors && !item.pictures.length;
  const running = item.state === "running" && !stale;
  return (
    <div data-call-detail={item.id}>
      <EntityLinks links={item.links} />
      <Facts item={item} exitCode={output?.exitCode ?? null} cwd={input?.kind === "command" ? input.cwd : ""} />
      {input?.kind === "changes" ? <DiffCard body={{ type: "diff", files: [...input.files], filesTruncated: input.more }} /> : null}
      {(input?.kind === "command" || fields.length || text || errors || item.pictures.length || nothing) ? (
        <div className="tl-detail">
          {input?.kind === "command" ? (
            <Section title={t("conversation.detail.command")} copy={input.text} copyLabel={t("conversation.detail.copyCommand")} data-detail-input="">
              <LongText text={input.text} />
            </Section>
          ) : fields.length ? (
            <Section title={t("conversation.detail.input")} copy={fields.length === 1 ? fields[0]!.value : fields.map(({ name, value }) => `${name}: ${value}`).join("\n")} copyLabel={t("conversation.detail.copyInput")} data-detail-input="">
              <dl>{fields.map(({ name, value }) => <div key={name} style={{ display: "contents" }}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
            </Section>
          ) : null}
          {text ? (
            <Section title={t("conversation.detail.output")} copy={text} copyLabel={t("tools.copyOutput")} data-detail-output="">
              <LongText text={text} fromEnd={failed} truncated={output?.truncated} />
            </Section>
          ) : null}
          {errors ? (
            <Section title={t("conversation.detail.errors")} copy={errors} copyLabel={t("tools.copyOutput")} data-detail-errors="">
              <LongText text={errors} fromEnd={failed} />
            </Section>
          ) : null}
          {item.pictures.length ? <section className={phone || text || errors ? undefined : "pt-3"}><PictureRows pictures={item.pictures} /></section> : null}
          {nothing ? <div className="tl-detail-note">{t(running ? "conversation.detail.waiting" : "conversation.detail.none")}</div> : null}
        </div>
      ) : null}
    </div>
  );
}
