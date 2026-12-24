"use client";

import { Monitor, Plug, Smartphone, Tablet } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { useLocale, type MessageKey } from "@/lib/i18n";
import type { TeamView } from "@/lib/team/contract";

import { MemberAvatar } from "./MemberAvatar";
import { surfaceName } from "./MembersTab";
import { errorText } from "./SignInCard";
import { BUTTON, relativeTime, teamRequest } from "./ui";

/*
 * Sessions (sign-in-and-team §6.9): a member's own devices, and every
 * member's for the owner, grouped by member. Only this device's row says
 * "Sign out"; every other row says "End session", so ending someone else's
 * browser never reads as signing yourself out. "Sign out everywhere else"
 * ends every other session of the caller.
 */

interface SessionRow {
  id: string;
  memberId: string;
  surface: string;
  browser: string;
  method: string;
  createdAt: string;
  lastSeenAt: string;
  online: boolean;
  current: boolean;
}

/** One connected application (`/api/team/oauth-grants`). */
interface ApplicationRow {
  id: string;
  memberId: string;
  clientName: string;
  clientKind: "dcr" | "cimd";
  clientHost: string | null;
  createdAt: string;
  lastUsedAt: string;
}

function SurfaceIcon({ surface }: { surface: string }) {
  const Icon = surface === "phone" ? Smartphone : surface === "tablet" ? Tablet : Monitor;
  return <Icon className="h-4 w-4 shrink-0 text-muted" aria-hidden />;
}

export function SessionsTab({ view }: { view: TeamView }) {
  const { t, locale } = useLocale();
  const [sessions, setSessions] = useState<SessionRow[] | null>(null);
  /* Connected applications: OAuth clients reading the observer endpoint on a
     member's behalf, loaded with the sessions. Shown only when there is one;
     disconnecting ends the grant and every token it holds. */
  const [applications, setApplications] = useState<ApplicationRow[]>([]);
  const load = useCallback(async () => {
    const [answer, apps] = await Promise.all([
      teamRequest<{ sessions: SessionRow[] }>("/api/team/sessions"),
      teamRequest<{ applications: ApplicationRow[] }>("/api/team/oauth-grants"),
    ]);
    if (answer.ok) setSessions(answer.body.sessions);
    if (apps.ok) setApplications(apps.body.applications);
  }, []);
  useEffect(() => { void load(); }, [load]);

  /* Ending a session cannot be taken back, so it waits: the pressed row (or
     «everywhere else») reads «Ending…» and sends once, a refusal says why,
     and this device leaves for sign-in only once its sign-out held (audit F2). */
  const [ending, setEnding] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const end = async (key: string, run: () => ReturnType<typeof teamRequest>, after: () => void | Promise<void>) => {
    if (ending) return;
    setEnding(key);
    setError(null);
    const answer = await run();
    if (!answer.ok) setError(errorText(t, answer));
    else await after();
    if (!answer.ok || key !== "current") await load();
    setEnding(null);
  };
  const signOut = (session: SessionRow) => session.current
    ? end("current", () => teamRequest("/api/team/session/sign-out", { body: {} }), () => { window.location.replace("/sign-in"); })
    : end(session.id, () => teamRequest("/api/team/sessions", { method: "DELETE", body: { id: session.id } }), () => {});
  const signOutElsewhere = () => end("others", () => teamRequest("/api/team/sessions", { method: "DELETE", body: { all: true } }), () => {});

  const groups = useMemo(() => {
    const byMember = new Map<string, SessionRow[]>();
    for (const session of sessions ?? []) byMember.set(session.memberId, [...(byMember.get(session.memberId) ?? []), session]);
    const order = [view.me?.id, ...view.members.map((member) => member.id)].filter((id): id is string => Boolean(id));
    return [...new Set(order)].flatMap((id) => {
      const rows = byMember.get(id);
      const member = view.members.find((entry) => entry.id === id);
      return rows && member ? [{ member, rows }] : [];
    });
  }, [sessions, view]);

  const disconnect = (application: ApplicationRow) => end(`app:${application.id}`,
    () => teamRequest("/api/team/oauth-grants", { method: "DELETE", body: { id: application.id } }), () => {});
  const memberName = (id: string) => view.members.find((member) => member.id === id)?.name ?? "";

  const others = (sessions ?? []).filter((session) => session.memberId === view.me?.id && !session.current).length;
  return (
    <div className="flex flex-col gap-4" data-team-sessions={sessions ? sessions.length : "loading"}>
      {others ? (
        <div className="flex justify-end">
          <button type="button" disabled={ending !== null} className={BUTTON.small} onClick={() => void signOutElsewhere()} data-team-sign-out-all="">{t(ending === "others" ? "team.sessions.ending" : "team.sessions.signOutAll")}</button>
        </div>
      ) : null}
      {error ? <p role="alert" className="rounded-control bg-danger-soft px-3 py-2 text-ui text-danger" data-team-sessions-error="">{error}</p> : null}
      {!sessions ? <div className="py-10 text-center text-ui text-muted">{t("common.loadingCap")}</div> : null}
      {groups.map(({ member, rows }) => (
        <section key={member.id} aria-label={member.name}>
          <h2 className="mb-1.5 flex items-center gap-2 px-1 text-label font-semibold text-secondary">
            <MemberAvatar name={member.name} initials={member.initials} color={member.color} size={16} />
            {member.name}
          </h2>
          <ul className="overflow-hidden rounded-surface border border-border bg-card">
            {rows.map((session) => (
              <li key={session.id} data-team-session={session.current ? "current" : "other"} className="flex items-center gap-3 border-b border-border px-4 py-2.5 last:border-b-0 max-sm:px-3">
                <SurfaceIcon surface={session.surface} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-ui font-semibold text-primary">
                    {t(`team.browser.${["chrome", "safari", "firefox", "edge"].includes(session.browser) ? session.browser : "other"}` as MessageKey)} · {surfaceName(t, session.surface)}
                    {session.current ? <span className="ml-2 rounded-full bg-accent-soft px-1.5 py-px text-caption font-semibold text-accent">{t("team.sessions.thisDevice")}</span> : null}
                  </p>
                  <p className="text-label text-muted">
                    {session.online ? <span className="text-success">{t("team.sessions.active")}</span> : t("team.sessions.lastSeen", { age: relativeTime(session.lastSeenAt, locale) })}
                    {" · "}
                    {t(`team.via.${session.method}` as MessageKey)}
                  </p>
                </div>
                <button type="button" disabled={ending !== null} className={BUTTON.text} onClick={() => void signOut(session)} data-team-session-end="">
                  {t(ending === (session.current ? "current" : session.id) ? "team.sessions.ending" : session.current ? "team.sessions.signOut" : "team.sessions.end")}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {applications.length ? (
        <section aria-label={t("team.apps.title")} data-team-applications={applications.length}>
          <h2 className="mb-1 px-1 text-label font-semibold text-secondary">{t("team.apps.title")}</h2>
          <p className="mb-1.5 px-1 text-label text-muted">{t("team.apps.hint")}</p>
          <ul className="overflow-hidden rounded-surface border border-border bg-card">
            {applications.map((application) => (
              <li key={application.id} data-team-application="" className="flex items-center gap-3 border-b border-border px-4 py-2.5 last:border-b-0 max-sm:px-3">
                <Plug className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-ui font-semibold text-primary">
                    {application.clientName}
                    {application.memberId !== view.me?.id && memberName(application.memberId) ? <span className="font-normal text-muted"> · {memberName(application.memberId)}</span> : null}
                  </p>
                  <p className="truncate text-label text-muted">
                    {application.clientHost ? t("team.apps.published", { host: application.clientHost }) : t("team.apps.registered")}
                    {" · "}
                    {t("team.apps.lastUsed", { age: relativeTime(application.lastUsedAt, locale) })}
                  </p>
                </div>
                <button type="button" disabled={ending !== null} className={BUTTON.text} onClick={() => void disconnect(application)} data-team-application-revoke="">
                  {t(ending === `app:${application.id}` ? "team.apps.revoking" : "team.apps.revoke")}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
