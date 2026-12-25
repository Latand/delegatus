import { AsyncLocalStorage } from "node:async_hooks";
import { currentLegatusExecution } from "@/lib/orchestrator/legatusExecution";

/** What a restricted caller's stored images are held to: the projects it can
 * reach, and the upload owner whose own uploads it may use wherever they are. */
export interface ImageReach {
  uploader: string;
  allows: (project: string) => boolean;
}

/** Request-local restriction carried to asynchronous write admission. No cache
 * of authority lives here: the callback reads the current durable grant. */
const execution = new AsyncLocalStorage<{ assert: (project?: string) => void; images: ImageReach }>();
export function hasWorkspaceExecution(): boolean { return execution.getStore() !== undefined; }
/** Rechecks what this call acts on: Legatus's live grant, then a member's reach. */
export function assertWorkspaceExecution(project?: string): void {
  currentLegatusExecution()?.assert(project);
  execution.getStore()?.assert(project);
}
/** The stored images a restricted call may attach, or null when the call carries
 * no restriction. */
export function workspaceExecutionImages(): ImageReach | null { return execution.getStore()?.images ?? null; }
export function runWithWorkspaceExecution<T>(assert: (project?: string) => void, images: ImageReach, run: () => T): T {
  return execution.run({ assert, images }, run);
}
