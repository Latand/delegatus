/** How long the Viewer's own SIGTERM handlers may take. Next waits in
    `server.close()` for every open connection, and each page holds an event
    stream that never ends, so that wait has no end of its own. It is the time
    the launcher gives a Viewer with nothing to drain. */
export const VIEWER_EXIT_GRACE_MS = 2_000;

type ExitTarget = Pick<NodeJS.Process, "on" | "removeListener" | "listenerCount" | "exit">;
const host = globalThis as typeof globalThis & { __llvViewerExitBound?: true };

/** Ends the process `graceMs` after SIGTERM reaches it, whatever connections
    are still open. Installed first in the Viewer's startup, so a stop during
    startup is bounded too. Once the controllers start,
    `installExternalRelayExitRelease` takes this listener over with Next's and
    calls both after its drain: the relay keeps the launcher's long grace, and
    only the exit that follows is short. Returns the undo (tests). */
export function installViewerExitBound(target: ExitTarget = process, graceMs = VIEWER_EXIT_GRACE_MS): () => void {
  if (host.__llvViewerExitBound) return () => {};
  host.__llvViewerExitBound = true;
  // Our listener replaces the default termination, so with no other handler
  // there is nothing to wait for.
  const alone = target.listenerCount("SIGTERM") === 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onSignal = () => {
    if (alone) { target.exit(143); return; }
    timer ??= setTimeout(() => target.exit(143), graceMs);
  };
  target.on("SIGTERM", onSignal);
  return () => {
    clearTimeout(timer);
    target.removeListener("SIGTERM", onSignal);
    delete host.__llvViewerExitBound;
  };
}
