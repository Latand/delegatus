"use client";

import { useEffect, useState } from "react";

import { useAccountName } from "@/hooks/useEngineAccounts";
import { BOARD_CLOCK_MS, useNowSeconds } from "@/hooks/useNowSeconds";
import { accountIdFromPath } from "@/lib/accounts/badge";
import { fileAgentActivity } from "@/lib/lifecycle/agentActivity";
import { useLocale, type MessageKey } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";

import { clockDuration, turnIsRunning } from "../../turnDuration";
import { workingSince } from "../../workingSince";
import type { CallItem } from "../items";
import { Point, spellDuration } from "./parts";

/* The end of the line: what the agent does now, in a few words, and for how
   long. A press says how long it is at this message, and on which account. */

export type LiveState = "running" | "checking" | "silent" | "waiting" | "limit" | "done" | "returned";
/** What the agent is at: a call, or what it writes. */
export type LiveStep = { call: CallItem | null; doing: "working" | "thinking" | "writing"; since: number | null };

const KINDS: Record<CallItem["facts"]["kind"], MessageKey> = {
  read: "conversation.live.read", list: "conversation.live.list", search: "conversation.live.search", edit: "conversation.live.edit",
  command: "conversation.live.command", script: "conversation.live.command", web: "conversation.live.web", mcp: "conversation.live.tool",
  agent: "conversation.live.agent", plan: "conversation.live.plan", picture: "conversation.live.picture",
  background: "conversation.live.background", question: "conversation.live.waiting", skill: "conversation.live.tool", other: "conversation.live.tool",
};

function phraseOf(step: LiveStep): MessageKey {
  const facts = step.call?.facts;
  if (!facts) return `conversation.live.${step.doing}`;
  return facts.kind === "agent" && facts.act === "wait" ? "conversation.live.agentWait" : KINDS[facts.kind];
}

/** Counts from `since` against the wall clock once a second. */
function Elapsed({ since, label }: { since: number; label: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return <span role="timer" aria-label={label} className="tl-elapsed" data-live-elapsed="">{clockDuration(Math.max(0, (now - since) / 1000))}</span>;
}

export type LiveFile = Parameters<typeof turnIsRunning>[0] & Parameters<typeof workingSince>[0]
  & Partial<Pick<FileEntry, "mtime" | "pendingQuestion" | "waitingInput" | "rateLimit" | "proc" | "agentActivity" | "lastTurn" | "engine" | "path" | "spawn" | "cloudAttempt">>;

function waitingSince(file: LiveFile): number | null {
  if (file.pendingQuestion) {
    const asked = Date.parse(file.pendingQuestion.askedAt);
    return Number.isFinite(asked) ? asked : null;
  }
  if (file.rateLimit) return file.lastTurn?.startedAt ?? (file.mtime === undefined ? null : file.mtime * 1000);
  return file.waitingInput ? file.waitingInput.since * 1000 : null;
}

/** `running` is the turn as the feed draws it; `ended` how a finished turn
    reads, when it says anything. */
export function LivePoint({ file, running, step, ended }: { file: LiveFile; running: boolean; step: LiveStep; ended: "done" | "returned" | null }) {
  const { t, locale } = useLocale();
  const [open, setOpen] = useState(false);
  /* The transcript's own reading of a running agent, so this point agrees with
     the board's dot. */
  const clock = useNowSeconds(BOARD_CLOCK_MS);
  const activity = running && file.agentActivity && file.proc === "running"
    ? fileAgentActivity({ agentActivity: file.agentActivity, mtime: file.mtime ?? 0 }, clock * 1000) : null;
  const waiting = Boolean(file.pendingQuestion || file.waitingInput);
  const state: LiveState | null = waiting ? "waiting" : file.rateLimit ? "limit"
    : activity?.state === "idle" ? "silent" : running ? (activity?.state === "checking" ? "checking" : "running") : ended;
  if (!state) return null;
  const turnSince = workingSince(file);
  const since = state === "waiting" || state === "limit" ? waitingSince(file) : state === "running" ? step.since ?? turnSince : null;
  const phrase = state === "running" ? t(phraseOf(step))
    : state === "silent" ? t("conversation.live.silent", { n: Math.floor((activity?.idleForMs ?? 0) / 60_000) })
    : t(`conversation.live.${state}`);
  const took = file.lastTurn?.endedAt ? file.lastTurn.endedAt - file.lastTurn.startedAt : null;
  /* A cloud attempt's path names no account and it runs on no computer of
     ours: its record says which account it was sent from, or nothing does. */
  const cloud = file.cloudAttempt;
  const account = cloud ? cloud.accountId : file.path ? file.spawn?.accountId ?? accountIdFromPath(file.path) : null;
  const pressable = running ? turnSince !== null : took !== null && took >= 1000;
  const words = (
    <>
      <span className="tl-cut" data-status-words="">{phrase}</span>
      {since !== null ? <Elapsed since={since} label={t("turn.timer")} /> : null}
    </>
  );
  return (
    <Point tone={state === "running" || state === "checking" ? "live" : state === "waiting" || state === "limit" ? "warning" : state === "silent" ? "danger" : "done"}
      data-end="" data-live-point="" data-turn-status={state}>
      {pressable
        ? <button type="button" className="tl-status" aria-expanded={open} onClick={() => setOpen(!open)}>{words}</button>
        : <span className="tl-status">{words}</span>}
      {open && pressable ? (
        <div className="tl-status-more" data-status-more="">
          {running ? <span><TurnLength since={turnSince!} /></span>
            : <span>{t("conversation.live.tookTurn", { d: spellDuration(took!, locale, t) })}</span>}
          {account ? <Where engine={file.engine === "codex" ? "codex" : "claude"} account={account} cloud={Boolean(cloud)} /> : null}
        </div>
      ) : null}
    </Point>
  );
}

function TurnLength({ since }: { since: number }) {
  const { t, locale } = useLocale();
  const now = useNowSeconds(1000);
  return <>{t("conversation.live.thisTurn", { d: spellDuration(Math.max(1000, now * 1000 - since), locale, t) })}</>;
}

/** The account the agent works on, by the name every other surface gives it. */
function Where({ engine, account, cloud }: { engine: "claude" | "codex"; account: string; cloud: boolean }) {
  const { t } = useLocale();
  return <span data-status-where="">{t(cloud ? "conversation.live.whereCloud" : "conversation.live.where", { account: useAccountName(engine)(account) })}</span>;
}
