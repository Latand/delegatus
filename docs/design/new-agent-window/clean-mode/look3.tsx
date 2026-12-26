/*
 * Look 3, «Одне поле»: the window is the message itself. The figure at its
 * left is who answers and opens the roles, what goes in lies on the message as
 * attachments, and the mode, the project and the agent stand in its foot.
 * After the start the attachments stay above the conversation.
 */
import { ChevronDown, X } from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { SettingSwitch } from "@/components/ProjectSettingRow";

import { t, WORDS, type Start } from "./data";
import {
  AddRule, AgentFace, Conversation, DesktopWindow, FOCUS, IconButton, partsOf, PhoneFoot, PhoneTitle, PhoneWindow, pickRole, Pickers, Question, RemoveRule, repoFile, RepoSwitch,
  roleChoices, RuleList, StartButton, StartedHeader, useDrop, type LookProps, type Part,
} from "./parts";

/** What goes in, as attachments of the message. A role's attachment opens its rules right under it, where nothing is covered. */
function Attachments({ start, change, phone, readOnly = false }: Omit<LookProps, "onClose"> & { readOnly?: boolean }) {
  const parts = partsOf(start, 18).filter((part) => !readOnly || part.on);
  const chip = (part: Part, inside: ReactNode, tight = false) => (
    <span className={`inline-flex max-w-full items-center gap-1.5 rounded-control border text-ui leading-4 ${phone ? "min-h-9 bg-card" : "min-h-7 bg-canvas"} ${tight ? "pl-2" : "px-2"} ${part.on ? part.id === "role" && start.open ? "border-accent" : "border-border" : "border-dashed border-strong text-secondary"}`}>
      {part.icon}
      <span className="min-w-0 py-1 [overflow-wrap:anywhere]">{part.id === "repo" ? repoFile(start) : part.label}{part.id === "role" ? <span className="text-muted"> · {part.note}</span> : null}</span>
      {inside}
    </span>
  );
  return (
      <div data-parts="" className={`flex flex-wrap items-center gap-x-1.5 ${phone ? "" : "gap-y-1.5"}`}>
        {parts.map((part) => {
          const key = `${part.id}${part.index ?? ""}`;
          const slot = `flex max-w-full items-center ${phone ? "min-h-11" : ""}`;
          if (part.id === "role") {
            return (
              <Fragment key={key}>
              <button type="button" data-part="role" aria-expanded={start.open} aria-label={`${WORDS.rules}: ${part.label}`} onClick={() => change({ open: !start.open })} className={`${slot} rounded-control ${FOCUS}`}>
                {chip(part, <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-muted ${start.open ? "rotate-180" : ""}`} aria-hidden />)}
              </button>
              {start.open && part.rules ? <div className="basis-full pb-1 pl-2"><RuleList rules={part.rules} phone={phone} /></div> : null}
              </Fragment>
            );
          }
          if (part.id === "repo" && start.mode === "clean" && !readOnly) return <span key={key} data-part="repo" className={slot}>{chip(part, <span className={phone ? "-my-1 -mr-1" : ""}><RepoSwitch start={start} change={change} phone={phone} /></span>)}</span>;
          if (part.id === "rule" && !readOnly) return <span key={key} data-part="rule" className={slot}>{chip(part, <span className={phone ? "-my-1" : ""}><RemoveRule start={start} change={change} index={part.index!} phone={phone} /></span>, true)}</span>;
          return <span key={key} data-part={part.id} className={slot}>{chip(part, null)}</span>;
        })}
        {readOnly ? null : <AddRule start={start} change={change} phone={phone} iconWidth="w-4" className="gap-1.5 px-2" />}
      </div>
  );
}

/** Who answers. In a clean start the figure opens the roles. */
function Figure({ start, change, phone }: Omit<LookProps, "onClose">) {
  const { drop, of, toggle } = useDrop(phone);
  if (start.mode === "usual") return <span className="pr-3.5"><AgentFace start={start} size={44} /></span>;
  return (
    <>
      <button type="button" data-figure="" aria-haspopup="menu" aria-expanded={of === "role"} aria-label={WORDS.role} title={WORDS.role} onClick={(event) => toggle("role", event.currentTarget)}
        className={`flex shrink-0 items-center gap-0.5 self-start rounded-control ${FOCUS}`}>
        <AgentFace start={start} size={44} />
        <ChevronDown className="h-3 w-3 text-muted" aria-hidden />
      </button>
      {drop("role", roleChoices(start), pickRole(change), WORDS.role)}
    </>
  );
}

function ModeSwitch({ start, change, phone }: { start: Start; change: LookProps["change"]; phone: boolean }) {
  const clean = start.mode === "clean";
  const word = <span className={clean ? "font-semibold" : "text-secondary"}>{WORDS.clean}</span>;
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-ui">
      {phone ? word : null}
      <SettingSwitch enabled={clean} size={phone ? "sheet" : "row"} aria-label={WORDS.clean} data-mode-switch="" onClick={() => change({ mode: clean ? "usual" : "clean" })} />
      {phone ? null : word}
    </span>
  );
}

export function LookField(props: LookProps) {
  const { start, change, phone, onClose } = props;
  if (phone) {
    return (
      <PhoneWindow start={start} title={<PhoneTitle start={start} />} action={start.started ? undefined : <ModeSwitch start={start} change={change} phone />}>
        {start.started ? (
          <>
            <div className="shrink-0 border-b border-border px-3 py-1"><Attachments start={start} change={change} phone readOnly /></div>
            <Conversation start={start} phone />
          </>
        ) : (
          <>
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pt-3">
              <div className="flex min-h-[132px] flex-1 gap-1.5 px-4">
                <Figure start={start} change={change} phone />
                <Question start={start} change={change} className="min-w-0 flex-1 bg-transparent pt-3" />
              </div>
              <div className="px-4 py-2"><Attachments start={start} change={change} phone /></div>
              <div className="flex items-center justify-between border-t border-border px-2"><Pickers start={start} change={change} phone labelled={false} /></div>
            </div>
            <PhoneFoot start={start} change={change} />
          </>
        )}
      </PhoneWindow>
    );
  }
  return (
    <DesktopWindow width={680} flush tall={start.started} onClose={onClose}>
      {start.started ? (
        <Conversation start={start} phone={false} header={<div className="flex shrink-0 flex-col gap-1.5"><StartedHeader start={start} onClose={onClose} /><Attachments start={start} change={change} phone={false} readOnly /></div>} />
      ) : (
        <>
          <div className="flex min-h-0 flex-col overflow-y-auto">
            <div className="flex shrink-0 gap-1.5 pl-4 pr-3 pt-4">
              <Figure start={start} change={change} phone={false} />
              <Question start={start} change={change} className="min-h-[104px] min-w-0 flex-1 bg-transparent pt-3" />
              <IconButton label={t("common.close")} onClick={onClose}><X className="h-4 w-4" aria-hidden /></IconButton>
            </div>
            <div className="px-4 pb-3"><Attachments start={start} change={change} phone={false} /></div>
          </div>
          <div className="flex shrink-0 items-center gap-1 border-t border-border bg-canvas px-3 py-2">
            <ModeSwitch start={start} change={change} phone={false} />
            <span className="w-2" />
            <Pickers start={start} change={change} phone={false} labelled={false} />
            <span className="flex-1" />
            <StartButton start={start} change={change} />
          </div>
        </>
      )}
    </DesktopWindow>
  );
}
