/** The reason a request carries on a `busy` decline caused by an update drain. */
export const UPDATE_BUSY_DETAIL = "install update in progress";
/** The reason a request carries on a `busy` decline while no Viewer serves it,
    outside an update drain (a restart or a crash recovery). */
export const RESTART_BUSY_DETAIL = "install restarting";
/** A request that meets a stopping or absent Viewer names the drain when one is held. */
export const releaseBusyDetail = (drainHeld: boolean): string =>
  drainHeld ? UPDATE_BUSY_DETAIL : RESTART_BUSY_DETAIL;
