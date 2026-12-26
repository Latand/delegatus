/*
 * Look 2, «Дві половини»: the question on the left, what goes in on the right,
 * always in sight. At the head of the right half stands who will answer, with
 * the switch «Чистий» and the role beside the figure: turning the switch on
 * undresses the figure and strikes our memory and rules out of the list under
 * it. After the start the list stays beside the conversation, and on the phone
 * as a strip above it.
 */
import { ChevronDown } from "lucide-react";
import { useState } from "react";

import { SettingSwitch } from "@/components/ProjectSettingRow";

import { t, WORDS } from "./data";
import {
  AddRule, AgentFace, Conversation, DesktopWindow, FIELD, FOCUS, nameOf, OUT, partsOf, PhoneFoot, PhoneTitle, PhoneWindow, pickRole, Pickers, Question, ReadRules, RemoveRule,
  RepoSwitch, roleChoices, roleOf, RuleList, StartButton, StartedHeader, summary, useDrop, useLowerThan, type LookProps, type Part,
} from "./parts";

/** Who will answer, how clean, and the role: the figure changes with both. */
function Who({ start, change, phone }: Omit<LookProps, "onClose">) {
  const { drop, of, toggle } = useDrop(phone);
  const clean = start.mode === "clean";
  const role = roleOf(start);
  return (
    <div data-who="" className={`flex items-center gap-3 ${phone ? "min-h-[88px]" : "min-h-[68px]"}`}>
      <AgentFace start={start} size={64} />
      <div className={`flex min-w-0 flex-1 flex-col ${phone ? "" : "gap-1"}`}>
        <div className={`flex items-center justify-between gap-2 ${phone ? "min-h-11" : "min-h-8"}`}>
          <span className={`text-body ${clean ? "font-semibold" : "text-secondary"}`}>{WORDS.clean}</span>
          <span className={phone ? "-mr-1.5" : ""}><SettingSwitch enabled={clean} size={phone ? "sheet" : "row"} aria-label={WORDS.clean} data-mode-switch="" onClick={() => change({ mode: clean ? "usual" : "clean" })} /></span>
        </div>
        {clean ? (
          <button type="button" data-add-role="" aria-haspopup="menu" aria-expanded={of === "role"} aria-label={role ? `${WORDS.role}: ${nameOf(role)}` : WORDS.addRole} onClick={(event) => toggle("role", event.currentTarget)}
            className={`flex w-full items-center gap-2 rounded-control border px-2.5 text-left text-ui ${role ? "border-border bg-raised" : "border-dashed border-strong text-secondary hover:text-primary"} ${phone ? "min-h-11" : "min-h-8"} ${FOCUS}`}>
            <span className="min-w-0 flex-1 leading-4">{role ? nameOf(role) : WORDS.addRole}</span>
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
          </button>
        ) : null}
      </div>
      {/* As wide as the half, so it covers whole rows of the list under it. */}
      {drop("role", roleChoices(start), pickRole(change), WORDS.role, 280, "right")}
    </div>
  );
}

function Load({ start, change, phone, readOnly = false }: Omit<LookProps, "onClose"> & { readOnly?: boolean }) {
  const row = (part: Part) => (
    <div key={`${part.id}${part.index ?? ""}`} data-part={part.id} className="flex flex-col">
      <div className={`flex items-center gap-2.5 text-ui ${phone ? "min-h-11" : "min-h-10"}`}>
        <span className={`grid w-[18px] shrink-0 place-items-center ${part.on ? "" : "opacity-60"}`}>{part.icon}</span>
        <span className="flex min-w-0 flex-1 flex-col leading-4">
          <span className={part.on ? "" : part.id === "repo" ? "text-secondary" : OUT}>{part.label}</span>
          {part.note ? <span className="text-label text-muted">{part.note}</span> : null}
        </span>
        {part.rules ? <ReadRules start={start} change={change} rules={part.rules} phone={phone} />
          : part.id === "repo" && start.mode === "clean" && !readOnly ? <span className={phone ? "-mr-1.5" : ""}><RepoSwitch start={start} change={change} phone={phone} /></span>
            : part.id === "rule" && !readOnly ? <span className={phone ? "-mr-3" : "-mr-1.5"}><RemoveRule start={start} change={change} index={part.index!} phone={phone} /></span> : null}
      </div>
      {part.rules && start.read ? <div className="pb-1 pl-7"><RuleList start={start} rules={part.rules} phone={phone} /></div> : null}
    </div>
  );
  return (
    <div data-parts="" className="flex flex-col">
      {partsOf(start, 18).filter((part) => !readOnly || part.on).map(row)}
      {readOnly ? null : <AddRule start={start} change={change} phone={phone} iconWidth="w-[18px]" tall className="gap-2.5" />}
    </div>
  );
}

/** The list under its heading. */
function Got({ start, change, phone }: Omit<LookProps, "onClose">) {
  return (
    <>
      <h3 className={`text-body font-semibold leading-5 ${start.started ? "" : "pt-4"}`}>{start.started ? WORDS.agentGot : WORDS.agentGets}</h3>
      <Load start={start} change={change} phone={phone} readOnly={start.started} />
    </>
  );
}

/** The right half on the phone after the start: a strip that names what went in and unfolds in its place. */
function Strip({ start, change }: Pick<LookProps, "start" | "change">) {
  const [open, setOpen] = useState(false);
  return (
    <section aria-label={WORDS.agentGot} data-load={start.mode} className="shrink-0 border-b border-border bg-canvas px-4">
      <button type="button" data-got="" aria-expanded={open} onClick={() => setOpen(!open)} className={`flex min-h-[52px] w-full items-center gap-2 rounded-control py-2 text-left ${FOCUS}`}>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-ui font-semibold leading-4">{WORDS.agentGot}</span>
          {open ? null : <span className="text-ui leading-4 text-secondary">{summary(start)}</span>}
        </span>
        <ChevronDown className={`h-4 w-4 shrink-0 text-muted ${open ? "rotate-180" : ""}`} aria-hidden />
      </button>
      {open ? <div className="max-h-[50dvh] overflow-y-auto pb-2"><Load start={start} change={change} phone readOnly /></div> : null}
    </section>
  );
}

export function LookHalves({ start, change, phone, onClose }: LookProps) {
  const keyboard = useLowerThan(620);
  if (phone) {
    return (
      <PhoneWindow start={start} title={<PhoneTitle start={start} />}>
        {start.started ? (
          <>
            <Strip start={start} change={change} />
            <Conversation start={start} phone />
          </>
        ) : (
          <>
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
              {/* With the keyboard open the first screen ends after the figure, and the list starts on the next one. */}
              <div className={`flex flex-col ${keyboard ? "min-h-full shrink-0" : "flex-1"}`}>
                <div className="flex flex-1 flex-col gap-2 px-4 py-3">
                  <Question start={start} change={change} className={`min-h-[96px] flex-1 ${FIELD}`} />
                  <div className={keyboard ? "grid grid-cols-2 gap-2" : "contents"}><Pickers start={start} change={change} phone labelled={!keyboard} boxed /></div>
                </div>
                <div className={`border-t border-border px-4 pt-1 ${keyboard ? "pb-2" : ""}`}><Who start={start} change={change} phone /></div>
              </div>
              <section aria-label={WORDS.agentGets} data-load={start.mode} className="px-4"><Got start={start} change={change} phone /></section>
            </div>
            <PhoneFoot start={start} change={change} />
          </>
        )}
      </PhoneWindow>
    );
  }
  return (
    <DesktopWindow width={880} flush tall={start.started} onClose={onClose}>
      <div className="flex min-h-0 flex-1">
        {start.started ? (
          <div className="flex min-w-0 flex-1"><Conversation start={start} phone={false} header={<StartedHeader start={start} onClose={onClose} />} /></div>
        ) : (
          <div className="flex min-w-0 flex-1 flex-col gap-3 p-4">
            <h2 className="text-title font-semibold">{t("nav.newAgent")}</h2>
            <Question start={start} change={change} className={`min-h-[132px] flex-1 ${FIELD}`} />
            <Pickers start={start} change={change} phone={false} labelled />
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={onClose} className={`h-8 rounded-control px-3 text-ui text-secondary hover:text-primary ${FOCUS}`}>{t("common.cancel")}</button>
              <StartButton start={start} change={change} />
            </div>
          </div>
        )}
        <section aria-label={start.started ? WORDS.agentGot : WORDS.agentGets} data-load={start.mode} className="flex w-[312px] shrink-0 flex-col overflow-y-auto border-l border-border bg-canvas px-4 pb-3 pt-4">
          {start.started ? null : <Who start={start} change={change} phone={false} />}
          <Got start={start} change={change} phone={false} />
        </section>
      </div>
    </DesktopWindow>
  );
}
