import { exitWhenViewerOwnershipEnds } from "./viewerWorkerLifecycle";

exitWhenViewerOwnershipEnds();

const { startViewerMaintenance } = await import("./maintenance/viewer");

await startViewerMaintenance();

// Controller timers are deliberately unref'ed in the Viewer process. This
// sidecar owns the maintenance timers, so it keeps one lightweight reference
// until its container generation exits.
setInterval(() => undefined, 60_000);
