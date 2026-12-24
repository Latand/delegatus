"use client";

import { useState, type ReactNode } from "react";

import { useLocale } from "@/lib/i18n";
import { seatRole } from "@/lib/roleFrames";
import { seatKey } from "@/lib/seatWords";
import type { FileEntry } from "@/lib/types";

import { ConversationRoleScope } from "../brand/RoleAvatar";
import { HintScope } from "../Hint";
import { ProcessStatusControls } from "../TaskHeader";
import { AgentControlStrip } from "../AgentControlStrip";
import { LogFeed } from "../LogFeed";
import { ToolDisclosurePolicy } from "../feed/toolDisclosure";
import { ConversationComposer } from "../ConversationComposer";
import { useAgentCapabilities } from "../useAgentCapabilities";

const noop = () => undefined;

/**
 * The orchestrator's REAL conversation, in the dock column (PRD #976 decision 2:
 * `LogFeed` + `ConversationComposer`, never a bespoke chat renderer). Composed exactly
 * as `BranchPane` composes them — the same feed, the same agent controls, the
 * same dead-host recovery, the same composer — so a message typed here takes
 * the composer's ordinary delivery path and a dead conversation is RESUMED by
 * that machinery rather than replaced by a second spawn.
 *
 * `primaryPlace` is what makes the dock the composer's home: the same
 * conversation also has a card on the board behind the panel, and the one
 * hoisted composer must render HERE while both are on screen.
 */
export function OrchestratorConversation({ file, projectName, hostControls = true, transcriptSlot }: {
  file: FileEntry;
  projectName: string;
  /** Drawn in the transcript's place with the composer kept under it: the
      report log, where the panel is too narrow to hold it beside (#2146). */
  transcriptSlot?: ReactNode;
  /** False where the surface's own header carries the host control (the
      kanban seat, #1695), so it is not a second row here. */
  hostControls?: boolean;
}) {
  const { t } = useLocale();
  const { caps } = useAgentCapabilities(file);
  const deadHost = caps.surface === "dead";
  const sendCap = caps.controls.send;
  const sendBlockedReason = !deadHost && sendCap.state === "disabled" ? t(sendCap.reason) : null;
  /* The own-message step row, straight above the composer as in `BranchPane`. */
  const [stepsMount, setStepsMount] = useState<HTMLDivElement | null>(null);
  /* The dock keeps these components mounted while its seat is handed another
     conversation, so a hint open on them closes with the hand-over. */
  return (
    <HintScope id={file.conversationId ?? file.path}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-orchestrator-conversation={file.conversationId ?? file.path}>
        {/* The one row here that gives room up to a growing draft, named so the
            kanban seat can hold it at its minimum and grow past it (#1734). */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-composer-yields="">
          {transcriptSlot ?? (
            <ToolDisclosurePolicy value="collapsed">
              {/* The seat's answers wear its holder's costume: the orchestrator's
                  headset, Legatus's helmet on Legatus's seat (docs/design/role-avatars.md). */}
              <ConversationRoleScope value={seatRole(file.project)}>
              <LogFeed
                file={file}
                showSvc={false}
                lineFilter=""
                onStatus={noop}
                paused={false}
                follow
                setFollow={noop}
                compact
                stepsMount={stepsMount}
              />
              </ConversationRoleScope>
            </ToolDisclosurePolicy>
          )}
        </div>
        {hostControls ? <ProcessStatusControls file={file} hideChip /> : null}
        {/* The agent's controls sit in the composer's bottom row (2026-10-11);
            the strip is left for a seat whose composer stands down. */}
        {sendCap.state === "hidden" ? <AgentControlStrip file={file} /> : null}
        <div ref={setStepsMount} className="contents" />
        <ConversationComposer
          file={file}
          deadHost={deadHost}
          sendBlockedReason={sendBlockedReason}
          placeholder={t(seatKey(file.project, "composer.placeholderOrchestrator"), { project: projectName })}
          primaryPlace
          taskChipsFor={file.project}
        />
      </div>
    </HintScope>
  );
}
