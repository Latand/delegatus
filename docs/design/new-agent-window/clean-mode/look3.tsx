/*
 * Look 3, «Одне поле»: the window is the message itself. The figure at its
 * left is who answers. What goes in lies on the message as attachments, what
 * stays out is struck through among them, and a role or a rule is added after
 * the last one. The mode, the project and the agent stand in the foot. After
 * the start the attachments stay above the conversation.
 */
import { ChevronDown, Plus, X } from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { SettingSwitch } from "@/components/ProjectSettingRow";

import { t, WORDS, type Start } from "./data";
import {
  AddRule, AgentFace, Conversation, DesktopWindow, FOCUS, IconButton, nameOf, OUT, partsOf, PhoneFoot, PhoneTitle, PhoneWindow, pickRole, Pickers, Question, ReadRules, RemoveRule,
  RepoSwitch, roleChoices, roleOf, RuleList, StartButton, StartedHeader, useDrop, type LookProps, type Part,
} from "./parts";

/** What goes in, as attachments of the message. The role's opens its rules right under it, where nothing is covered. */
function Attachments({ start, change, phone, readOnly = false }: Omit<LookProps, "onClose"> & { readOnly?: boolean }) {
  const { drop, of, toggle } = useDrop(phone);
  const role = roleOf(start);
  const parts = partsOf(start, 14).filter((part) => !readOnly || part.on);
  const chip = (part: Part, label: ReactNode, inside: ReactNode = null) => (
    <span key={`${part.id}${part.index ?? ""}`} data-part={part.id} className={`flex max-w-full items-center ${phone ? "min-h-11" : ""}`}>
      <span className={`inline-flex max-w-full items-center gap-1.5 rounded-control border px-2 text-ui leading-4 ${phone ? "min-h-9 bg-card" : "min-h-7 bg-canvas"} ${part.on ? "border-border" : "border-dashed border-strong text-secondary"}`}>
        <span className={`shrink-0 ${part.on ? "" : "opacity-60"}`}>{part.icon}</span>
        {label}
        {inside}
      </span>
    </span>
  );
  const words = (part: Part) => <span className={`min-w-0 py-1 [overflow-wrap:anywhere] ${part.on || part.id === "repo" ? "" : OUT}`}>{part.id === "repo" ? part.note : part.label}</span>;
  const press = phone ? "-my-1 min-h-11" : "-my-px min-h-7";
  return (
    <div data-parts="" className={`flex flex-wrap items-center gap-x-1.5 ${phone ? "" : "gap-y-1.5"}`}>
      {parts.map((part) => {
        if (part.rules && role) {
          return (
            <Fragment key="role">
              {chip(part, readOnly ? <span>{nameOf(role)}</span> : (
                <button type="button" data-change-role="" aria-haspopup="menu" aria-expanded={of === "role"} aria-label={`${WORDS.role}: ${nameOf(role)}`} onClick={(event) => toggle("role", event.currentTarget)} className={`flex items-center gap-1.5 rounded-control ${press} ${FOCUS}`}>
                  {nameOf(role)}<ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
                </button>
              ), <><span aria-hidden className="h-4 w-px bg-border" /><ReadRules start={start} change={change} rules={part.rules} phone={phone} className={phone ? "-my-1" : "-my-px"} /></>)}
              {start.read ? <div className="basis-full pb-1 pl-2"><RuleList start={start} rules={part.rules} phone={phone} /></div> : null}
            </Fragment>
          );
        }
        if (part.id === "repo" && start.mode === "clean" && !readOnly) return chip(part, words(part), <span className={phone ? "-my-1 -mr-1.5" : ""}><RepoSwitch start={start} change={change} phone={phone} /></span>);
        if (part.id === "rule" && !readOnly) return chip(part, words(part), <span className={phone ? "-my-1 -mr-2" : "-my-px -mr-2"}><RemoveRule start={start} change={change} index={part.index!} phone={phone} /></span>);
        return chip(part, words(part));
      })}
      {readOnly ? null : (
        /* What a person can add stands under what is there, always in the same place. */
        <span className="flex basis-full items-center gap-x-1.5">
          {start.mode === "clean" && !role ? (
            <button type="button" data-add-role="" aria-haspopup="menu" aria-expanded={of === "role"} onClick={(event) => toggle("role", event.currentTarget)}
              className={`flex items-center gap-1.5 rounded-control px-2 text-ui font-semibold text-secondary hover:text-primary ${phone ? "min-h-11" : "min-h-8"} shrink-0 ${FOCUS}`}>
              <Plus className="h-4 w-4" aria-hidden />{WORDS.addRole}
            </button>
          ) : null}
          <AddRule start={start} change={change} phone={phone} iconWidth="w-4" className="gap-1.5 px-2" />
        </span>
      )}
      {drop("role", roleChoices(start), pickRole(change), WORDS.role, role ? 200 : 220)}
    </div>
  );
}

function ModeSwitch({ start, change, phone }: { start: Start; change: LookProps["change"]; phone: boolean }) {
  const clean = start.mode === "clean";
  const word = <span className={clean ? "font-semibold" : "text-secondary"}>{WORDS.clean}</span>;
  return (
    <span className={`flex shrink-0 items-center gap-1.5 text-ui ${phone ? "mr-1.5" : ""}`}>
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
            <div className="shrink-0 border-b border-border px-4 py-1"><Attachments start={start} change={change} phone readOnly /></div>
            <Conversation start={start} phone />
          </>
        ) : (
          <>
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pt-3">
              <div className="flex min-h-[132px] flex-1 gap-3.5 px-4">
                <AgentFace start={start} size={44} />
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
            <div className="flex shrink-0 gap-3.5 px-4 pt-4">
              <AgentFace start={start} size={44} />
              <Question start={start} change={change} className="min-h-[104px] min-w-0 flex-1 bg-transparent pt-3" />
              <IconButton label={t("common.close")} onClick={onClose}><X className="h-4 w-4" aria-hidden /></IconButton>
            </div>
            <div className="px-4 pb-3"><Attachments start={start} change={change} phone={false} /></div>
          </div>
          <div className="flex shrink-0 items-center gap-1 border-t border-border bg-canvas px-4 py-2">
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
