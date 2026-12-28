"use client";

import { useMemo } from "react";
import { EngineMark } from "@/components/EngineMark";
import { ConversationRoleScope } from "@/components/brand/RoleAvatar";
import { createFeedSession } from "@/components/feed/parse";
import { TimelineItem } from "@/components/feed/timeline/Timeline";
import { ConversationComposer } from "@/components/onDemand/conversation";
import { useLogTail } from "@/hooks/useLogTail";
import { useLocale } from "@/lib/i18n";
import type { FrameRole } from "@/lib/roleFrames";
import type { FileEntry } from "@/lib/types";

/** Parse just the tail, using the same redaction and message rows as the conversation window. */
export default function TrackTalk({ file, role, open, phone, silent }: {
  file: FileEntry; role: FrameRole; open: () => void; phone: boolean; silent: boolean;
}) {
  const { t } = useLocale();
  const { lines, linesStart } = useLogTail(file, false, 120);
  const { engine, fmt } = file;
  const entries = useMemo(() => createFeedSession({ engine, fmt, showSvc: false, lineFilter: "" })
    .feed(lines, linesStart).items.filter(entry => entry.item.kind === "prose").slice(-3), [engine, fmt, lines, linesStart]);
  return <section className="op-talk">
    <h3><button type="button" onClick={open}>{t("tracks.talk")}</button></h3>
    <ConversationRoleScope value={role}>
      {entries.map(({ key, item }) => item.kind === "prose" && <TimelineItem key={key} item={item} engine={item.engine} />)}
    </ConversationRoleScope>
    {(!phone || !silent) && <div className="track-compose">
      <span className="track-engine"><EngineMark engine={engine} size={18} /></span>
      <ConversationComposer file={file} placeholder={t("tracks.write")} />
    </div>}
  </section>;
}
