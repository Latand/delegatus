/*
 * Look 1, «Обличчя»: the first question is who will answer. Two figures stand
 * at the head of the window and the chosen one steps forward. Under a clean
 * start the roles stand in a row of costumes: a press dresses the figure,
 * a second press undresses it. What goes in is one more line of the form, with
 * the repository's switch always under it.
 */
import { ChevronDown, Wrench } from "lucide-react";
import { useState } from "react";

import { RoleAvatar } from "@/components/brand/RoleAvatar";
import { WholeRows } from "@/components/navigation/WholeRows";

import { t, WORDS, type Start } from "./data";
import {
  AddRule, AgentFace, Conversation, DesktopWindow, FIELD, FOCUS, glyphOf, nameOf, OUT, partsOf, PhoneFoot, PhoneSheet, PhoneTitle, PhoneWindow, Pickers, Question,
  ReadRules, RemoveRule, RepoSwitch, ROLES, roleOf, RuleList, StartButton, StartedHeader, summary, useLowerThan, type LookProps, type Part,
} from "./parts";

/** The two figures, and under a clean start the costumes. `low`: the figures shrink into one line, so the question stays in sight. */
function Stage({ start, change, phone, low }: LookProps & { low: boolean }) {
  const role = roleOf(start);
  const title = phone ? null : <h2 className="min-w-0 flex-1 text-title font-semibold">{t("nav.newAgent")}</h2>;
  const figure = (mode: Start["mode"], name: string) => {
    const chosen = start.mode === mode;
    return (
      <button
        type="button"
        role="radio"
        aria-checked={chosen}
        data-mode={mode}
        onClick={() => change({ mode })}
        className={`flex items-center rounded-surface ${low ? `h-11 gap-2 px-3 ${phone ? "flex-1 justify-center" : ""}` : "flex-1 flex-col gap-1.5 pb-2.5 pt-3"} ${chosen ? "bg-raised shadow-1" : "hover:bg-sunken"} ${FOCUS}`}
      >
        <span className={chosen ? "" : "opacity-55 grayscale"}><AgentFace start={{ ...start, mode, role: chosen ? start.role : null }} size={low ? 32 : 72} /></span>
        <span className={`text-body leading-5 ${chosen ? "font-semibold" : "text-secondary"}`}>{name}</span>
      </button>
    );
  };
  return (
    <div className={`flex shrink-0 flex-col bg-canvas ${low ? "gap-2" : "gap-3"} ${phone ? "px-4 py-3" : "-mx-4 -mt-4 border-b border-border px-4 pb-3 pt-4"}`}>
      {low ? null : title}
      <div className="flex items-center gap-2">
        {low ? title : null}
        <div role="radiogroup" aria-label={t("nav.start.agent")} className={`flex gap-2 ${low && !phone ? "" : "flex-1"}`}>
          {figure("usual", WORDS.usual)}
          {figure("clean", WORDS.clean)}
        </div>
      </div>
      {start.mode === "clean" ? (
        <div className="flex items-center gap-2">
          <span className="w-[72px] shrink-0 text-ui leading-4 text-secondary">{role ? <b className="font-semibold text-primary">{nameOf(role)}</b> : WORDS.role}</span>
          <div role="group" aria-label={WORDS.role} data-roles="" className="flex flex-1 justify-between">
            {ROLES.map((entry) => {
              const worn = entry === role;
              return (
                <button key={entry} type="button" data-role-choice={entry} aria-pressed={worn} aria-label={nameOf(entry)} title={nameOf(entry)} onClick={() => change({ role: worn ? null : entry })}
                  className={`grid place-items-center rounded-control border ${phone ? "h-11 w-9" : "h-10 w-10"} ${worn ? "border-accent bg-raised" : "border-transparent hover:bg-raised"} ${FOCUS}`}>
                  <RoleAvatar role={entry} size={phone ? 30 : 32} />
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** The repository's part and its switch: one row, the same in the closed form and in the open list. */
function RepoRow({ part, start, change, phone }: Omit<LookProps, "onClose"> & { part: Part }) {
  return (
    <div data-part="repo" className={`flex items-center gap-2 text-ui ${phone ? "min-h-[52px]" : "min-h-10"}`}>
      <span className="grid w-3.5 shrink-0 place-items-center">{part.icon}</span>
      <span className={`flex min-w-0 flex-1 flex-col leading-4 ${part.on ? "" : "text-secondary"}`}>{part.label}<span className="text-label text-muted">{part.note}</span></span>
      {start.mode === "clean" && !start.started ? <span className={phone ? "-mr-1.5" : ""}><RepoSwitch start={start} change={change} phone={phone} /></span> : null}
    </div>
  );
}

function Rows({ start, change, phone, readOnly = false, withRepo = true, onFold }: Omit<LookProps, "onClose"> & { readOnly?: boolean; withRepo?: boolean; onFold?: () => void }) {
  const height = phone ? "min-h-11" : "min-h-8";
  const parts = partsOf(start, 14).filter((part) => (part.on || !readOnly) && (withRepo || part.id !== "repo"));
  return (
    <div data-parts="" className="flex flex-col">
      {parts.map((part) => (part.id === "repo" ? <div key="repo" data-snap=""><RepoRow part={part} start={start} change={change} phone={phone} /></div> : (
        <div key={`${part.id}${part.index ?? ""}`} data-part={part.id} data-snap="" className="flex flex-col">
          {part.id === "tools" && onFold ? (
            /* Opened, the line's own first word is the first row, so nothing is said twice. */
            <button type="button" data-gets="" aria-expanded aria-label={WORDS.agentGets} onClick={onFold} className={`flex items-center gap-2 rounded-control text-left text-ui ${height} ${FOCUS}`}>
              <span className="grid w-3.5 shrink-0 place-items-center">{part.icon}</span>
              <span className="min-w-0 flex-1 leading-4">{part.label}</span>
              <ChevronDown className="h-3.5 w-3.5 shrink-0 rotate-180 text-muted" aria-hidden />
            </button>
          ) : (
            <div className={`flex items-center gap-2 text-ui ${height}`}>
              <span className={`grid w-3.5 shrink-0 place-items-center ${part.on ? "" : "opacity-60"}`}>{part.icon}</span>
              <span className="min-w-0 flex-1 leading-4"><span className={part.on ? "" : OUT}>{part.label}</span></span>
              {part.rules ? <ReadRules start={start} change={change} rules={part.rules} phone={phone} /> : null}
              {part.id === "rule" && !readOnly ? <span className={phone ? "-mr-3" : "-mr-1.5"}><RemoveRule start={start} change={change} index={part.index!} phone={phone} /></span> : null}
            </div>
          )}
          {part.rules && start.read ? <div className="pl-[22px]"><RuleList start={start} rules={part.rules} phone={phone} /></div> : null}
        </div>
      )))}
      {readOnly ? null : <div data-snap="" className="flex flex-col"><AddRule start={start} change={change} phone={phone} iconWidth="w-3.5" /></div>}
    </div>
  );
}

/** The third line of the form: what goes in, opened in its own place, and on the phone in the product's sheet.
    The repository's switch stands under it whether the list is open or not. */
function Gets({ start, change, phone }: Omit<LookProps, "onClose">) {
  const repo = start.mode === "clean" ? partsOf(start, 14).find(({ id }) => id === "repo") : undefined;
  const unfolded = start.open && !phone;
  return (
    <div className={`flex gap-2 text-ui ${unfolded ? "min-h-[150px]" : "shrink-0"}`}>
      <span className={`w-14 shrink-0 text-secondary ${phone ? "pt-3.5" : "pt-2"}`}>{WORDS.gets}</span>
      <div data-gets-box="" className="flex min-h-0 min-w-0 flex-1 flex-col rounded-control border border-border bg-canvas max-sm:bg-card">
        {unfolded ? <WholeRows of="agent" className="px-2.5"><Rows start={start} change={change} phone={false} withRepo={!repo} onFold={() => change({ open: false })} /></WholeRows> : (
          <button type="button" data-gets="" aria-expanded={start.open} aria-label={WORDS.agentGets} onClick={() => change({ open: true })}
            className={`flex w-full shrink-0 items-center gap-2 rounded-control px-2.5 text-left ${phone ? "min-h-11" : "min-h-8"} ${FOCUS}`}>
            <span className="grid w-3.5 shrink-0 place-items-center">{glyphOf(Wrench, 14)}</span>
            <span className="min-w-0 flex-1 py-1 leading-4">{summary(start, !repo)}</span>
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
          </button>
        )}
        {repo ? <div className="shrink-0 border-t border-border px-2.5"><RepoRow part={repo} start={start} change={change} phone={phone} /></div> : null}
      </div>
      {start.open && phone ? <PhoneSheet title={WORDS.agentGets} onClose={() => change({ open: false })}><div className="px-4 pb-4"><Rows start={start} change={change} phone /></div></PhoneSheet> : null}
    </div>
  );
}

/** «Отримав», in the started window's header and in the phone's bar. */
function GotButton({ open, phone, onClick }: { open: boolean; phone: boolean; onClick: () => void }) {
  return (
    <button type="button" data-got="" aria-expanded={open} aria-label={WORDS.agentGot} onClick={onClick}
      className={`flex shrink-0 items-center gap-1 rounded-control px-2 text-ui text-secondary hover:bg-canvas hover:text-primary ${phone ? "h-11" : "h-7"} ${FOCUS}`}>
      {WORDS.got}<ChevronDown className={`h-3.5 w-3.5 text-muted ${open ? "rotate-180" : ""}`} aria-hidden />
    </button>
  );
}

/** The header of the started window: the list opens inside it, and the conversation moves down. */
function GotHeader({ start, change, onClose }: LookProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <StartedHeader start={start} onClose={onClose}><GotButton open={open} phone={false} onClick={() => setOpen(!open)} /></StartedHeader>
      {open ? <div className="pl-[46px] pr-2 pt-1.5"><Rows start={start} change={change} phone={false} readOnly /></div> : null}
    </>
  );
}

function PhoneGot({ start, change }: Pick<LookProps, "start" | "change">) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <GotButton open={open} phone onClick={() => setOpen(true)} />
      {open ? <PhoneSheet title={WORDS.agentGot} onClose={() => setOpen(false)}><div className="px-4 pb-4"><Rows start={start} change={change} phone readOnly /></div></PhoneSheet> : null}
    </>
  );
}

export function LookFaces(props: LookProps) {
  const { start, change, phone, onClose } = props;
  const keyboard = useLowerThan(620);
  /* The big figures leave when the page is too low for them and the open list together. */
  const small = useLowerThan(start.open ? 860 : 660);
  if (phone) {
    return (
      <PhoneWindow start={start} title={<PhoneTitle start={start} />} action={start.started ? <PhoneGot start={start} change={change} /> : undefined}>
        {start.started ? <Conversation start={start} phone /> : (
          <>
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
              <Stage {...props} low={keyboard} />
              <div className="flex flex-1 flex-col gap-2 px-4 py-3">
                <Question start={start} change={change} className={`${keyboard ? "shrink-0 grow basis-[72px]" : "min-h-[120px] flex-1"} ${FIELD}`} />
                <div className={keyboard ? "grid grid-cols-2 gap-2" : "contents"}><Pickers start={start} change={change} phone labelled={!keyboard} boxed /></div>
                <Gets start={start} change={change} phone />
              </div>
            </div>
            <PhoneFoot start={start} change={change} />
          </>
        )}
      </PhoneWindow>
    );
  }
  return (
    <DesktopWindow width={560} flush={start.started} tall={start.started} onClose={onClose}>
      {start.started ? (
        <Conversation start={start} phone={false} header={<GotHeader {...props} />} />
      ) : (
        <>
          <Stage {...props} low={small} />
          <div className="-mx-4 flex min-h-0 flex-col gap-3 overflow-y-auto px-4">
            <Question start={start} change={change} className={`shrink-0 ${small ? "h-16" : "min-h-[104px]"} ${FIELD}`} />
            <div className="grid shrink-0 grid-cols-2 gap-3"><Pickers start={start} change={change} phone={false} labelled /></div>
            <Gets start={start} change={change} phone={false} />
          </div>
          <div className="flex shrink-0 justify-end gap-2 pt-1">
            <button type="button" onClick={onClose} className={`h-8 rounded-control px-3 text-ui text-secondary hover:text-primary ${FOCUS}`}>{t("common.cancel")}</button>
            <StartButton start={start} change={change} />
          </div>
        </>
      )}
    </DesktopWindow>
  );
}
