import { AsyncLocalStorage } from "node:async_hooks";

/** Request-local restriction carried to asynchronous write admission. No cache
 * of authority lives here: the callback reads the current durable grant. */
const execution = new AsyncLocalStorage<{ assert: (project?: string) => void; uploader: string }>();
export function hasWorkspaceExecution(): boolean { return execution.getStore() !== undefined; }
export function assertWorkspaceExecution(project?: string): void { execution.getStore()?.assert(project); }
/** The only upload owner whose stored images a restricted call may attach, or
 * null when the call carries no restriction. */
export function workspaceExecutionUploader(): string | null { return execution.getStore()?.uploader ?? null; }
export function runWithWorkspaceExecution<T>(assert: (project?: string) => void, uploader: string, run: () => T): T {
  return execution.run({ assert, uploader }, run);
}
