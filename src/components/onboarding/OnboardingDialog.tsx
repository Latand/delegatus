"use client";

import { AlertTriangle, Bot, Check, ChevronLeft, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { DelegatusMark } from "@/components/brand/BrandMark";
import { Z } from "@/components/layers";
import { requestOrchestratorDraft, type OrchestratorDraftLaunch } from "@/components/orchestrator/draftPrefill";
import type { CreateProjectOutcome, CreateProjectRequestOptions } from "@/hooks/useProjectCuration";
import { useEngineAccounts } from "@/hooks/useEngineAccounts";
import { useTelegramBot } from "@/hooks/useTelegramBot";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useLocale, type TFunction } from "@/lib/i18n";
import type { HostPlatform } from "@/lib/onboarding/agentInstallCommands";
import type { OnboardingMarker } from "@/lib/onboarding/marker";
import { onboardingStepLists, ONBOARDING_OPTIONAL_STEP_IDS, ONBOARDING_STEP_IDS, type OnboardingGuideStepId, type OnboardingStepId, type OnboardingStepState } from "@/lib/onboarding/steps";
import type { RoleEngine } from "@/lib/roles/types";

import { AgentMappingTable, type EngineStatus } from "./AgentMappingTable";
import { useAntigravityAccount } from "./AntigravityAccount";
import { CheckStep } from "./CheckStep";
import { engineAccount, engineReady, EnginesStep, type CliPresence } from "./EnginesStep";
import { MemoryStep } from "./MemoryStep";
import { OrchestratorStep } from "./OrchestratorStep";
import { PhoneStep, type PhoneStepOutcome } from "./PhoneStep";
import { programInstalls, type ProgramInstalls } from "./ProgramRowParts";
import type { CreateDraft } from "@/components/ProjectRail";
import { ProjectStep, type GuideProject } from "./ProjectStep";
import { RelayStep } from "./RelayStep";
import { EMPTY_ROLES_SESSION, RolesStep, type RolesSession } from "./RolesStep";
import { TelegramReportsStep } from "./TelegramReportsStep";
import type { MemorySourceState } from "@/components/memory/MemorySourceRow";
import { TelemetryNoticeSlot } from "@/components/telemetry/TelemetrySettings";
import { putOnboarding, unfinishedFirstRun, useOnboarding, type OnboardingMarkerStatus, type OnboardingMode } from "./useOnboarding";
import { VoiceStep } from "./VoiceStep";
import { useAgentInstall } from "./useAgentInstall";
import { WelcomeStep } from "./WelcomeStep";

/**
 * The setup guide (#1876, design §2–§3; #2166 §2.1): numbered steps, Accounts
 * (stored id `engines`), Roles (stored id `agents`, docs/design/onboarding-v2.md
 * §5), Project, Reports to Telegram (optional,
 * docs/design/orchestrator-reports.md §5.6) and Orchestrator, that end on a
 * running orchestrator. A guide that opens by itself with no step settled
 * shows its welcome first (docs/design/onboarding-v2.md §3.1): a cover that is
 * no step and stores nothing.
 * Memory, Phone, Voice and Check stay in the same dialog under "Later, any
 * time": unnumbered, opened from the list, never part of Back or Continue.
 * Nothing is gated: every step closes by Escape, ✕ or "Close, finish later",
 * and nothing in the app waits on it. The "Agent mapping" and "Dictation"
 * menu rows open the mapping's whole table or the Voice step alone in the
 * same shell.
 */

/* Until the bot read answers there is no bot: Telegram sits under "Later" (docs: install-and-onboarding §5.4). */
const NO_BOT_GUIDE = onboardingStepLists(false).guide;

const STEP_KEY: Record<OnboardingStepId, Parameters<TFunction>[0]> = {
  engines: "onboarding.step.engines",
  project: "onboarding.step.project",
  telegram: "onboarding.step.telegram",
  orchestrator: "onboarding.step.orchestrator",
  agents: "onboarding.step.agents",
  memory: "onboarding.step.memory",
  phone: "onboarding.step.phone",
  voice: "onboarding.step.voice",
  check: "onboarding.step.check",
  relay: "onboarding.step.relay",
};

const HEADING_KEY: Record<OnboardingStepId, Parameters<TFunction>[0]> = {
  engines: "onboarding.engines.heading",
  project: "onboarding.project.heading",
  telegram: "onboarding.telegram.heading",
  orchestrator: "onboarding.orchestrator.heading",
  agents: "onboarding.agents.heading",
  memory: "onboarding.memory.heading",
  phone: "onboarding.phone.heading",
  voice: "onboarding.voice.heading",
  check: "onboarding.check.heading",
  relay: "onboarding.relay.heading",
};

/* The Check step writes its own lead: it names the model the run will use.
   So does the Roles step, whose first paragraph says what the accounts gave.
   The orchestrator's lead is the one sentence its draft opens with. */
const LEAD_KEY: Record<OnboardingStepId, Parameters<TFunction>[0] | null> = {
  engines: "onboarding.engines.lead",
  project: "onboarding.project.lead",
  telegram: "onboarding.telegram.lead",
  orchestrator: "orchPanel.intro",
  agents: null,
  memory: "onboarding.memory.lead",
  phone: "onboarding.phone.lead",
  voice: "onboarding.voice.lead",
  check: null,
  relay: "onboarding.relay.lead",
};

/* The seat tick's shipped check interval, until the server says otherwise. */
const DEFAULT_CHECK_MINUTES = 5;

/** `/api/accounts` also says whether each engine's command resolves; the
    engine stores parse the accounts, so the step reads that one fact itself. */
function useCliPresence(): { cli: Record<RoleEngine, CliPresence>; installs: ProgramInstalls; answered: boolean; recheck: () => Promise<void> } {
  const [cli, setCli] = useState<Record<RoleEngine, CliPresence>>({ claude: null, codex: null, antigravity: null });
  /* What the same check learned of each program: where its command was found and its version. */
  const [installs, setInstalls] = useState<ProgramInstalls>({});
  /* The first read has ended, with an answer or without one: the welcome waits for it before it says what is installed. */
  const [answered, setAnswered] = useState(false);
  const read = useCallback((fresh: boolean) => {
    const presence = (value: unknown): CliPresence => value === "found" || value === "missing" ? value : null;
    return fetch(fresh ? "/api/accounts/cli" : "/api/accounts")
      .then(async (response) => response.ok ? (await response.json()) as Record<RoleEngine, unknown> : null)
      .catch(() => null)
      .then((body) => {
        if (!body) return;
        /* The accounts read nests the fact per engine; the re-probe answers it flat. */
        const read = (engine: RoleEngine) => {
          const value = body[engine];
          return presence(value && typeof value === "object" ? (value as { cli?: unknown }).cli : value);
        };
        setCli({ claude: read("claude"), codex: read("codex"), antigravity: read("antigravity") });
        setInstalls(programInstalls((body as { cliInstalls?: unknown }).cliInstalls));
      })
      .finally(() => setAnswered(true));
  }, []);
  useEffect(() => { void read(false); }, [read]);
  return { cli, installs, answered, recheck: () => read(true) };
}

function useNow(): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 30_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

const OPTIONAL: readonly OnboardingStepId[] = ONBOARDING_OPTIONAL_STEP_IDS;

/** The first guide step that is not settled: done, or skipped when the step is
    optional, so a skipped optional step never reopens the guide on itself. */
export function firstOpenStep(marker: Pick<OnboardingMarker, "steps"> | null, guide: readonly OnboardingGuideStepId[] = NO_BOT_GUIDE): OnboardingGuideStepId {
  return guide.find((step) => marker?.steps[step] !== "done" && !(OPTIONAL.includes(step) && marker?.steps[step] === "skipped")) ?? guide[0]!;
}

export function OnboardingDialog({ mode, initialStep, marker, markerStatus = "pending", onClose, projects = [], legacyState = false, selfOpened = false, hostPlatform = "linux", checkMinutes = DEFAULT_CHECK_MINUTES, onCreateProject }: {
  mode: OnboardingMode;
  /** A first run opened the guide by itself: with no step settled it shows its welcome first. */
  selfOpened?: boolean;
  /** The system Delegatus runs on, for the Accounts step's rows. */
  hostPlatform?: HostPlatform;
  /** Open the guide on this step (the QR popover opens it on Phone). */
  initialStep?: OnboardingStepId | null;
  marker: OnboardingMarker | null;
  /** Whether `marker` came from a successful read; only a read one can make
      this a first run that is offered the newcomer help. */
  markerStatus?: OnboardingMarkerStatus;
  /** `steps` rides on the same write as the outcome. */
  onClose: (outcome: "dismissed" | "completed", steps?: Partial<Record<OnboardingStepId, OnboardingStepState>>, noticeShown?: boolean) => void;
  /** The projects the rail lists, most recent first, with their folders. */
  projects?: readonly GuideProject[];
  currentProject?: string | null;
  legacyState?: boolean;
  checkMinutes?: number;
  /** The rail's own project creation, for "New project". */
  onCreateProject?: (name: string, root: string | null, options?: CreateProjectRequestOptions) => Promise<CreateProjectOutcome>;
}) {
  const { t } = useLocale();
  const isMobile = useIsMobile();
  const claude = useEngineAccounts("claude");
  const codex = useEngineAccounts("codex");
  const { cli, installs, answered: cliAnswered, recheck } = useCliPresence();
  /* Antigravity's recorded sign-in, with one check when `agy` is installed and nothing has recorded it. */
  const antigravity = useAntigravityAccount({ autoProbe: true });
  const agyCli = cli.antigravity ?? antigravity.cli;
  /* The install job behind the Accounts rows. An install that ends well is followed by the same reads "Check again" makes. */
  const install = useAgentInstall(() => Promise.all([recheck(), claude.refresh(), codex.refresh(), antigravity.reload()]));
  const now = useNow();
  const [view, setView] = useState<OnboardingMode>(mode);
  /* One read of the bot per opening of the guide. The step lists are fixed by
     its first answer: while the read is out, or when it fails, there is no bot. */
  const bot = useTelegramBot(view === "guide");
  const [botConnected, setBotConnected] = useState<boolean | null>(null);
  const { guide: GUIDE, later: LATER } = onboardingStepLists(botConnected === true);
  const isGuideStep = (id: OnboardingStepId): id is OnboardingGuideStepId => (GUIDE as readonly string[]).includes(id);
  const target: OnboardingStepId | null = mode === "mapping" ? "agents" : mode === "voice" ? "voice" : initialStep ?? null;
  const [current, setCurrent] = useState<OnboardingStepId>(() => target ?? firstOpenStep(marker));
  /* The guide step a "Later" step returns to. */
  const [lastGuide, setLastGuide] = useState<OnboardingGuideStepId>(() => isGuideStep(current) ? current : firstOpenStep(marker));
  /* The step the notice rides on, besides the first. */
  const [noticeStep, setNoticeStep] = useState<OnboardingGuideStepId>(lastGuide);
  /* Whether the person has moved between steps yet; until then the opening step is the guide's own choice. */
  const [moved, setMoved] = useState(false);
  /* The cover of a guide that opened by itself with nothing settled. It is left by one of its own buttons and never comes back. */
  const [welcome, setWelcome] = useState(() => mode === "guide" && selfOpened && !initialStep && !Object.values(marker?.steps ?? {}).some(Boolean));
  if (botConnected === null && bot.status) {
    const connected = bot.status.connected === true;
    setBotConnected(connected);
    /* The first answer about the bot fixes the step lists. A guide opened on its first open step, and not yet left,
       picks that step again from the lists it now has: a connected bot brings its numbered Telegram step back
       into the walk, and an unresolved one is the step the guide opens on. */
    if (connected && !moved && target === null) {
      const opening = firstOpenStep(marker, onboardingStepLists(true).guide);
      setCurrent(opening);
      setLastGuide(opening);
      setNoticeStep(opening);
    }
  }
  const [steps, setSteps] = useState<Record<OnboardingStepId, OnboardingStepState>>(() => ({ ...Object.fromEntries(ONBOARDING_STEP_IDS.map((id) => [id, null])), ...marker?.steps }) as Record<OnboardingStepId, OnboardingStepState>);
  const [chosen, setChosen] = useState<GuideProject | null>(null);
  const [cleanStart, setCleanStart] = useState(false);
  const choose = (project: GuideProject) => setChosen(project);
  const projectAction = useRef<(() => Promise<boolean>) | null>(null);
  /* The Telegram step's save, for the footer's Continue. */
  const telegramAction = useRef<(() => Promise<boolean> | null) | null>(null);
  /* The Roles step's write, for the footer's Continue, and what the step keeps while the guide is open: the person's
     picks, and what each row was before the step first wrote it. */
  const rolesAction = useRef<(() => Promise<boolean>) | null>(null);
  const [rolesSession, setRolesSession] = useState<RolesSession>(EMPTY_ROLES_SESSION);
  /* Continue waits for the step to know what it would write, and for a write that is out. */
  const [rolesReady, setRolesReady] = useState(false);
  const [rolesSaving, setRolesSaving] = useState(false);
  const [memoryState, setMemoryState] = useState<MemorySourceState>("loading");
  /* The orchestrator step's create action, which the footer carries; null while the step has its own action in the body. */
  const [createAction, setCreateAction] = useState<{ disabled: boolean; run: () => void } | null>(null);
  const [projectDraft, setProjectDraft] = useState<CreateDraft>("none");
  /* The orchestrator's show plays by itself once per opening of the guide, however often the step is left and opened. */
  const [showPlayed, setShowPlayed] = useState(false);
  const markShowPlayed = useCallback(() => setShowPlayed(true), []);
  /* The notice rides on the first guide step and on the step the guide opened
     on, so a later step opens on its own heading. A guide that opens on its
     welcome shows it there: that is the first thing a person with inherited
     state sees. */
  const noticeVisible = view === "guide" && legacyState && (welcome || current === GUIDE[0] || current === noticeStep);
  /* Whether the notice was on screen at any point of this opening; closing
     reports it, so only a notice the person was shown is acknowledged. */
  const noticeSeen = useRef(false);
  useLayoutEffect(() => { if (noticeVisible) noticeSeen.current = true; }, [noticeVisible]);
  const stateNotice = noticeVisible ? (
    <div role="status" data-onboarding-legacy-state="" className="mb-4 rounded-[10px] border border-border bg-sunken p-3 text-ui text-secondary">
      <p>{t("onboarding.legacy.notice")}</p>
      <button type="button" aria-expanded={cleanStart} onClick={() => setCleanStart((value) => !value)} className="mt-2 min-h-8 font-semibold text-accent hover:underline max-sm:min-h-11">{t(cleanStart ? "onboarding.legacy.hideSteps" : "onboarding.legacy.cleanStart")}</button>
      {cleanStart ? <p className="mt-2 whitespace-pre-line">{t("onboarding.legacy.instructions")}</p> : null}
    </div>
  ) : null;
  /* What the Phone step ended on: leaving it counts it done only once phone
     access is on, and skipped otherwise. */
  const phoneOutcome = useRef<PhoneStepOutcome | null>(null);
  /* Whether the install holds a paired relay, as the relay step last read it;
     leaving the step without one is a skip, and with one it is done. */
  const relayPaired = useRef(false);
  const onHasRelay = useCallback((paired: boolean) => { relayPaired.current = paired; }, []);
  /* The phone state on screen, for who holds the one filled button. */
  const [phoneState, setPhoneState] = useState<PhoneStepOutcome | null>(null);
  /* Every guide step the guide showed; finishing marks the ones never left by
     Continue as done, since the user has seen them. */
  const visited = useRef(new Set<OnboardingStepId>());
  const [stepListOpen, setStepListOpen] = useState(false);
  const [checkOwnsPrimary, setCheckOwnsPrimary] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  const dismissRef = useRef<() => void>(() => {});
  /* Keyboard for the whole time the dialog is open, listened on the window so
     it holds wherever focus is: Escape closes the guide, and Tab cycles inside
     the panel. Focus goes to the panel on open and back to whatever held it
     before on close. */
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      const panel = panelRef.current;
      if (!panel) return;
      if (event.key === "Escape") {
        /* An open folder picker (the Project step's form) closes itself first. */
        if ((event.target as Partial<Element> | null)?.closest?.("[data-directory-picker=open]")) return;
        /* So does a status dot's popover (the Accounts rows, the welcome): its own listener takes this press. */
        if (document.querySelector("[data-settings-dot-popover]")) return;
        event.preventDefault();
        event.stopPropagation();
        dismissRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = Array.from(panel.querySelectorAll<HTMLElement>("button:not([disabled]), select:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex='-1'])"))
        .filter((element) => element.getClientRects().length > 0);
      if (!focusable.length) return;
      const first = focusable[0]!;
      const last = focusable.at(-1)!;
      const active = document.activeElement;
      const inside = active instanceof Node && panel.contains(active);
      if (!inside || active === panel) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      if (opener?.isConnected) opener.focus();
    };
  }, []);
  useEffect(() => { bodyRef.current?.scrollTo?.({ top: 0 }); }, [current, view]);

  const statuses: Record<RoleEngine, EngineStatus> = {
    claude: { connected: engineReady(claude, cli.claude), missing: cli.claude === "missing", account: engineAccount(claude) },
    codex: { connected: engineReady(codex, cli.codex), missing: cli.codex === "missing", account: engineAccount(codex) },
    /* Signed in is what a check or a launch observed; `agy` being installed proves nothing about its Google sign-in. */
    antigravity: { connected: agyCli === "found" && antigravity.auth === "signed_in", missing: agyCli === "missing", account: null },
  };
  /* A visited Engines step earns its check only when an engine can run; with
     none it carries the warning its own screen shows. */
  const enginesSettled = claude.status !== "loading" && codex.status !== "loading";
  const noEngine = enginesSettled && !statuses.claude.connected && !statuses.codex.connected;
  /* An agent account is signed in: Claude Code, Codex or Antigravity. The Accounts step's footer and its mark in the list read it. */
  const anyAgent = statuses.claude.connected || statuses.codex.connected || statuses.antigravity.connected;
  const noAgent = enginesSettled && !anyAgent;
  /* Every account read has answered, Antigravity's among them: the Roles step fits the mapping to all three or to none. */
  const accountsSettled = enginesSettled && antigravity.loaded;
  const guideStep = isGuideStep(current);
  const guideIndex = GUIDE.indexOf(guideStep ? current : lastGuide);
  /* The step on screen, for a write that answers after the person has moved on. */
  const currentRef = useRef(current);
  useLayoutEffect(() => { currentRef.current = current; });
  useEffect(() => {
    if (view === "guide" && !welcome) visited.current.add(current);
  }, [view, current, welcome]);

  /* A step changes at once; a write the server did not keep puts the step
     back as it was and says so on its row, with Retry (audit B29). */
  const [markFailed, setMarkFailed] = useState<{ id: OnboardingStepId; state: "done" | "skipped" } | null>(null);
  const mark = (id: OnboardingStepId, state: "done" | "skipped") => {
    if (steps[id] === state) return;
    const before = steps[id];
    setSteps((value) => ({ ...value, [id]: state }));
    setMarkFailed((held) => (held?.id === id ? null : held));
    void putOnboarding({ steps: { [id]: state } }).then((marker) => {
      if (marker) return;
      setSteps((value) => (value[id] === state ? { ...value, [id]: before } : value));
      setMarkFailed({ id, state });
    });
  };
  const markDone = (id: OnboardingStepId) => mark(id, "done");
  const goTo = (id: OnboardingStepId) => {
    setMoved(true);
    setStepListOpen(false);
    setCurrent(id);
    if (isGuideStep(id)) setLastGuide(id);
  };
  const backToGuide = () => goTo(lastGuide);
  /* Leaving a "Later" step records it the way Continue used to. */
  const leaveLater = () => {
    if (current === "phone" && phoneOutcome.current !== "serving") mark("phone", "skipped");
    else if (current === "relay" && !relayPaired.current) mark("relay", "skipped");
    else if (current === "memory" && !["preparing", "importing", "draining", "active"].includes(memoryState)) mark("memory", "skipped");
    else if (current === "telegram" && !telegramSaved.current) { if (steps.telegram === null) mark("telegram", "skipped"); }
    else markDone(current);
    backToGuide();
  };
  const skipLater = (id: OnboardingStepId) => {
    mark(id, "skipped");
    backToGuide();
  };
  /* Whether the Telegram step wrote a destination; leaving it by Continue
     without one is a skip, which writes nothing (§5.6). */
  const telegramSaved = useRef(false);
  const next = () => {
    if (current === "project" && !chosen) {
      /* A name typed in the New project form is the choice: Continue creates
         it (or opens the project that has the name) and moves on. */
      const action = projectDraft !== "none" ? projectAction.current : null;
      if (action) {
        void action().then((ended) => {
          if (!ended) return;
          markDone("project");
          goTo(GUIDE[Math.min(GUIDE.length - 1, guideIndex + 1)]!);
        });
        return;
      }
      goTo("orchestrator");
      return;
    }
    if (current === "agents") {
      /* The rows the accounts moved and the rows the person changed are written first, and the guide moves on once the
         write is kept; a refused write keeps the step open with its reason. With a mapping that could not be read
         there is nothing to write, and Continue moves on as on any step. */
      const write = rolesAction.current;
      if (write) {
        const onward = GUIDE[Math.min(GUIDE.length - 1, guideIndex + 1)]!;
        void write().then((kept) => {
          if (!kept) return;
          markDone("agents");
          if (currentRef.current === "agents") goTo(onward);
        });
        return;
      }
    }
    if (current === "telegram") {
      /* A chosen chat or a pasted link is saved first and the dialog moves on once the write is kept; with nothing chosen
         Continue writes nothing and the step reads as skipped. */
      const saving = telegramAction.current?.() ?? null;
      if (saving) {
        void saving.then((kept) => { if (kept) goTo(GUIDE[Math.min(GUIDE.length - 1, guideIndex + 1)]!); });
        return;
      }
      if (steps.telegram !== "done") mark("telegram", "skipped");
      goTo(GUIDE[Math.min(GUIDE.length - 1, guideIndex + 1)]!);
      return;
    }
    markDone(current);
    goTo(GUIDE[Math.min(GUIDE.length - 1, guideIndex + 1)]!);
  };
  /* The guide's end: the steps it showed are done, the orchestrator step says
     how it ended, and both ride on the one write that closes the guide. */
  const finish = (outcome: "dismissed" | "completed", orchestrator: "done" | "skipped" | null) => {
    const written: Partial<Record<OnboardingStepId, OnboardingStepState>> = {};
    if (outcome === "completed") for (const id of visited.current) if (isGuideStep(id) && id !== "orchestrator" && !steps[id]) written[id] = "done";
    if (orchestrator) written.orchestrator = orchestrator;
    setSteps((value) => ({ ...value, ...written }));
    onClose(outcome, Object.keys(written).length ? written : undefined, noticeSeen.current);
  };
  const create = (launch: OrchestratorDraftLaunch) => {
    if (!chosen) return;
    requestOrchestratorDraft({ project: chosen.project, launch, confirm: true });
    finish("completed", "done");
  };
  const readFirst = (launch: OrchestratorDraftLaunch) => {
    if (!chosen) return;
    requestOrchestratorDraft({ project: chosen.project, launch });
    finish("dismissed", null);
  };
  const openSeat = () => {
    if (!chosen) return;
    requestOrchestratorDraft({ project: chosen.project, launch: null });
    finish("dismissed", null);
  };
  const recheckAll = () => Promise.all([recheck(), claude.refresh(), codex.refresh()]);
  /* The welcome's two ways on. "Continue with these" carries the accounts found on as they are: the Accounts step is
     settled and the guide opens on the step after it, Roles. */
  const leaveWelcome = (withThese: boolean) => {
    setWelcome(false);
    if (!withThese) { goTo("engines"); return; }
    markDone("engines");
    goTo(GUIDE[1]!);
  };
  /* The mapping's sign-in / install actions land on the program's own row: the Accounts step, scrolled to it, its action focused. */
  const [connectFocus, setConnectFocus] = useState<RoleEngine | null>(null);
  const onConnect = (engine: RoleEngine) => {
    setView("guide");
    setWelcome(false);
    goTo("engines");
    setConnectFocus(engine);
  };
  useEffect(() => {
    if (!connectFocus || current !== "engines" || view !== "guide") return;
    const card = panelRef.current?.querySelector<HTMLElement>(`[data-onboarding-engine="${connectFocus}"]`);
    if (!card) return;
    /* The row's own action first (Sign in, Add an account, Check sign-in), else its first control past the status dot; a row still loading has none and is tried again when it settles. */
    const control = card.querySelector<HTMLElement>("[data-antigravity-check], [data-onboarding-row-action]:not([disabled])") ?? card.querySelector<HTMLElement>("button:not([disabled]):not([data-settings-dot]), a[href], input, select");
    if (!control) return;
    card.scrollIntoView?.({ block: "nearest" });
    control.focus({ preventScroll: true });
    setConnectFocus(null);
  }, [connectFocus, current, view, claude.status, codex.status, agyCli, antigravity.loaded]);
  const dismiss = () => onClose("dismissed", undefined, noticeSeen.current);
  useEffect(() => { dismissRef.current = dismiss; });

  const title = view === "mapping" ? t("onboarding.mappingTitle") : view === "voice" ? t("onboarding.voiceTitle") : t("onboarding.title");
  const cover = view === "guide" && welcome;
  /* The Accounts step draws its own heading: its one "Check again" stands on that line. */
  const heading = view === "mapping" || cover || (view === "guide" && current === "engines") ? null : (
    <>
      <h2 className="text-title font-bold text-primary">{t(HEADING_KEY[current])}</h2>
      {LEAD_KEY[current] ? <p className="mt-2 text-body leading-[1.45] text-secondary">{t(LEAD_KEY[current]!)}</p> : null}
    </>
  );
  /* Under the heading a step's body keeps 16 px; the Roles step opens with its own lead, which stands 8 px under the
     heading as every other step's lead does. */
  const below = !heading ? "" : view === "guide" && current === "agents" ? "mt-2" : "mt-4";
  const content = cover ? (
    <WelcomeStep claude={claude} codex={codex} antigravity={antigravity} cli={cli} installs={installs} cliAnswered={cliAnswered} canInstall={install.offer.mode === "button"} now={now} platform={hostPlatform} onContinue={() => leaveWelcome(true)} onAccounts={() => leaveWelcome(false)} />
  ) : view === "mapping" ? (
    <>
      <p className="mb-4 text-body leading-[1.45] text-secondary">{t("onboarding.agents.leadStandalone")}</p>
      <AgentMappingTable statuses={statuses} layout={isMobile ? "card" : "table"} onConnect={onConnect} />
    </>
  ) : current === "agents" ? (
    <RolesStep statuses={statuses} settled={accountsSettled} phone={isMobile} session={rolesSession} onSession={setRolesSession} actionRef={rolesAction} onReady={setRolesReady} onSaving={setRolesSaving} />
  ) : view === "voice" ? (
    <VoiceStep />
  ) : current === "check" ? (
    <CheckStep noEngine={noEngine} onGoEngines={() => goTo("engines")} onLeave={dismiss} onSkip={() => skipLater("check")} onOwnsPrimary={setCheckOwnsPrimary} />
  ) : current === "phone" ? (
    <PhoneStep onSkip={() => skipLater("phone")} onState={(state) => { phoneOutcome.current = state; setPhoneState(state); }} />
  ) : current === "voice" ? (
    <VoiceStep onSkip={() => skipLater("voice")} onGoEngines={() => goTo("engines")} />
  ) : current === "memory" ? (
    <MemoryStep onGoOrchestrator={() => goTo("orchestrator")} onState={setMemoryState} />
  ) : current === "relay" ? (
    <RelayStep claude={claude} codex={codex} onGoEngines={() => goTo("engines")} onPaired={() => { relayPaired.current = true; markDone("relay"); }} onHasRelay={onHasRelay} onSkip={() => skipLater("relay")} />
  ) : current === "project" ? (
    <ProjectStep projects={projects} chosen={chosen} onChoose={choose} onCreate={onCreateProject} actionRef={projectAction} onDraftChange={setProjectDraft} />
  ) : current === "telegram" ? (
    <TelegramReportsStep
      project={chosen}
      bot={bot}
      numbered={guideStep}
      actionRef={telegramAction}
      onSaved={() => { telegramSaved.current = true; markDone("telegram"); }}
    />
  ) : current === "orchestrator" ? (
    <OrchestratorStep
      project={chosen}
      connected={{ claude: statuses.claude.connected, codex: statuses.codex.connected }}
      enginesSettled={enginesSettled}
      checkMinutes={checkMinutes}
      onGoEngines={() => goTo("engines")}
      onGoProject={() => goTo("project")}
      onCreate={create}
      onReadFirst={readFirst}
      onOpenSeat={openSeat}
      onCreateAction={setCreateAction}
      newcomer={unfinishedFirstRun(marker, markerStatus)}
      showPlayed={showPlayed}
      onShowPlayed={markShowPlayed}
    />
  ) : (
    <EnginesStep claude={claude} codex={codex} antigravity={antigravity} cli={cli} installs={installs} install={install} now={now} platform={hostPlatform} onRecheck={recheckAll} />
  );

  const stepRow = (id: OnboardingStepId, index: number | null) => {
    const active = id === current;
    const state = steps[id];
    const warn = id === "engines" && state === "done" && noAgent;
    const later = index === null;
    return (
      <li key={id}>
        <button
          type="button"
          data-onboarding-step={id}
          aria-current={active ? "step" : undefined}
          onClick={() => goTo(id)}
          className={`relative flex w-full items-center gap-2 rounded-[8px] px-3 text-left text-ui focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:h-11 ${later ? "h-8" : "h-9 font-semibold"} ${active ? "bg-accent-soft font-semibold text-primary" : !later && state === "done" ? "text-secondary hover:bg-card" : "text-muted hover:bg-card hover:text-primary"}`}
        >
          {active ? <span aria-hidden className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-accent" /> : null}
          <span data-step-mark={later ? "later" : warn && !active ? "warn" : state === "done" && !active ? "done" : "number"} className="w-4 shrink-0 text-center tabular-nums">
            {later
              ? <span aria-hidden>·</span>
              : warn && !active
                ? <AlertTriangle className="h-3.5 w-3.5 text-warning" aria-label={t("onboarding.stepNoEngine")} />
                : state === "done" && !active ? <Check className="h-3.5 w-3.5 text-success" aria-label={t("onboarding.stepDone")} /> : index! + 1}
          </span>
          <span className="min-w-0 flex-1 truncate">{t(STEP_KEY[id])}</span>
          {state === "skipped" && !later ? <span className="text-caption text-muted">{t("onboarding.stepSkipped")}</span> : null}
        </button>
        {markFailed?.id === id ? (
          <p role="alert" data-onboarding-mark-failed={id} className="m-0 flex flex-wrap items-center gap-x-2 px-3 py-1 text-label text-danger">
            {t("onboarding.markFailed")}
            <button type="button" data-onboarding-mark-retry={id} onClick={() => mark(id, markFailed.state)} className="min-h-8 font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:min-h-11">{t("onboarding.retry")}</button>
          </p>
        ) : null}
      </li>
    );
  };
  const stepList = (
    <nav aria-label={t("onboarding.stepsAria")}>
      <ol className="flex flex-col gap-1">{GUIDE.map((id, index) => stepRow(id, index))}</ol>
      <div className="mt-5 px-3 pb-1 text-label font-semibold uppercase tracking-[0.06em] text-muted">{t("onboarding.later")}</div>
      <ol className="flex flex-col">{LATER.map((id) => stepRow(id, null))}</ol>
    </nav>
  );

  /* The Check step's rows open in place with a failure; the dialog takes the height it needs, up to the viewport. */
  const checkTall = view === "guide" && (current === "check" || (current === "telegram" && guideStep));
  /* One filled button at a time: while a step's own action is the next thing
     to press (Run the check, Turn on phone access, Create the orchestrator),
     the footer's button steps back to a border. */
  const stepOwnsPrimary = (current === "check" && checkOwnsPrimary)
    || (current === "phone" && (phoneState === "ready" || phoneState === "serving-other" || phoneState === "exposed"))
    || (current === "project" && !chosen && projectDraft === "taken")
    || current === "orchestrator"
    || (current === "telegram" && !guideStep)
    || current === "memory"
    || current === "relay";
  const counter = guideStep ? t("onboarding.stepCounter", { n: guideIndex + 1, total: GUIDE.length }) : t("onboarding.later");
  const bordered = "border border-border bg-card text-primary hover:bg-sunken";
  const filled = "bg-brand text-on-brand hover:opacity-90";
  const footerButtonBase = "inline-flex h-8 items-center justify-center rounded-[8px] px-4 text-ui font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:h-11";
  const footerButton = `${footerButtonBase} max-sm:flex-[2]`;
  const backButton = (onClick: () => void) => (
    <button type="button" data-onboarding-back="" onClick={onClick} className="inline-flex h-8 items-center justify-center rounded-[8px] border border-border bg-card px-3.5 text-ui font-semibold text-primary hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:h-11 max-sm:flex-1">
      {t("onboarding.back")}
    </button>
  );
  /* On Accounts the footer's button is filled once an agent account is signed in; until then it says what continuing means. */
  const withoutAgent = current === "engines" && noAgent;
  const footerButtons = view !== "guide" || cover ? null : !guideStep ? (
    <button type="button" data-onboarding-primary="" onClick={leaveLater} className={`${footerButton} ${stepOwnsPrimary ? bordered : filled}`}>
      {t("onboarding.laterReturn")}
    </button>
  ) : (
    <>
      {guideIndex > 0 ? backButton(() => goTo(GUIDE[guideIndex - 1]!)) : null}
      {current === "orchestrator" ? (
        <>
          <button type="button" data-onboarding-primary="" data-onboarding-finish-without="" onClick={() => finish("completed", "skipped")} className={`${footerButtonBase} ${bordered} max-sm:flex-1`}>
            {t("onboarding.finishWithout")}
          </button>
          {createAction ? (
            <button type="button" data-onboarding-orchestrator-create="" disabled={createAction.disabled} onClick={createAction.run} className={`${footerButtonBase} ${filled} gap-1.5 disabled:opacity-50 max-sm:order-first max-sm:basis-full`}>
              <Bot className="h-4 w-4" aria-hidden />
              {t("orchPanel.confirm")}
            </button>
          ) : null}
        </>
      ) : (
        <button type="button" data-onboarding-primary="" onClick={next} disabled={current === "agents" && (!rolesReady || rolesSaving)} className={`${footerButton} disabled:opacity-50 ${stepOwnsPrimary || (current === "engines" && !anyAgent) ? bordered : filled}`}>
          {t(withoutAgent ? "onboarding.continueNoAgent" : "onboarding.continue")}
        </button>
      )}
    </>
  );
  const headerBack = view !== "guide" || cover ? null : !guideStep ? backToGuide : guideIndex > 0 ? () => goTo(GUIDE[guideIndex - 1]!) : null;

  if (isMobile) {
    return (
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        data-onboarding-dialog={view}
        data-onboarding-current={cover ? "welcome" : view === "guide" ? current : undefined}
        data-settings-scroller={cover || (view === "guide" && current === "engines") ? "" : undefined}
        data-onboarding-marker={markerStatus}
        className={`fixed inset-0 ${Z.modal} flex flex-col bg-canvas outline-none`}
      >
        <header className="shrink-0 border-b border-border bg-raised pt-[env(safe-area-inset-top)]">
          <div className="flex h-[52px] items-center gap-1 px-1">
            {headerBack ? (
              <button type="button" aria-label={t("onboarding.back")} onClick={headerBack} className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[8px] text-secondary active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
                <ChevronLeft className="h-5 w-5" aria-hidden />
              </button>
            ) : <span className="w-3 shrink-0" />}
            {view === "guide" && !cover ? (
              <button type="button" data-onboarding-step-list-toggle="" aria-expanded={stepListOpen} onClick={() => setStepListOpen((value) => !value)} className="flex min-h-11 min-w-0 flex-1 items-center truncate text-left text-body font-semibold text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
                <span className="truncate">{counter} · {t(STEP_KEY[current])}</span>
              </button>
            ) : (
              <span className="min-w-0 flex-1 truncate text-body font-semibold text-primary">{title}</span>
            )}
            <button type="button" aria-label={t("onboarding.close")} title={t("onboarding.leaveHint")} onClick={dismiss} className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[8px] text-muted active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
              <X className="h-5 w-5" aria-hidden />
            </button>
          </div>
          {view === "guide" && !cover ? (
            <div className="h-0.5 bg-sunken" aria-hidden>
              <div className="h-full bg-accent" style={{ width: `${((guideIndex + 1) / GUIDE.length) * 100}%` }} />
            </div>
          ) : null}
        </header>
        {stepListOpen && !cover ? <div className="shrink-0 border-b border-border bg-sunken p-2">{stepList}</div> : null}
        <div ref={bodyRef} data-onboarding-body="" className="min-h-0 flex-1 overflow-y-auto scroll-pb-6 px-4 pb-6 pt-4">
          {stateNotice}
          {heading}
          <div className={below}>{content}</div>
        </div>
        <TelemetryNoticeSlot />
        {footerButtons ? (
          <footer className="flex shrink-0 flex-wrap gap-2 border-t border-border bg-raised px-4 pb-[calc(10px+env(safe-area-inset-bottom))] pt-2.5">
            {footerButtons}
          </footer>
        ) : null}
      </div>
    );
  }

  return (
    <div className={`fixed inset-0 ${Z.modal} flex items-center justify-center bg-black/40 p-12`} onMouseDown={(event) => { if (event.target === event.currentTarget) dismiss(); }}>
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        data-onboarding-dialog={view}
        data-onboarding-current={cover ? "welcome" : view === "guide" ? current : undefined}
        data-settings-scroller={cover || (view === "guide" && current === "engines") ? "" : undefined}
        data-onboarding-marker={markerStatus}
        className={`flex ${checkTall ? "h-[820px]" : "h-[640px]"} max-h-[calc(100vh-96px)] w-[920px] max-w-full flex-col overflow-hidden rounded-[12px] border border-border bg-card shadow-2 outline-none`}
      >
        <header className="flex h-[52px] shrink-0 items-center gap-2 border-b border-border bg-raised px-4">
          <DelegatusMark size={24} />
          <span className="min-w-0 flex-1 truncate text-title font-bold text-primary">{title}</span>
          {view === "guide" ? (
            <button type="button" title={t("onboarding.leaveHint")} onClick={dismiss} className="inline-flex h-8 shrink-0 items-center rounded-[8px] px-2.5 text-ui font-semibold text-secondary hover:bg-sunken hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
              {t("onboarding.leave")}
            </button>
          ) : null}
          <button type="button" aria-label={t("onboarding.close")} onClick={dismiss} className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px] text-muted hover:bg-sunken hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
            <X className="h-4 w-4" aria-hidden />
          </button>
        </header>
        <div className="flex min-h-0 flex-1">
          {view === "guide" && !cover ? <div className="w-[200px] shrink-0 overflow-y-auto border-r border-border bg-sunken p-2">{stepList}</div> : null}
          {/* scroll-pb-6: what a step scrolls into view keeps the body's own
            breathing room above the fixed footer, rather than ending flush. */}
          <div ref={bodyRef} data-onboarding-body="" className={`min-h-0 min-w-0 flex-1 overflow-y-auto scroll-pb-6 bg-card p-6 ${cover ? "flex flex-col" : ""}`}>
            {stateNotice}
            {heading}
            {/* The cover stands in the middle of the window's height. */}
            <div className={cover ? "my-auto" : below}>{content}</div>
          </div>
        </div>
        {/* The install notice, while it is undismissed: drawn here, it leaves the footer's buttons whole. */}
        <TelemetryNoticeSlot />
        {footerButtons ? (
          <footer className="flex h-[60px] shrink-0 items-center justify-end gap-2 border-t border-border bg-raised px-4">
            {/* Between 640 and 860 px the orchestrator step needs the row for its buttons. */}
            <span className={`min-w-0 flex-1 text-label font-semibold text-muted tabular-nums ${current === "orchestrator" ? "max-[859px]:hidden" : ""}`}>{counter}</span>
            {footerButtons}
          </footer>
        ) : null}
      </div>
    </div>
  );
}

/** Mounted once in the Viewer: opens by itself on a first run and from the menus. */
export function OnboardingHost({ projects, currentProject, onCreateProject }: {
  projects?: readonly GuideProject[];
  currentProject?: string | null;
  onCreateProject?: (name: string, root: string | null, options?: CreateProjectRequestOptions) => Promise<CreateProjectOutcome>;
}) {
  const { mode, step, opening, marker, markerStatus, legacyState, selfOpened, hostPlatform, checkMinutes, close } = useOnboarding();
  if (!mode) return null;
  return (
    <OnboardingDialog
      key={`${mode}:${opening}`}
      mode={mode}
      initialStep={step}
      marker={marker}
      markerStatus={markerStatus}
      legacyState={legacyState}
      selfOpened={selfOpened}
      hostPlatform={hostPlatform}
      onClose={close}
      projects={projects}
      currentProject={currentProject}
      checkMinutes={checkMinutes ?? DEFAULT_CHECK_MINUTES}
      onCreateProject={onCreateProject}
    />
  );
}
