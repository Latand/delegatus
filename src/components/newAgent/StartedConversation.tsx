"use client";

import { ChevronDown, X } from "lucide-react";
import { useMemo, useState } from "react";

import { BranchPane } from "@/components/BranchPane";
import { ConversationRoleScope } from "@/components/brand/RoleAvatar";
import { MobileConversationMenu } from "@/components/mobile/MobileConversationMenu";
import { MobileSheet } from "@/components/mobile/MobileSheet";
import { useMobileNavStore, type MobileSheetName } from "@/components/mobile/mobileNav";
import type { StartContext } from "@/lib/agent/startContext";
import { useLocale } from "@/lib/i18n";
import { cleanTitle } from "@/lib/title";
import type { FileEntry } from "@/lib/types";

import { AgentFace } from "./AgentFace";
import type { NewAgentDraft } from "./newAgentDrafts";
import { ReadingList } from "./ReadingList";
import { FOCUS, PartRows, type StartContents } from "./startParts";
import { useStartRules } from "./useStartRules";

/** A question whose agent exists: the conversation the window goes on with. */
export interface Started {
  /** The conversation's identity, kept across its transcripts and accounts. */
  key: string;
  file: FileEntry;
  launchId: string | null;
  /** The draft it was asked in, for a launch that fails after its receipt. */
  draft: NewAgentDraft;
  question: string;
  /** What the launch carried. */
  context: StartContext;
  engine: string;
  /** The project's name, "" for the home folder. */
  projectName: string;
  /** This person may read what the launch sent. */
  owner: boolean;
}

const firstLine = (text: string) => cleanTitle(text.split("\n").find((line) => line.trim()) ?? "", 90);
/** Until the transcript names itself the conversation carries the question's words. */
export const startedTitle = ({ file, question }: Pick<Started, "file" | "question">) =>
  (file.path.startsWith("spawn:") ? firstLine(question) : cleanTitle(file.title, 90)) || firstLine(question) || cleanTitle(file.title, 90);

/** The mode and the project; the composer names the model. */
export function StartedFacts({ started: { context, projectName } }: { started: Started }) {
  const { t } = useLocale();
  return <>{[t(context.clean ? "nav.start.clean" : "nav.start.usual"), projectName || t("nav.start.home")].join(" · ")}</>;
}

function useReceived(started: Started) {
  const { context, engine, projectName, launchId, owner } = started;
  const contents = useMemo<StartContents>(() => ({ context, engine, inRepository: Boolean(projectName), started: true }), [context, engine, projectName]);
  /* A costume and the usual memory carry learned rules; a bare clean start has none to read. */
  const reading = useStartRules(owner && launchId && (!context.clean || context.role) ? { launchId } : null);
  return { contents, reading };
}

/** «Received», in the window's header and in the phone's bar. */
function ReceivedButton({ open, phone, onClick }: { open: boolean; phone: boolean; onClick: () => void }) {
  const { t } = useLocale();
  return (
    <button type="button" data-start-received="" aria-expanded={open} aria-haspopup={phone ? "dialog" : undefined} aria-label={t("nav.start.agentGot")} onClick={onClick}
      className={`flex shrink-0 items-center gap-1 rounded-control text-ui text-secondary hover:bg-canvas hover:text-primary ${phone ? "h-11 px-1.5" : "h-7 px-2"} ${FOCUS}`}>
      {t("nav.start.got")}<ChevronDown className={`h-3.5 w-3.5 text-muted ${open ? "rotate-180" : ""}`} aria-hidden />
    </button>
  );
}

/** The desktop's window once the agent runs: who answers, the question, the
    mode, then the product's own conversation. What the agent received opens
    inside the header, and the conversation moves down. */
export function StartedConversation({ started, onClose }: { started: Started; onClose: () => void }) {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  const { contents, reading } = useReceived(started);
  const title = startedTitle(started);
  const header = (
    <div className="-mx-3 -mt-2 flex max-h-[50%] shrink-0 flex-col border-b border-border bg-raised px-3 py-2">
      <div className="flex shrink-0 items-center gap-2.5">
        <AgentFace context={started.context} engine={started.engine} size={36} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-body font-semibold" title={title}>{title}</span>
          <span data-start-facts="" className="min-w-0 truncate text-label text-muted"><StartedFacts started={started} /></span>
        </span>
        <ReceivedButton open={open} phone={false} onClick={() => setOpen(!open)} />
        <button type="button" data-start-close="" aria-label={t("common.close")} title={t("common.close")} onClick={onClose} className={`grid h-7 w-7 shrink-0 place-items-center rounded-control text-muted hover:bg-canvas hover:text-primary ${FOCUS}`}>
          <X className="h-4 w-4" aria-hidden />
        </button>
      </div>
      {open ? <div data-start-received-list="" role="region" aria-label={t("nav.start.agentGot")} tabIndex={-1} className="flex min-h-0 flex-col pl-[46px] pr-2 pt-1.5 outline-none"><ReadingList><PartRows contents={contents} reading={reading} phone={false} /></ReadingList></div> : null}
    </div>
  );
  return (
    <div className="kb start-conversation">
      <div className="reader-host">
        <ConversationRoleScope value={started.context.clean ? started.context.role : "neutral"}>
          <BranchPane
            file={started.file}
            tasks={[]}
            isRoot={false}
            composerPrimary
            chrome={{ header, className: "reader conv", attributes: { tabIndex: "-1", role: "region", "aria-label": title, "data-reader-path": started.file.path } }}
          />
        </ConversationRoleScope>
      </div>
    </div>
  );
}

/** «Received» in the phone's bar; its list is a sheet. */
export function PhoneReceived() {
  const nav = useMobileNavStore();
  return <ReceivedButton open={false} phone onClick={() => nav.openSheet("card")} />;
}

/** The conversation on the phone's screen, under the bar that names it. */
export function PhoneStartedConversation({ started }: { started: Started }) {
  return (
    <ConversationRoleScope value={started.context.clean ? started.context.role : "neutral"}>
      <BranchPane file={started.file} tasks={[]} isRoot chromeInMenu composerPrimary />
    </ConversationRoleScope>
  );
}

/** The sheets of that screen: what the agent received, and the conversation's own ⋯. */
export function PhoneStartedSheet({ started, name, attentionCount, onClose }: { started: Started; name: MobileSheetName; attentionCount: number; onClose: () => void }) {
  const { t } = useLocale();
  const nav = useMobileNavStore();
  const { contents, reading } = useReceived(started);
  if (name === "card") {
    return (
      <MobileSheet name={name} title={t("nav.start.agentGot")} onClose={onClose}>
        <div data-start-received-list="" className="px-4 pb-4"><PartRows contents={contents} reading={reading} phone /></div>
      </MobileSheet>
    );
  }
  if (name !== "menu") return null;
  return (
    <MobileConversationMenu
      file={started.file}
      stage={null}
      crowned={false}
      hostTaskCount={0}
      projectName={started.projectName}
      attentionCount={attentionCount}
      onAttention={attentionCount > 0 ? () => nav.openSheet("attention") : undefined}
      onClose={onClose}
    />
  );
}
