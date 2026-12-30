import type { MessageKey, TFunction } from "@/lib/i18n/core";
import { seatRole, type FrameRole } from "@/lib/roleFrames";

/*
 * The words a seat's surfaces use for whoever holds the seat
 * (docs/design/legatus/build-plan.md, slice 14a). A project's seat is its
 * orchestrator; Legatus's seat is Legatus. Each string below that names the
 * orchestrator has a Legatus form: the same label with Legatus's name, chosen
 * by the seat's project (`seatRole`). A surface that does not know the project
 * keeps the orchestrator's words.
 */

/** Strings whose Legatus form is its own entry, `legatus.form.<key>`. */
export const SEAT_WORDS_WITH_FORMS = [
  "composer.askInParallelHint",
  "composer.parallelIdleHint",
  "composer.parallelSentDirectly",
  "composer.placeholderOrchestrator",
  "dash.emptyStartHere",
  "deputy.chipAria",
  "deputy.participant",
  "deputy.resumesAria",
  "deputy.twin",
  "kanban.seatResize",
  "kanban.seatResizeWidth",
  "mobile2.board.tellOrchestrator",
  "mobile2.board.tellOrchestratorLabel",
  "mobile2.chat.menuSeat",
  "mobile2.kanban.tellOrchestrator",
  "mobile2.seat.create",
  "mobile2.seat.createDock",
  "mobile2.seat.editMandateHint",
  "mobile2.seat.none",
  "mobile2.seat.openAria",
  "needs.ask.decision",
  "orchMobile.controlsAria",
  "orchMobile.rowCreateAria",
  "orchMobile.rowStatusAria",
  "orchPanel.close",
  "orchPanel.confirm",
  "orchPanel.creating",
  "orchPanel.draftHintVacated",
  "orchPanel.draftTitle",
  "orchPanel.errorTitle",
  "orchPanel.errorUnknownHint",
  "orchPanel.failureHostUnavailable",
  "orchPanel.failureLaunchTimeout",
  "orchPanel.incumbentAria",
  "orchPanel.loading",
  "orchPanel.mandateStaleTitle",
  "orchPanel.predecessor",
  "orchPanel.previousSeats",
  "orchPanel.previousSeatsAria",
  "orchPanel.railAria",
  "orchPanel.resize",
  "orchPanel.resolvingHint",
  "orchPanel.resumable",
  "orchPanel.rotateConfirm",
  "orchPanel.rotateErrorHint",
  "orchPanel.rotateHeading",
  "orchPanel.rotateTitle",
  "orchPanel.rotateVacated",
  "orchPanel.rotationDead",
  "orchPanel.seatCollapse",
  "orchPanel.seatExpand",
  "orchPanel.seatNotesOnly",
  "orchPanel.seatResizeWidth",
  "orchPanel.seatReturn",
  "orchPanel.seatReturnAria",
  "orchPanel.seatUntitled",
  "orchPanel.stalled",
  "orchPanel.telegramCheck",
  "orchPanel.telegramRestart",
  "orchPanel.telegramSignIn",
  "orchPanel.toggleAria",
  "orchPanel.unavailable",
  "orchPanel.unavailableHint",
  "reportLog.empty",
  "reportLog.off",
  "reportLog.regionAria",
  "resources.hostSeat",
  "resources.hostSeatTick",
  "retiredOrchestrator.open",
  "retiredOrchestrator.sendBlocked",
  "retiredOrchestrator.title",
  "retiredOrchestrator.unavailable",
  "seatTick.autoRotate.about",
  "seatTick.autoRotate.lastFailed",
  "seatTick.autoRotate.windowUnknown",
  "seatTick.autonomy.about",
  "seatTick.autonomy.wakesToo",
  "seatTick.head",
  "seatTick.instruction.notesChangedError",
  "seatTick.instruction.notesHead",
  "seatTick.promptHead",
  "seatTick.rowLabel",
  "seatTick.sentence.staleChecksOff",
  "seatTick.sheetTitle",
  "seatTick.status.checksOff",
  "seatTick.switch.aria",
  "seatTick.switch.reason.off",
  "seatTick.turbo.dialog.next",
  "seatTick.wakesHead",
  "status.awaitingDecision",
] as const satisfies readonly MessageKey[];

type SeatWordWithForm = (typeof SEAT_WORDS_WITH_FORMS)[number];

const FORMS = Object.fromEntries(
  SEAT_WORDS_WITH_FORMS.map((key) => [key, `legatus.form.${key}` satisfies `legatus.form.${SeatWordWithForm}`]),
) as Record<SeatWordWithForm, `legatus.form.${SeatWordWithForm}`>;

/** Strings Legatus already has the words for: its name, and what it is. */
const REUSED = {
  "dash.menu.seat": "legatus.title",
  "mobile2.board.orchestrator": "legatus.title",
  "mobile2.seat.sheetTitle": "legatus.title",
  "mobile2.seat.title": "legatus.title",
  "orchMobile.sheetAria": "legatus.title",
  "orchPanel.intro": "legatus.notStarted.body",
  "orchPanel.regionAria": "legatus.title",
  "orchPanel.title": "legatus.title",
  "render.senderRoleOrchestrator": "legatus.title",
  "roleCopy.orchestrator.name": "legatus.title",
  "selfUpdate.auto.block.seat": "legatus.title",
  "selfUpdate.auto.block.seatUnnamed": "legatus.title",
  "seatTick.instruction.seat": "legatus.title",
  "secretRequest.role.orchestrator": "legatus.title",
} as const satisfies Partial<Record<MessageKey, MessageKey>>;

const LEGATUS_KEYS: Readonly<Partial<Record<MessageKey, MessageKey>>> = { ...FORMS, ...REUSED };

/** The key a conversation drawn in `role` reads `key` under: a feed knows its conversation's role (`ConversationRoleScope`). */
export function roleKey(role: FrameRole | null, key: MessageKey): MessageKey {
  return role === "legatus" ? LEGATUS_KEYS[key] ?? key : key;
}

/** The key a surface of `project`'s seat reads `key` under. */
export function seatKey(project: string | null | undefined, key: MessageKey): MessageKey {
  return roleKey(seatRole(project), key);
}

/** `t` for the surfaces of `project`'s seat: every seat word it is asked for reads in that seat's form. */
export function seatTranslator(t: TFunction, project: string | null | undefined): TFunction {
  return seatRole(project) === "legatus" ? (key, params) => t(seatKey(project, key), params) : t;
}
