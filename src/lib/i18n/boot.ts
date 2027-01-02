/*
 * The texts the page needs before its language has arrived: the labels of the
 * boot shell and the notice for a part that failed to load. Both languages are
 * in the first download, so keep this list to exactly those. `en.ts` and
 * `uk.ts` spread it, which keeps every key defined once.
 */
export const bootEn = {
  "load.workerFailure": "The MCP task worker could not start. Reinstall Delegatus.",
  "rail.overview": "Overview",
  "overview.inProgress": "In progress",
  "overview.needs": "Needs you",
  "legatus.rail.row": "Legatus",
  "nav.overview": "Overview",
  "dash.loadingBoard": "Loading the board…",
  "mobile2.board.orchestrator": "Orchestrator",
  "mobile2.board.working": "Working",
  "orchPanel.title": "Orchestrator",
  "kanban.status.inbox": "Inbox",
  "kanban.status.assigned": "In progress",
  "kanban.status.blocked": "Waiting",
  "kanban.status.done": "Done",
  "catalog.retry": "Retry",
  "selfUpdate.reconnect.reload": "Reload",
  "load.failed": "This part of the page did not load",
  "load.failedBody": "Check the connection, then try again.",
  "load.outdated": "Delegatus was updated while this page was open. Reload the page to continue.",
};

export const bootUk: Record<keyof typeof bootEn, string> = {
  "load.workerFailure": "Не вдалося запустити обробник завдань MCP. Перевстановіть Delegatus.",
  "rail.overview": "Огляд",
  "overview.inProgress": "У роботі",
  "overview.needs": "Потрібні ви",
  "legatus.rail.row": "Легат",
  "nav.overview": "Огляд",
  "dash.loadingBoard": "Завантаження дошки…",
  "mobile2.board.orchestrator": "Оркестратор",
  "mobile2.board.working": "У роботі",
  "orchPanel.title": "Оркестратор",
  "kanban.status.inbox": "Вхідні",
  "kanban.status.assigned": "У роботі",
  "kanban.status.blocked": "Очікують",
  "kanban.status.done": "Готові",
  "catalog.retry": "Спробувати ще",
  "selfUpdate.reconnect.reload": "Перезавантажити",
  "load.failed": "Ця частина сторінки не завантажилася",
  "load.failedBody": "Перевірте з’єднання та спробуйте ще раз.",
  "load.outdated": "Delegatus оновився, поки сторінка була відкрита. Перезавантажте її, щоб продовжити.",
};
