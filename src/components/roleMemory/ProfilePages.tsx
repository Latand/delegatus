"use client";

import { ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { formatArchiveBytes } from "@/components/AccountRemovalSummary";
import { roleNameById } from "@/components/builderCopy";
import { Z } from "@/components/layers";
import { useModalLayer } from "@/components/modalLayer";
import { openSettings } from "@/components/settings/openSettings";
import { BUTTON, DetailsRow, FIELD, FOCUS, LinkRow, Literal, PRIMARY, SectionHead, SettingsDensity, TEXT_ACTION, TextRow } from "@/components/settings/settingsRows";
import { StatusDot, type DotTone } from "@/components/settings/StatusDot";
import { readableProjectName } from "@/lib/displayNames";
import { useLocale, type MessageKey, type TFunction } from "@/lib/i18n";
import type { CommitCounts, LocalProfile } from "@/lib/memory/localProfile/contract";
import { isCrossProjectRoleScope, scopeProject } from "@/lib/memory/roleScopes";
import descriptor from "../../../bin/memory-profile-format.json";
import { SCROLL_FADE } from "@/components/scrollFade";
import { stamp } from "./MemoryProfile";
import { PROFILE_FILE, saveProfileFile, useProfileList, type LocalProfileState } from "./useLocalProfile";

/*
 * The memory profile's pages (docs/design/memory-profiles.md §10.1-§10.2, slice
 * S1), drawn as docs/design/prototypes/memory-profiles/VISUAL.md: each page
 * takes the window's whole body and holds one title, one short explanation,
 * rows, and one primary action pinned at its foot. Everything kept on this
 * machine works. What needs a repository, an import or the cleaner is a quiet
 * row or button that says it comes later.
 */

export type ProfilePage = "panel" | "create" | "storage" | "history" | `commit:${string}` | "excluded" | "held" | "public" | "transfer" | "save" | `saved:${number}`;

/* The rules window stands above the menus, so its popovers take the hints' layer. */
const DOT_LAYER = "tooltip" as const;
const NAME_MAX = 160;

type Kind = "reading" | "failed" | "owner" | "none" | "creating" | "retryable" | "unrecorded" | "memorySource" | "killSwitch" | "local";

/** The one thing to say about the profile, worst first. */
export function profileKind({ reading, sending }: Pick<LocalProfileState, "reading" | "sending">): Kind {
  if (reading.state !== "ready") return reading.state;
  const { panel } = reading;
  if (sending === "create" || panel.state === "creating") return "creating";
  if (panel.state === "none" || panel.state === "retryable") return panel.state;
  if (panel.profile.lastSync?.outcome === "failed") return "unrecorded";
  return panel.pausedBy ?? "local";
}

const TONE: Record<Kind, DotTone> = { reading: "off", failed: "warn", owner: "off", none: "off", creating: "off", retryable: "warn", unrecorded: "warn", memorySource: "warn", killSwitch: "warn", local: "off" };

const errorWords = (t: TFunction, code: string | undefined) => t(code === undefined ? "profilePage.error.interrupted" : code === "git_deadline" ? "profilePage.error.deadline"
  : code.startsWith("git_") ? "profilePage.error.git" : code === "memory_changed" ? "profilePage.error.rulesChanged" : "profilePage.error.store");

/** The way in: the profile's name and state, borderless in the window's header, a row of its own under it on a phone. */
export function ProfileEntry({ profile, mobile, onOpen }: { profile: LocalProfileState; mobile: boolean; onOpen: () => void }) {
  const { t } = useLocale();
  const row = useRef<HTMLDivElement>(null);
  const kind = profileKind(profile);
  const held = profile.reading.panel?.profile ?? null;
  const words: MessageKey | null = { reading: null, failed: "profilePage.entry.failed", owner: "profilePage.entry.owner", none: "profilePage.entry.none", creating: "profilePage.entry.creating",
    /* A pause is the window's own banner, right under this row. */
    retryable: "profilePage.entry.retryable", unrecorded: "profilePage.entry.unrecorded", memorySource: "profilePage.entry.private", killSwitch: "profilePage.entry.private", local: "profilePage.entry.private" }[kind] as MessageKey | null;
  const tone = kind === "memorySource" || kind === "killSwitch" ? "off" : TONE[kind];
  const note: MessageKey = kind === "local" || kind === "memorySource" || kind === "killSwitch" ? held?.dirty ? "profilePage.pop.dirty" : "profilePage.pop.local"
    : ({ reading: "memoryProfile.reading", failed: "profilePage.failed.title", owner: "profilePage.owner", none: "profilePage.pop.none", creating: "profilePage.creating.title", retryable: "profilePage.retryable", unrecorded: "profilePage.unrecorded" } as const)[kind];
  const label = t("memoryProfile.profile");
  return <div ref={row} data-profile-entry={kind} className={`relative flex shrink-0 ${mobile ? "border-b border-border" : "max-w-[52%]"}`}>
    <button type="button" data-profile-go="panel" onClick={onOpen} title={held?.name}
      className={`flex min-w-0 flex-1 items-center gap-2 text-left text-ui font-semibold text-secondary hover:bg-sunken active:bg-sunken ${FOCUS} ${mobile ? "min-h-11 px-4" : "min-h-8 rounded-control px-2"}`}>
      {/* The label starts after the dot's whole target (44 px on a phone), so the two never share a tap. */}
      <span aria-hidden className={`block h-[7px] shrink-0 ${mobile ? "w-5" : "w-2"}`} />
      <span data-settings-row-label="" className={`flex min-w-0 ${mobile ? "flex-1" : ""}`}>
        <span className="min-w-0 truncate">{words ? `${label}: ${held ? held.name : t(words)}` : label}</span>
        {words && held ? <span className="shrink-0 whitespace-pre">{` · ${t(words)}`}</span> : null}
      </span>
      <ChevronRight data-settings-chevron="" className="h-4 w-4 shrink-0 text-muted" aria-hidden />
    </button>
    <StatusDot tone={tone} note={t(note)} label={label} layer={DOT_LAYER} anchor={() => row.current} hit={`absolute left-0 justify-start ${mobile ? "top-0 h-11 w-11 pl-4" : "top-1 h-6 w-6 pl-2"}`} />
  </div>;
}

interface FootAction { label: string; onPress: () => void; disabled?: boolean; id: string }
interface PageFoot { note?: ReactNode; refusal?: ReactNode; primary?: FootAction; secondary?: FootAction }

/** One page: the back row, one title, one explanation, the content in one column, and the pinned foot. */
function Page({ id, back, onBack, title, explain, children, foot, mobile }: {
  id: string; back: string; onBack: () => void; title: ReactNode; explain?: ReactNode; children?: ReactNode; foot?: PageFoot; mobile: boolean;
}) {
  const pad = mobile ? "px-4" : "px-5";
  const backRow = <button type="button" data-profile-back="" onClick={onBack} className={`inline-flex min-w-0 max-w-full items-center gap-0.5 rounded-control pr-1.5 text-ui font-semibold text-secondary hover:bg-sunken hover:text-primary ${FOCUS} ${mobile ? "ml-2.5 min-h-11 min-w-11" : "ml-3.5 min-h-8"}`}>
    <ChevronLeft className="h-4 w-4 shrink-0" aria-hidden /><span className="min-w-0 truncate">{back}</span>
  </button>;
  const lines = foot?.refusal ?? foot?.note;
  /* Two buttons leave a note too little room beside them, so it takes the line above. */
  const beside = !mobile && !foot?.secondary;
  return <div data-profile-page={id} className="flex min-h-0 min-w-0 flex-1 flex-col break-words">
    {mobile ? <div className="flex shrink-0">{backRow}</div> : null}
    <div data-profile-scroller="" className={`min-h-0 flex-1 overflow-y-auto ${mobile ? "pt-1" : "px-6 pt-4"} ${SCROLL_FADE}`}>
      <div data-profile-column="" className="mx-auto w-full max-w-[640px]">
        {mobile ? null : <div className="mb-2 flex">{backRow}</div>}
        <h3 className={`m-0 text-title font-semibold leading-5 text-primary ${pad}`}>{title}</h3>
        {explain ? <div data-profile-explain="" className="mt-1 text-pretty text-body leading-[19px] text-secondary">{typeof explain === "string" ? <p className={`m-0 ${pad}`}>{explain}</p> : explain}</div> : null}
        {children ? <div className="mt-6 flex flex-col">{children}</div> : null}
      </div>
    </div>
    {foot ? <footer data-profile-foot="" className={`shrink-0 border-t border-border bg-canvas ${mobile ? "pb-3 pt-2" : "px-6 py-3"}`}>
      <div className={`mx-auto flex w-full max-w-[640px] gap-2 ${pad} ${beside ? "items-center gap-4" : "flex-col"}`}>
        {lines ? <p role={foot.refusal ? "alert" : undefined} className={`m-0 min-w-0 text-pretty text-ui leading-4 ${beside ? "flex-1" : ""} ${foot.refusal ? "text-danger" : "text-muted"}`}>{lines}</p> : beside ? <span className="flex-1" /> : null}
        {foot.primary || foot.secondary ? <div className={`flex shrink-0 gap-2 ${mobile ? "flex-col-reverse" : "justify-end"}`}>
          {foot.secondary ? <button type="button" data-profile-secondary={foot.secondary.id} disabled={foot.secondary.disabled} onClick={foot.secondary.onPress} className={BUTTON}>{foot.secondary.label}</button> : null}
          {foot.primary ? <button type="button" data-profile-primary={foot.primary.id} disabled={foot.primary.disabled} onClick={foot.primary.onPress} className={`${PRIMARY} ${mobile ? "" : "min-w-32 !px-4"}`}>{foot.primary.label}</button> : null}
        </div> : null}
      </div>
    </footer> : null}
  </div>;
}

/** The state as the explanation's first words, behind its dot. */
function StatusLine({ tone, words, more, note, mobile }: { tone: DotTone; words: string; more?: string; note: string; mobile: boolean }) {
  const line = useRef<HTMLDivElement>(null);
  return <div ref={line} className={`relative ${mobile ? "px-4" : "px-5"}`}>
    <p role="status" className="m-0 pl-[15px]"><span data-settings-row-label=""><span data-profile-state="">{words}</span>{more}</span></p>
    <StatusDot tone={tone} note={note} label={words} layer={DOT_LAYER} anchor={() => line.current} hit={`absolute left-0 justify-start ${mobile ? "-top-[12.5px] h-11 w-11 pl-4" : "-top-[2.5px] h-6 w-8 pl-5"}`} />
  </div>;
}

/** Work with no known length: a solid bar that travels along a visible track, and stands on it under reduced motion. */
function Progress({ label, mobile }: { label: string; mobile: boolean }) {
  return <div className={mobile ? "px-4" : "px-5"}><div role="progressbar" aria-label={label} data-profile-progress="" className="h-1 overflow-hidden rounded-full bg-border"><span className="profile-progress block h-full w-2/5 rounded-full bg-secondary" /></div></div>;
}

const MARK = "m-0 mt-px h-4 w-4 shrink-0 appearance-none border-[1.5px] border-muted bg-well focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";

function StorageChoice({ name, label, hint, checked, disabled = false, mobile }: { name: string; label: string; hint: string; checked: boolean; disabled?: boolean; mobile: boolean }) {
  const hintId = useId();
  return <label data-profile-storage={disabled ? "later" : "local"} className={`flex items-start gap-2 ${disabled ? "!cursor-default" : "hover:bg-sunken"} ${mobile ? "min-h-11 px-4 py-[13px]" : "min-h-10 px-5 py-[11px]"}`}>
    <input type="radio" name={name} defaultChecked={checked} disabled={disabled} aria-describedby={hintId} className={`${MARK} rounded-full checked:border-accent checked:bg-accent checked:shadow-[inset_0_0_0_3px_var(--color-well)]`} />
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className={`text-body font-semibold leading-[18px] ${disabled ? "text-muted" : "text-primary"}`}>{label}</span>
      <span id={hintId} className={`text-pretty text-body leading-[19px] ${disabled ? "text-muted" : "text-secondary"}`}>{hint}</span>
    </span>
  </label>;
}

/** A question over the window: what it does in one sentence, a button that names what stays, and the confirm. */
export function ProfileQuestion({ title, text, keep, confirm, busy, refusal, onKeep, onConfirm, mobile }: {
  title: string; text: string; keep: string; confirm: string; busy: boolean; refusal: string | null; onKeep: () => void; onConfirm: () => void; mobile: boolean;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const titleId = useId(), textId = useId();
  useModalLayer({ containerRef: dialog, onClose: onKeep });
  return createPortal(
    <div data-profile-question="" data-settings-density={mobile ? "sheet" : "dialog"} onClick={onKeep} className={`fixed inset-0 ${Z.overlay} flex justify-center bg-black/40 ${mobile ? "items-end" : "items-center p-6"}`}>
      <div ref={dialog} tabIndex={-1} role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={textId} onClick={(event) => event.stopPropagation()}
        className={`w-full border-border bg-raised text-primary shadow-2 outline-none ${mobile ? "rounded-t-surface border-t px-4 pb-4 pt-5" : "max-w-[440px] rounded-surface border p-5"}`}>
        <h3 id={titleId} className="m-0 text-title font-semibold leading-5">{title}</h3>
        <p id={textId} className="m-0 mt-1 text-pretty text-body leading-[19px] text-secondary">{text}</p>
        {refusal ? <p role="alert" className="m-0 mt-2 text-ui leading-4 text-danger">{refusal}</p> : null}
        <div className={`mt-5 flex gap-2 ${mobile ? "flex-col-reverse" : "justify-end"}`}>
          <button type="button" data-profile-keep="" onClick={onKeep} className={BUTTON}>{keep}</button>
          <button type="button" data-profile-confirm="" disabled={busy} onClick={onConfirm} className={`${PRIMARY} ${mobile ? "" : "min-w-32 !px-4"}`}>{confirm}</button>
        </div>
      </div>
    </div>, document.body);
}

/** «Stop syncing this rule?» over the rules view. */
export function StopSyncingQuestion({ id, profile, mobile, onClose }: { id: string; profile: LocalProfileState; mobile: boolean; onClose: () => void }) {
  const { t } = useLocale();
  const { send, forget, sending, refusal } = profile;
  const close = () => { forget(); onClose(); };
  return <ProfileQuestion mobile={mobile} title={t("profilePage.stop.title")} text={t("profilePage.stop.text")} keep={t("profilePage.stop.keep")} confirm={t("profilePage.stop.confirm")}
    busy={sending !== null} refusal={refusal?.action === "exclude" ? t("profilePage.refused") : null}
    onKeep={close} onConfirm={() => void send({ action: "exclude", id, excluded: true }).then((done) => { if (done) onClose(); })} />;
}

/** The level a rule of the profile belongs to, its project by the name the sidebar gives it. */
function scopeWords(t: TFunction, scope: string, project: string, names: Readonly<Record<string, string>>): string {
  if (scope === "machine") return t("roleMemory.machineSection");
  const owner = scopeProject(scope);
  const where = isCrossProjectRoleScope(scope) ? t("memoryProfile.everyProject") : !owner || owner === project ? t("memoryProfile.thisProject") : readableProjectName(names[owner]) ?? t("profilePage.otherProject");
  return scope.startsWith("role:") ? `${roleNameById(t, scope.slice(scope.lastIndexOf(":") + 1))} · ${where}` : `${t("roleMemory.projectSection")} · ${where}`;
}

/** A commit's moment and machine, as a title. */
const commitTitle = (entry: { at: string; machine: string }, locale: string, today: string) => { const at = stamp(entry.at, locale, today); return `${at.charAt(0).toLocaleUpperCase(locale)}${at.slice(1)} · ${entry.machine}`; };

/* Every no-break space joins a word to its number, so a count never wraps away alone. */
const countWords = (t: TFunction, { added, changed, removed }: CommitCounts) => [added && t("profilePage.added", { n: added }), changed && t("profilePage.changed", { n: changed }), removed && t("profilePage.removed", { n: removed })].filter(Boolean).join(" · ");

interface PageProps {
  profile: LocalProfileState;
  project: string;
  projectNames: Readonly<Record<string, string>>;
  trail: readonly ProfilePage[];
  /** Opens a page over the last one; the window keeps the trail. */
  go: (page: ProfilePage) => void;
  back: () => void;
  /** Returns to the panel, whatever is open over it. */
  home: () => void;
  closeWindow: () => void;
  mobile: boolean;
}

export function ProfilePages(props: PageProps) {
  const { profile, trail, mobile, back } = props;
  const { t } = useLocale();
  const root = useRef<HTMLDivElement>(null);
  const panel = profile.reading.panel;
  const ready = panel?.state === "local" ? panel.profile : null;
  const asked = trail.at(-1) ?? "panel";
  /* A page about a recorded profile has nothing to show once there is none; the panel says what happened. */
  const page: ProfilePage = asked === "create" ? panel?.state === "none" && profile.sending !== "create" ? asked : "panel" : ready ? asked : "panel";
  const history = useProfileList("history", !!ready && (page === "history" || page.startsWith("commit:")), ready?.base ?? "");
  /* A page that opens takes the keyboard on its back row; a page left gives it back to the row that opened it. */
  const depth = useRef<{ page: ProfilePage; trail: readonly ProfilePage[] } | null>(null);
  useLayoutEffect(() => {
    const before = depth.current;
    depth.current = { page, trail };
    if (before?.page === page) return;
    const opener = before && trail.length < before.trail.length ? [...root.current?.querySelectorAll<HTMLElement>("[data-profile-go]") ?? []].find((row) => row.dataset.profileGo === before.trail[trail.length]) : null;
    (opener ?? root.current?.querySelector<HTMLElement>("[data-profile-back]"))?.focus();
  }, [page, trail]);
  const name = ready?.name ?? t("memoryProfile.profile");
  const shared = { ...props, name };
  const body = (() => {
    if (page === "create") return <CreatePage {...shared} />;
    if (!ready || page === "panel") return <PanelPage {...shared} />;
    if (page === "storage") return <StoragePage {...shared} />;
    if (page === "history") return <HistoryList {...shared} history={history} />;
    if (page.startsWith("commit:")) return <CommitPage {...shared} history={history} commit={page.slice(7)} head={ready.base} />;
    if (page === "excluded") return <ExcludedPage {...shared} held={ready} />;
    if (page === "held") return <HeldPage {...shared} held={ready} />;
    if (page === "public") return <Page id="public" mobile={mobile} back={name} onBack={back} title={t("profilePage.public")} explain={t("profilePage.public.text")}
      foot={{ note: t("profilePage.public.later"), primary: { id: "clean", label: t("profilePage.public.clean"), disabled: true, onPress: () => {} } }} />;
    if (page === "transfer") return <Page id="transfer" mobile={mobile} back={name} onBack={back} title={t("profilePage.transfer")} explain={t("profilePage.transfer.text")}>
      <LinkRow label={t("profilePage.save")} hint={t("profilePage.save.hint")} buttonAttrs={{ "data-profile-go": "save" }} onOpen={() => props.go("save")} />
      <LinkRow label={t("profilePage.import")} hint={t("profilePage.import.hint")} value={t("profilePage.later")} attrs={{ "data-profile-later": "import" }} />
    </Page>;
    if (page === "save") return <SavePage {...shared} held={ready} />;
    return <SavedPage {...shared} bytes={Number(page.slice(6))} />;
  })();
  return <SettingsDensity.Provider value={mobile ? "sheet" : "dialog"}>
    <div ref={root} data-profile-pages="" data-settings-density={mobile ? "sheet" : "dialog"} className="contents">{body}</div>
  </SettingsDensity.Provider>;
}

type Named = PageProps & { name: string };

function PanelPage({ profile, name, go, back, closeWindow, mobile }: Named) {
  const { t, locale } = useLocale();
  const { send, sending, refusal } = profile;
  const kind = profileKind(profile);
  const panel = profile.reading.panel;
  const held = panel?.profile ?? null;
  const frame = { mobile, back: t("profilePage.rules"), onBack: back };
  const busy = sending !== null;
  const refused = refusal && refusal.action !== "exclude" ? t("profilePage.refused") : undefined;
  if (kind === "reading") return <Page {...frame} id="reading" title={t("memoryProfile.reading")}><Progress mobile={mobile} label={t("memoryProfile.reading")} /></Page>;
  if (kind === "failed") return <Page {...frame} id="failed" title={t("profilePage.failed.title")} explain={t("profilePage.failed.text")} foot={{ primary: { id: "reread", label: t("memoryProfile.retry"), onPress: () => void profile.read() } }} />;
  if (kind === "owner") return <Page {...frame} id="owner" title={t("memoryProfile.profile")} explain={<StatusLine mobile={mobile} tone="off" words={t("profilePage.owner")} note={t("profilePage.owner.note")} />} />;
  if (kind === "none") return <Page {...frame} id="none" title={t("profilePage.none.title")} explain={t("profilePage.none.text")} foot={{ refusal: refused, primary: { id: "create-from-here", label: t("profilePage.none.create"), onPress: () => go("create") } }}>
    <LinkRow label={t("profilePage.none.join")} hint={t("profilePage.none.joinHint")} value={t("profilePage.later")} attrs={{ "data-profile-later": "join" }} />
    <LinkRow label={t("profilePage.none.import")} hint={t("profilePage.none.importHint")} value={t("profilePage.later")} attrs={{ "data-profile-later": "import" }} />
  </Page>;
  if (kind === "creating") return <Page {...frame} id="creating" title={t("profilePage.creating.title")} explain={held?.ruleCount != null ? t("roleMemory.total", { count: held.ruleCount }) : t("profilePage.creating.text")}><Progress mobile={mobile} label={t("profilePage.creating.title")} /></Page>;
  if (!held || !panel) return null;
  const code = held.lastSync?.outcome === "failed" ? held.lastSync.detail ?? "profile_unavailable" : undefined;
  const record: FootAction = { id: "record", label: t("profilePage.record"), disabled: busy || !held.dirty, onPress: () => void send({ action: "record" }) };
  const again: FootAction = { id: "retry", label: t("memoryProfile.retry"), disabled: busy, onPress: () => void send({ action: "record" }) };
  const details = <DetailsRow lines={[
    { label: t("profilePage.details.format"), value: t("profilePage.details.formatValue", { format: descriptor.format, version: descriptor.version }) },
    kind === "local" || held.ruleCount === null ? null : { label: t("profilePage.details.rules"), value: held.ruleCount },
    held.base ? { label: t("profilePage.details.base"), value: <Literal text={held.base} /> } : null,
    kind === "killSwitch" ? { label: t("profilePage.details.stoppedBy"), value: <Literal text="LLV_ROLE_MEMORY=off" /> } : null,
    code ? { label: t("profilePage.details.error"), value: <Literal text={code} /> } : null,
  ]} />;
  if (kind === "retryable") return <Page {...frame} id="retryable" title={held.name} explain={<StatusLine mobile={mobile} tone="warn" words={t("profilePage.retryable")} more={`: ${errorWords(t, code)}`} note={t("profilePage.unchanged")} />} foot={{ note: t("profilePage.unchanged"), primary: again }}>{details}</Page>;
  const privacy = readable(held).length > 0;
  const status = {
    unrecorded: { words: t("profilePage.unrecorded"), more: `: ${errorWords(t, code)}`, note: t("profilePage.unchanged") },
    memorySource: { words: t("profilePage.paused.source"), more: undefined, note: t("profilePage.paused.note") },
    killSwitch: { words: t("profilePage.paused.switch"), more: undefined, note: t("profilePage.paused.note") },
    local: { words: t("profilePage.local"), more: held.ruleCount === null ? undefined : ` · ${t("roleMemory.total", { count: held.ruleCount })}`, note: t("profilePage.pop.private") },
  }[kind];
  const note = held.dirty || !held.lastSync ? t("profilePage.record.note") : t("profilePage.record.clean", { time: stamp(held.lastSync.at, locale, t("memoryProfile.today")) });
  const foot: PageFoot = kind === "unrecorded" ? { note: t("profilePage.unchanged"), primary: again }
    : kind === "memorySource" ? { note: t("profilePage.paused.settings"), primary: { id: "settings", label: t("profilePage.openSettings"), onPress: () => { closeWindow(); openSettings("memory"); } }, secondary: held.dirty ? record : undefined }
    : { note, primary: record };
  const row = (page: ProfilePage, label: string, value?: ReactNode, dot?: { tone: DotTone; note: string }) => <LinkRow label={label} value={value} dot={dot ? { ...dot, layer: DOT_LAYER, clear: true } : undefined} buttonAttrs={{ "data-profile-go": page }} onOpen={() => go(page)} />;
  return <Page {...frame} id={kind} title={name} explain={<StatusLine mobile={mobile} tone={TONE[kind]} {...status} />} foot={{ ...foot, refusal: kind === "unrecorded" ? undefined : refused }}>
    {row("storage", t("profilePage.storage"), kind === "local" ? undefined : t("profilePage.thisMachine"))}
    {row("history", t("profilePage.history"), held.commitCount)}
    {held.excluded.length ? row("excluded", t("profilePage.excluded"), held.excluded.length) : null}
    {held.heldBackCount ? row("held", t("profilePage.held"), held.heldBackCount, privacy ? { tone: "warn", note: t("profilePage.held.dot") } : undefined) : null}
    {row("public", t("profilePage.public"), t("profilePage.public.none"))}
    {row("transfer", t("profilePage.transfer"))}
    <div className="h-5" />
    {details}
  </Page>;
}

function CreatePage({ profile, home, back, mobile }: Named) {
  const { t, locale } = useLocale();
  const [name, setName] = useState(() => t("profilePage.defaultName"));
  const field = useId(), group = useId();
  const trimmed = name.trim();
  const create = () => {
    if (!trimmed || profile.sending) return;
    /* The panel shows the first commit being written and, when it is refused, why. */
    home();
    void profile.send({ action: "create", name: trimmed, language: locale });
  };
  return <Page id="create" mobile={mobile} back={t("memoryProfile.profile")} onBack={back} title={t("profilePage.create.title")} explain={t("profilePage.create.text")}
    foot={{ primary: { id: "create", label: t("profilePage.create.go"), disabled: !trimmed || profile.sending !== null, onPress: create } }}>
    <form className={`flex flex-col gap-1 pb-2 ${mobile ? "px-4" : "px-5"}`} onSubmit={(event) => { event.preventDefault(); create(); }}>
      <label htmlFor={field} className="text-ui font-semibold leading-4 text-secondary">{t("profilePage.create.name")}</label>
      <input id={field} data-profile-name="" value={name} maxLength={NAME_MAX} autoComplete="off" onChange={(event) => setName(event.target.value)} className={FIELD} />
    </form>
    <div role="radiogroup" aria-label={t("profilePage.create.title")} className="mt-2 flex flex-col">
      <StorageChoice mobile={mobile} name={group} checked label={t("profilePage.thisMachine")} hint={t("profilePage.create.localHint")} />
      <StorageChoice mobile={mobile} name={group} checked={false} disabled label={t("profilePage.repository")} hint={t("profilePage.create.repositoryHint")} />
    </div>
  </Page>;
}

function StoragePage({ name, back, mobile }: Named) {
  const { t } = useLocale();
  return <Page id="storage" mobile={mobile} back={name} onBack={back} title={t("profilePage.storage")} explain={t("profilePage.storage.text")}>
    <LinkRow label={t("profilePage.storage.where")} value={t("profilePage.thisMachine")} />
    <div data-profile-later="repository" className={`mt-4 flex flex-col items-start gap-1.5 ${mobile ? "px-4" : "px-5"}`}>
      <button type="button" disabled className={BUTTON}>{t("profilePage.storage.add")}</button>
      <p className="m-0 text-pretty text-ui leading-4 text-muted">{t("profilePage.storage.next")}</p>
    </div>
  </Page>;
}

type HistoryState = ReturnType<typeof useProfileList<"history">>;
type HistoryEntry = NonNullable<HistoryState["items"]>[number];

/** What a list shows until it has its rows, and the way to the rows after them. */
function ListState({ list, mobile }: { list: { items: unknown[] | null; more: boolean; failed: boolean; busy: boolean; loadMore: () => void; reload: () => void }; mobile: boolean }) {
  const { t } = useLocale();
  if (list.failed) return <div className={`flex flex-wrap items-center gap-x-2 ${mobile ? "px-4" : "px-5"}`}>
    <p role="alert" className="m-0 text-ui leading-4 text-danger">{t("profilePage.list.failed")}</p>
    <button type="button" data-profile-reload="" onClick={list.reload} className={TEXT_ACTION}>{t("memoryProfile.retry")}</button>
  </div>;
  if (!list.items) return <Progress mobile={mobile} label={t("profilePage.list.reading")} />;
  return list.more ? <div className={mobile ? "px-3" : "px-4"}><button type="button" data-profile-more="" disabled={list.busy} onClick={list.loadMore} className={TEXT_ACTION}>{t("profilePage.list.more")}</button></div> : null;
}

/** The panel's poll names every row a list holds. A row the open list lacks within what it has read was added from another
    window without a new commit, so the list reads again from its first page, once for each set of missing rows. */
function useNamedRows(list: { items: { id: string }[] | null; more: boolean; busy: boolean; reload: () => void }, ids: readonly string[]) {
  const shown = new Set(list.items?.map((item) => item.id));
  const last = list.items?.at(-1)?.id;
  const missing = list.items && !list.busy ? ids.filter((id) => !shown.has(id) && (!list.more || (last !== undefined && id < last))).join(" ") : "";
  const asked = useRef("");
  const { reload } = list;
  useEffect(() => {
    if (!missing) asked.current = "";
    else if (missing !== asked.current) { asked.current = missing; reload(); }
  }, [missing, reload]);
}

/* The oldest commit of the whole history is the one that created the profile. */
const createdBy = (history: HistoryState) => history.more ? null : history.items?.at(-1)?.commit ?? null;

function HistoryList({ name, go, back, mobile, history }: Named & { history: HistoryState }) {
  const { t, locale } = useLocale();
  const first = createdBy(history);
  return <Page id="history" mobile={mobile} back={name} onBack={back} title={t("profilePage.history")} explain={t("profilePage.history.text")}>
    {history.items?.map((entry) => {
      const label = commitTitle(entry, locale, t("memoryProfile.today"));
      const counts = countWords(t, entry);
      return <LinkRow key={entry.commit} label={<span title={label}>{label}</span>} hint={[entry.commit === first ? t("profilePage.commit.created") : null, counts || (entry.commit === first ? null : t("profilePage.commit.noRules"))].filter(Boolean).join(" · ")}
        buttonAttrs={{ "data-profile-go": `commit:${entry.commit}` }} onOpen={() => go(`commit:${entry.commit}`)} />;
    })}
    <ListState list={history} mobile={mobile} />
  </Page>;
}

function CommitPage({ back, mobile, history, commit, head }: Named & { history: HistoryState; commit: string; head: string | null }) {
  const { t, locale } = useLocale();
  /* A recording from another window moves the head and the history reads again from its first page,
     which may no longer hold this commit; a commit never changes, so the page keeps what it was opened with. */
  const [kept, setKept] = useState<{ entry: HistoryEntry; created: boolean } | null>(null);
  const found = history.items?.find((item) => item.commit === commit);
  const created = commit === createdBy(history) || (kept?.entry.commit === commit && kept.created);
  if (found && (kept?.entry !== found || kept.created !== created)) setKept({ entry: found, created });
  const shown = found ? { entry: found, created } : kept?.entry.commit === commit ? kept : null;
  const frame = { id: "commit", mobile, back: t("profilePage.history"), onBack: back };
  if (!shown) return <Page {...frame} title={t("profilePage.history")}><ListState list={history} mobile={mobile} /></Page>;
  const { entry } = shown;
  const rows = ([["added", entry.added], ["changed", entry.changed], ["removed", entry.removed]] as const).filter(([, count]) => count > 0);
  return <Page {...frame} title={commitTitle(entry, locale, t("memoryProfile.today"))}
    explain={`${t(shown.created ? "profilePage.commit.createdOn" : "profilePage.commit.recordedOn", { machine: entry.machine })}${rows.length ? "" : ` ${t("profilePage.commit.noRulesText")}`}`}
    foot={commit === head ? undefined : { note: t("profilePage.commit.later"), primary: { id: "restore", label: t("profilePage.commit.restore"), disabled: true, onPress: () => {} } }}>
    {rows.map(([key, count]) => <LinkRow key={key} label={t(`profilePage.commit.${key}`)} value={count} />)}
    <div className={rows.length ? "h-5" : ""} />
    <DetailsRow lines={[{ label: t("profilePage.details.commit"), value: <Literal text={entry.commit} /> }]} />
  </Page>;
}

function RuleText({ rule, why, scope, children, mobile }: { rule: string | null; why: string | null; scope: string | null; children?: ReactNode; mobile: boolean }) {
  const { t } = useLocale();
  return <div className={`flex min-w-0 flex-col gap-0.5 ${mobile ? "px-4" : "px-5"}`}>
    {scope ? <p className="m-0 text-label leading-4 text-muted">{scope}</p> : null}
    <p className="m-0 text-pretty text-body leading-[19px] text-primary">{rule ?? t("profilePage.list.gone")}</p>
    {why ? <p className="m-0 text-pretty text-ui leading-4 text-secondary">{t("roleMemory.why")} {why}</p> : null}
    {children}
  </div>;
}

function ExcludedPage({ profile, project, projectNames, name, back, mobile, held }: Named & { held: LocalProfile }) {
  const { t } = useLocale();
  const list = useProfileList("rules?kind=excluded", true, held.base ?? "");
  useNamedRows(list, held.excluded);
  const { send, forget, sending, refusal } = profile;
  useEffect(() => forget, [forget]);
  return <Page id="excluded" mobile={mobile} back={name} onBack={back} title={t("profilePage.excluded")} explain={t("profilePage.excluded.text")}
    foot={refusal?.action === "exclude" ? { refusal: t("profilePage.refused") } : undefined}>
    <ul className="m-0 flex list-none flex-col gap-5 p-0">
      {list.items?.map((item) => <li key={item.id} data-profile-rule={item.id}>
        <RuleText mobile={mobile} rule={item.rule} why={null} scope={item.scope && scopeWords(t, item.scope, project, projectNames)}>
          {held.excluded.includes(item.id)
            ? <span className="flex settings-sheet:-mb-2 settings-sheet:-mt-2.5"><button type="button" data-profile-sync-again={item.id} disabled={sending !== null} onClick={() => void send({ action: "exclude", id: item.id, excluded: false })} className={`${TEXT_ACTION} -ml-1`}>{t("profilePage.excluded.again")}</button></span>
            : <p role="status" className="m-0 text-ui leading-4 text-muted">{t("profilePage.excluded.back")}</p>}
        </RuleText>
      </li>)}
    </ul>
    <ListState list={list} mobile={mobile} />
  </Page>;
}

/** Privacy holds the rule has besides a stop the owner set: a stopped rule stays out even once read, so it cannot be added from here. */
const readable = (held: LocalProfile) => { const stopped = new Set(held.excluded); return held.heldBack.filter((item) => item.reason === "privacy_hint" && !stopped.has(item.id)); };

function HeldPage({ profile, project, projectNames, name, back, home, mobile, held }: Named & { held: LocalProfile }) {
  const { t } = useLocale();
  const list = useProfileList("rules?kind=heldBack", true, held.base ?? "");
  useNamedRows(list, held.heldBack.map((item) => item.id));
  /* A tick holds the text that was read: a rule whose text changed since then is unticked until it is read and ticked again. */
  const [ticked, setTicked] = useState<ReadonlyMap<string, string>>(new Map());
  const { send, forget, sending, refusal } = profile;
  const { reload } = list;
  useEffect(() => forget, [forget]);
  const stopped = new Set(held.excluded);
  const privacy = list.items?.filter((item) => item.reason === "privacy_hint") ?? [];
  const bound = list.items?.filter((item) => item.reason !== "privacy_hint") ?? [];
  const chosen = privacy.filter((item) => !!item.review && ticked.get(item.id) === item.review && !stopped.has(item.id) && !item.acknowledged);
  const add = async () => {
    for (const item of chosen) {
      /* The text changed after it was read: read it again before it can be ticked. */
      if (!await send({ action: "acknowledge", id: item.id, review: ticked.get(item.id)! })) { setTicked(new Map()); reload(); return; }
    }
    await send({ action: "record" });
    home();
  };
  const reasons = held.heldBack.filter((item) => item.reason === "privacy_hint").length;
  const open = readable(held).length;
  return <Page id="held" mobile={mobile} back={name} onBack={back} title={t("profilePage.held")} explain={t(reasons ? "profilePage.held.text" : "profilePage.held.boundText")}
    foot={open ? { note: t("profilePage.held.note"), refusal: refusal ? t(refusal.code === "review_changed" ? "profilePage.held.changed" : "profilePage.refused") : undefined,
      primary: { id: "add-held", label: t("profilePage.held.add"), disabled: !chosen.length || sending !== null, onPress: () => void add() } }
      : refusal?.action === "exclude" ? { refusal: t("profilePage.refused") } : undefined}>
    {privacy.length ? <ul className="m-0 flex list-none flex-col p-0">
      {privacy.map((item) => {
        const out = stopped.has(item.id);
        const tick = !out && !!item.review && !item.acknowledged;
        const words = <span className="flex min-w-0 flex-col gap-0.5">
          {item.scope ? <span className="text-label leading-4 text-muted">{scopeWords(t, item.scope, project, projectNames)}</span> : null}
          <span className="text-pretty text-body leading-[19px] text-primary">{item.rule ?? t("profilePage.list.gone")}</span>
          {item.why ? <span className="text-pretty text-ui leading-4 text-secondary">{t("roleMemory.why")} {item.why}</span> : null}
          {out ? <span data-profile-stopped={item.id} className="text-pretty text-ui leading-4 text-muted">{t("profilePage.held.stopped")}</span>
            : item.acknowledged ? <span className="text-ui leading-4 text-muted">{t("profilePage.held.waits")}</span> : null}
        </span>;
        return <li key={item.id} data-profile-rule={item.id}>
          {tick ? <label className={`flex items-start gap-2 hover:bg-sunken ${mobile ? "min-h-11 px-4 py-2.5" : "px-5 py-2"}`}>
            <input type="checkbox" data-profile-tick={item.id} checked={ticked.get(item.id) === item.review} disabled={sending !== null} onChange={(event) => setTicked((before) => { const next = new Map(before); if (event.target.checked) next.set(item.id, item.review!); else next.delete(item.id); return next; })}
              className={`${MARK} !mt-0 grid place-content-center rounded-[4px] checked:border-accent checked:bg-accent after:-mt-0.5 after:h-2 after:w-1 after:rotate-45 after:border-b-2 after:border-r-2 after:border-transparent after:content-[''] checked:after:border-card`} />
            {words}
          </label> : <div className={mobile ? "px-4 py-2.5" : "px-5 py-2"}>
            {words}
            {out ? <span className="flex settings-sheet:-mb-2"><button type="button" data-profile-sync-again={item.id} disabled={sending !== null} onClick={() => void send({ action: "exclude", id: item.id, excluded: false })} className={`${TEXT_ACTION} -ml-1`}>{t("profilePage.excluded.again")}</button></span> : null}
          </div>}
        </li>;
      })}
    </ul> : null}
    {bound.length ? <div className={privacy.length ? "mt-6" : ""}>
      {privacy.length ? <><SectionHead title={t("profilePage.held.bound")} count={held.heldBack.length - reasons} /><TextRow tone="muted">{t("profilePage.held.boundText")}</TextRow></> : null}
      <ul className="m-0 mt-1 flex list-none flex-col gap-3 p-0">{bound.map((item) => <li key={item.id} data-profile-rule={item.id}><RuleText mobile={mobile} rule={item.rule} why={null} scope={null} /></li>)}</ul>
    </div> : null}
    <ListState list={list} mobile={mobile} />
  </Page>;
}

function SavePage({ back, go, mobile, held }: Named & { held: LocalProfile }) {
  const { t } = useLocale();
  const [state, setState] = useState<"idle" | "busy" | "failed">("idle");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const save = async () => {
    const abort = request.current = new AbortController();
    setState("busy");
    const saved = await saveProfileFile(abort.signal);
    if (abort.signal.aborted) return;
    if ("bytes" in saved) go(`saved:${saved.bytes}`);
    else setState("failed");
  };
  return <Page id="save" mobile={mobile} back={t("profilePage.transfer")} onBack={back} title={t("profilePage.save")} explain={t("profilePage.save.text")}
    foot={{ note: held.dirty ? t("profilePage.save.dirty") : undefined, refusal: state === "failed" ? t("profilePage.save.failed") : undefined,
      primary: { id: "save", label: t(state === "busy" ? "profilePage.save.busy" : "profilePage.save.go"), disabled: state === "busy", onPress: () => void save() } }}>
    <LinkRow label={t("profilePage.save.file")} value={<code className="font-mono text-ui">{PROFILE_FILE}</code>} />
    <LinkRow label={t("profilePage.public.clean")} hint={t("profilePage.save.others")} value={t("profilePage.later")} attrs={{ "data-profile-later": "clean" }} />
  </Page>;
}

function SavedPage({ back, home, mobile, bytes }: Named & { bytes: number }) {
  const { t, locale } = useLocale();
  return <Page id="saved" mobile={mobile} back={t("profilePage.save")} onBack={back} title={t("profilePage.saved")}
    explain={<p className={`m-0 ${mobile ? "px-4" : "px-5"}`}><code className="font-mono text-ui">{PROFILE_FILE}</code> · <span className="whitespace-nowrap">{formatArchiveBytes(bytes, t, locale)}</span></p>}
    foot={{ primary: { id: "done", label: t("profilePage.done"), onPress: home } }} />;
}
