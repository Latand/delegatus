/*
 * Look 2, «Дві половини»: the question on the left, what goes in on the right,
 * always in sight. The switch «Чистий» stands at the head of the right half,
 * and turning it on empties the half before the person's eyes. After the start
 * the right half stays beside the conversation.
 */
import { ChevronDown, X } from "lucide-react";

import { SettingSwitch } from "@/components/ProjectSettingRow";

import { t, WORDS } from "./data";
import {
  AddRule, Conversation, DesktopWindow, FIELD, FOCUS, IconButton, partsOf, PhoneFoot, PhoneGot, PhoneTitle, PhoneWindow, pickRole, Pickers, Question, RemoveRule, RepoSwitch,
  roleChoices, roleOf, RuleList, StartButton, StartedHeader, useDrop, type LookProps, type Part,
} from "./parts";

/** An empty place in the load: a dashed ring where a figure could stand. */
const EmptyPlace = () => <span aria-hidden className="block h-7 w-7 rounded-full border-2 border-dashed border-strong" />;

function Load({ start, change, phone, readOnly = false }: Omit<LookProps, "onClose"> & { readOnly?: boolean }) {
  const { drop, of, toggle } = useDrop(phone);
  const role = roleOf(start);
  const parts = partsOf(start, 28).filter((part) => !readOnly || part.on);
  const row = (part: Part) => (
    <div key={`${part.id}${part.index ?? ""}`} data-part={part.id} className="flex flex-col">
      <div className={`flex items-center gap-2.5 text-ui ${phone ? "min-h-11" : "min-h-10"}`}>
        <span className={`grid w-7 shrink-0 place-items-center ${part.on ? "" : "opacity-60"}`}>{part.icon}</span>
        <span className="flex min-w-0 flex-1 flex-col leading-4">
          <span className={part.on ? "text-primary" : "text-secondary"}>{part.label}</span>
          {part.note ? <span className="text-label text-muted">{part.note}</span> : null}
        </span>
        {part.id === "repo" && start.mode === "clean" && !readOnly ? <RepoSwitch start={start} change={change} phone={phone} />
          : part.id === "rule" && !readOnly ? <RemoveRule start={start} change={change} index={part.index!} phone={phone} />
            : part.id === "role" ? (
              <span className="flex">
                <IconButton label={`${WORDS.rules}: ${part.label}`} phone={phone} onClick={() => change({ open: !start.open })}><ChevronDown className={`h-4 w-4 ${start.open ? "rotate-180" : ""}`} aria-hidden /></IconButton>
                {readOnly ? null : <IconButton label={`${WORDS.remove}: ${part.label}`} phone={phone} onClick={() => change({ role: null, open: false })}><X className="h-3.5 w-3.5" aria-hidden /></IconButton>}
              </span>
            ) : null}
      </div>
      {part.rules && start.open ? <div className="pb-1 pl-[38px]"><RuleList rules={part.rules} phone={phone} /></div> : null}
    </div>
  );
  return (
    <div data-parts="" className="flex flex-col">
      {parts.filter(({ id }) => id === "tools" || id === "memory" || id === "role").map(row)}
      {!readOnly && start.mode === "clean" && !role ? (
        <button type="button" data-add-role="" aria-haspopup="menu" aria-expanded={of === "role"} onClick={(event) => toggle("role", event.currentTarget)}
          className={`flex w-full items-center gap-2.5 rounded-control text-left text-ui font-semibold text-secondary hover:text-primary ${phone ? "min-h-11" : "min-h-10"} ${FOCUS}`}>
          <EmptyPlace />
          <span className="flex-1">{WORDS.addRole}</span>
          <ChevronDown className="mr-1.5 h-4 w-4 text-muted" aria-hidden />
        </button>
      ) : null}
      {parts.filter(({ id }) => id === "repo" || id === "rule").map(row)}
      {readOnly ? null : <AddRule start={start} change={change} phone={phone} iconWidth="w-7" className="gap-2.5" />}
      {drop("role", roleChoices(start), pickRole(change), WORDS.role)}
    </div>
  );
}

function Half({ start, change, phone }: Omit<LookProps, "onClose">) {
  const clean = start.mode === "clean";
  return (
    <section aria-label={WORDS.agentGets} data-load={start.mode} className={`flex min-w-0 flex-col ${phone ? "border-t border-border bg-canvas px-4 py-2" : "w-[312px] shrink-0 overflow-y-auto border-l border-border bg-canvas px-4 pb-4 pt-3"}`}>
      <div className={`flex items-center gap-2 ${phone ? "min-h-11" : "min-h-8 pb-1"}`}>
        <h3 className="min-w-0 flex-1 text-body font-semibold">{start.started ? WORDS.agentGot : WORDS.agentGets}</h3>
        {start.started ? null : (
          <>
            <span className={`text-ui ${clean ? "font-semibold" : "text-secondary"}`}>{WORDS.clean}</span>
            <SettingSwitch enabled={clean} size={phone ? "sheet" : "row"} aria-label={WORDS.clean} data-mode-switch="" onClick={() => change({ mode: clean ? "usual" : "clean" })} />
          </>
        )}
      </div>
      <Load start={start} change={change} phone={phone} readOnly={start.started} />
    </section>
  );
}

export function LookHalves({ start, change, phone, onClose }: LookProps) {
  if (phone) {
    return (
      <PhoneWindow start={start} title={<PhoneTitle start={start} />} action={start.started ? <PhoneGot><Load start={start} change={change} phone readOnly /></PhoneGot> : undefined}>
        {start.started ? <Conversation start={start} phone /> : (
          <>
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
              <div className="flex flex-1 flex-col gap-2 px-4 py-3">
                <Question start={start} change={change} className={`min-h-[120px] flex-1 ${FIELD}`} />
                <Pickers start={start} change={change} phone labelled />
              </div>
              <Half start={start} change={change} phone />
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
        <Half start={start} change={change} phone={false} />
      </div>
    </DesktopWindow>
  );
}
