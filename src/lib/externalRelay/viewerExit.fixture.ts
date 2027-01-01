/** A Viewer process as the launcher stops it: an HTTP server whose page holds an
 * event stream, Next's production SIGTERM cleanup, the exit bound installed at
 * startup and, once the controllers run, the relay's exit release.
 * Arguments: `startup` or `controllers`, then the test relay's origin to pair. */
import http from "node:http";
import { installViewerExitBound } from "@/lib/viewerExitBound";

const server = http.createServer((_req, res) => {
  res.on("error", () => {});
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write("data: open\n\n");
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
// `next start`: stop listening, wait for every open connection, then exit.
process.on("SIGTERM", () => { server.close(() => process.exit(143)); });
installViewerExitBound();
if (process.argv[2] === "controllers") {
  const poller = await import("./poller");
  if (process.argv[3]) {
    const { newTargetSettings, updateRelayStore } = await import("./store");
    const relay = (await import("./clone.fixture")).clonePairing(process.argv[3]);
    relay.targets = [{ ...newTargetSettings({ target_id: "first", name: "First", answered_by: "install", fallback: "service" }),
      enabled: true, engine: "codex", model: "fixture" }];
    updateRelayStore(store => ({ ...store, relays: [relay] }));
  }
  poller.installExternalRelayExitRelease();
  poller.ensureExternalRelayPollers();
}
console.log(JSON.stringify({ port: (server.address() as { port: number }).port }));
