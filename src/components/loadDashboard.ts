import { MOBILE_LAYOUT_QUERY } from "@/lib/attention/eligibility";

/**
 * The dashboard downloads in parallel with the first links. Importing Viewer
 * directly also compiles and runs its whole dependency tree in one browser
 * task. On a phone, start its larger subtrees in separate tasks. Each import
 * reuses the modules the previous ones started. Webpack's eager mode keeps
 * them in this download, so a yield never costs another network round trip.
 */
export async function loadDashboard() {
  if (typeof window !== "undefined" && window.matchMedia?.(MOBILE_LAYOUT_QUERY).matches) {
    for (const start of [
      () => import(/* webpackMode: "eager" */ "./mobile/MobileShell"),
      () => import(/* webpackMode: "eager" */ "./newAgent/FacesForm"),
      () => import(/* webpackMode: "eager" */ "./kanban/KanbanDrafts"),
      () => import(/* webpackMode: "eager" */ "./orchestrator/SeatSettings"),
      () => import(/* webpackMode: "eager" */ "./orchestrator/OrchestratorPanel"),
      () => import(/* webpackMode: "eager" */ "./mobile/MobilePipelineScreen"),
      () => import(/* webpackMode: "eager" */ "./mobile/MobileTaskScreen"),
      () => import(/* webpackMode: "eager" */ "./kanban/KanbanBoard"),
      () => import(/* webpackMode: "eager" */ "./ProjectDashboard"),
      () => import(/* webpackMode: "eager" */ "./navigation/Sidebar"),
    ]) {
      await start();
      // Consecutive scheduler yields can still run before a single paint.
      // Let the frame finish before starting the next group.
      if (!document.hidden && typeof requestAnimationFrame === "function") {
        await new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
      }
    }
  }
  return (await import(/* webpackMode: "eager" */ "./Viewer")).Viewer;
}
