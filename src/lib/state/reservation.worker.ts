import { parentPort } from "node:worker_threads";
import { statePath } from "@/lib/configDir";
import { reserveOnThread } from "./workerSlots";
import type { Reservation } from "./reservation";

parentPort?.on("message", async ({ file, id, request, cancelled }: Reservation) => {
  if (file !== statePath("state.sqlite")) throw new Error("reservation state directory mismatch");
  const decision = await reserveOnThread(request, cancelled);
  parentPort!.postMessage({ id, decision });
});
parentPort?.postMessage("ready");
