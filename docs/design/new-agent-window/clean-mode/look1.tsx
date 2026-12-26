/*
 * Look 1, «Обличчя»: the first question is who will answer. Two figures stand
 * at the head of the window and the chosen one steps forward. Under a clean
 * start the roles stand in a row of costumes: a press dresses the figure,
 * a second press undresses it. What goes in is one more line of the form.
 */
import { ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { RoleAvatar } from "@/components/brand/RoleAvatar";

import { t, WORDS, type Start } from "./data";
import {
  AddRule, AgentFace, Conversation, DesktopWindow, FIELD, FOCUS, nameOf, partsOf, PhoneFoot, PhoneGot, PhoneTitle, PhoneWindow, Pickers, Question,
  RemoveRule, repoFile, RepoSwitch, ROLES, roleOf, RuleList, StartButton, StartedHeader, type LookProps,
} from "./parts";

/** The two figures, and under a clean start the costumes. */
function Stage({ start, change, phone }: LookProps) {
  const role = roleOf(start);
  const figure = (mode: Start["mode"], name: string) => {
    const chosen = start.mode === mode;
    return (
      <button
        type="button"
        role="radio"
        aria-checked={chosen}
        data-mode={mode}
        onClick={() => change({ mode })}
        className={`flex flex-1 flex-col items-center gap-1.5 rounded-surface pb-2.5 pt-3 ${chosen ? "bg-raised shadow-1" : "hover:bg-sunken"} ${FOCUS}`}
      >
        <span className={chosen ? "" : "opacity-55 grayscale"}><AgentFace start={{ ...start, mode, role: chosen ? start.role : null }} size={72} /></span>
        <span className={`text-body leading-5 ${chosen ? "font-semibold" : "text-secondary"}`}>{name}</span>
      </button>
    );
  };
  return (
    <div className={`flex flex-col gap-3 bg-canvas ${phone ? "px-4 py-3" : "-mx-4 -mt-4 border-b border-border px-4 pb-3 pt-4"}`}>
      {phone ? null : <h2 className="text-title font-semibold">{t("nav.newAgent")}</h2>}
      <div role="radiogroup" aria-label={t("nav.start.agent")} className="flex gap-2">
        {figure("usual", WORDS.usual)}
        {figure("clean", WORDS.clean)}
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

const lower = (text: string) => text.charAt(0).toLocaleLowerCase("uk") + text.slice(1);
/** What goes in, as one sentence. */
function summary(start: Start): string {
  const parts = partsOf(start, 16).filter((part) => part.on);
  if (parts.length === 1) return `Лише ${lower(parts[0]!.label)}`;
  const own = start.rules.length;
  const words = parts.filter(({ id }) => id !== "rule").map((part) => (part.id === "tools" ? part.label : part.id === "role" ? "пам’ять ролі" : lower(part.label)));
  return [...words, ...(own ? [lower(own === 1 ? WORDS.yourRule : t("roleMemory.total", { count: own }))] : [])].join(", ");
}

function Rows({ start, change, phone, readOnly = false, onFold }: Omit<LookProps, "onClose"> & { readOnly?: boolean; onFold?: () => void }) {
  return (
    <div data-parts="" className="flex flex-col">
      {partsOf(start, 20).filter((part) => !readOnly || part.on).map((part) => (
        <div key={`${part.id}${part.index ?? ""}`} data-part={part.id} className="flex flex-col">
          {part.id === "tools" && onFold ? (
            /* Opened, the line's own first word is the first row, so nothing is said twice. */
            <button type="button" data-gets="" aria-expanded aria-label={WORDS.agentGets} onClick={onFold} className={`flex items-center gap-2 rounded-control text-left text-ui ${phone ? "min-h-11" : "min-h-8"} ${FOCUS}`}>
              <span className="grid w-5 shrink-0 place-items-center">{part.icon}</span>
              <span className="min-w-0 flex-1 leading-4">{part.label}</span>
              <ChevronDown className="h-3.5 w-3.5 shrink-0 rotate-180 text-muted" aria-hidden />
            </button>
          ) : <div className={`flex items-center gap-2 text-ui ${phone ? "min-h-11" : "min-h-8"}`}>
            <span className="grid w-5 shrink-0 place-items-center">{part.icon}</span>
            <span className="min-w-0 flex-1 leading-4">{part.id === "repo" ? `${repoFile(start)} репозиторію` : part.label}{part.id === "role" ? <span className="text-muted"> · {part.note}</span> : null}</span>
            {readOnly ? null : part.id === "repo" && start.mode === "clean" ? <RepoSwitch start={start} change={change} phone={phone} />
              : part.id === "rule" ? <RemoveRule start={start} change={change} index={part.index!} phone={phone} /> : null}
          </div>}
          {part.rules ? <div className="pl-7"><RuleList rules={part.rules} phone={phone} /></div> : null}
        </div>
      ))}
      {readOnly ? null : <AddRule start={start} change={change} phone={phone} iconWidth="w-5" />}
    </div>
  );
}

/** The third line of the form: what goes in, opened in its own place. */
function Gets({ start, change, phone }: Omit<LookProps, "onClose">) {
  const line = useRef<HTMLDivElement>(null);
  /* Opened, it can be longer than what is left under the figures: the form moves up to show all of it. */
  useEffect(() => { if (start.open) line.current?.scrollIntoView({ block: "end" }); }, [start.open, start.rules.length]);
  return (
    <div ref={line} className="flex scroll-mb-3 items-start gap-2 text-ui">
      <span className={`w-14 shrink-0 text-secondary ${phone ? "pt-3.5" : "pt-2"}`}>{WORDS.gets}</span>
      <div className="flex min-w-0 flex-1 flex-col rounded-control border border-border bg-canvas max-sm:bg-card">
        {start.open ? <div className={`px-2.5 ${phone ? "" : "-mt-px pb-1"}`}><Rows start={start} change={change} phone={phone} onFold={() => change({ open: false })} /></div> : (
          <button type="button" data-gets="" aria-expanded={false} aria-label={WORDS.agentGets} onClick={() => change({ open: true })}
            className={`flex w-full items-center gap-2 rounded-control px-2.5 text-left ${phone ? "min-h-11" : "min-h-[30px]"} ${FOCUS}`}>
            <span className="min-w-0 flex-1 py-1 leading-4">{summary(start)}</span>
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
          </button>
        )}
      </div>
    </div>
  );
}

/** The header of the started window: the list opens inside it, and the conversation moves down. */
function GotHeader({ start, change, onClose }: LookProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <StartedHeader start={start} onClose={onClose}>
        <button type="button" data-got="" aria-expanded={open} aria-label={WORDS.agentGot} onClick={() => setOpen(!open)}
          className={`flex h-7 shrink-0 items-center gap-1 rounded-control px-2 text-ui text-secondary hover:bg-canvas hover:text-primary ${FOCUS}`}>
          {WORDS.got}<ChevronDown className={`h-3.5 w-3.5 text-muted ${open ? "rotate-180" : ""}`} aria-hidden />
        </button>
      </StartedHeader>
      {open ? <div className="pl-2 pt-1.5"><Rows start={start} change={change} phone={false} readOnly /></div> : null}
    </>
  );
}

export function LookFaces(props: LookProps) {
  const { start, change, phone, onClose } = props;
  if (phone) {
    return (
      <PhoneWindow start={start} title={<PhoneTitle start={start} />} action={start.started ? <PhoneGot><Rows start={start} change={change} phone readOnly /></PhoneGot> : undefined}>
        {start.started ? <Conversation start={start} phone /> : (
          <>
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
              <Stage {...props} />
              <div className="flex flex-1 flex-col gap-2 px-4 py-3">
                <Question start={start} change={change} className={`min-h-[120px] flex-1 ${FIELD}`} />
                <Pickers start={start} change={change} phone labelled />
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
          <Stage {...props} />
          <div className="-mx-4 flex min-h-0 flex-col gap-3 overflow-y-auto px-4">
            <Question start={start} change={change} className={`min-h-[104px] shrink-0 ${FIELD}`} />
            <Pickers start={start} change={change} phone={false} labelled />
            <Gets start={start} change={change} phone={false} />
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={onClose} className={`h-8 rounded-control px-3 text-ui text-secondary hover:text-primary ${FOCUS}`}>{t("common.cancel")}</button>
            <StartButton start={start} change={change} />
          </div>
        </>
      )}
    </DesktopWindow>
  );
}
