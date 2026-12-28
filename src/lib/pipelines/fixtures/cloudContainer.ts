/** A hosted task and its container, as the provider behaves (#4797): the real
 * hosted client talks to a scripted socket, `command/exec` runs in a local Git
 * checkout standing in for the container, and the thread record holds the
 * agent's edits only as `commandExecution` items. */
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import type WebSocket from "ws";
import { createHostedCloudStageClient } from "../cloudHostedClient";

/** A constructed all-zero thread id in the provider's shape. */
export const CONTAINER_TASK = [8, 4, 4, 4, 12].map(length => "0".repeat(length)).join("-");
const TURN = "turn-fixture", MODEL = "gpt-6.1-sol";
export const PASS_MESSAGE = 'All checked.\n\n```json\n{"status":"pass","findings":[]}\n```';
const EDIT = "printf 'after\\n' > existing.txt && printf 'created\\n' > new.txt";

export type ContainerState = {
  status: "inProgress" | "completed" | "failed" | "interrupted";
  offline: boolean;
  /** The socket drops while an export command is in flight. */
  dropCommands: boolean;
  /** A container command runs into the provider's own deadline. */
  timeoutCommands: boolean;
  /** The provider answers every command with its own RPC refusal. */
  refuseCommands: boolean;
  /** The thread record stops answering its item list. */
  dropItems: boolean;
  message: string;
  /** What the next turn reads answer, in order; `status` answers the rest. */
  statuses?: ContainerState["status"][];
  /** Runs once, after the next export was requested and before it is answered. */
  duringExport?: () => Promise<void>;
};

export function hostedContainer(directory: string, initial: Partial<ContainerState> = {}, edit = EDIT) {
  const state: ContainerState = { status: "completed", offline: false, dropCommands: false, timeoutCommands: false, refuseCommands: false, dropItems: false, message: PASS_MESSAGE, ...initial };
  const calls = { exports: 0, polls: 0, commands: 0 };
  /* Each refusal carries its own request number, as the provider's do. */
  let refusals = 0;
  const environment = { environmentId: "ccarenv_fixture", environmentConfigId: null, cwd: directory };
  const answer = async (method: string, params: Record<string, unknown>) => {
    if (method === "thread/read") return { model: MODEL, thread: { id: CONTAINER_TASK, ephemeral: false, environments: [environment] } };
    if (method === "thread/turns/list") {
      calls.polls++;
      const status = state.statuses?.shift() ?? state.status;
      return { data: [{ id: TURN, model: MODEL, status,
        ...(status === "failed" ? { error: { message: "Provider failure" } } : {}) }], nextCursor: null };
    }
    if (method === "thread/items/list") {
      return { data: [{ turnId: TURN, item: { type: "commandExecution", command: edit, status: "completed" } },
        { turnId: TURN, item: { type: "agentMessage", text: state.message } }], nextCursor: null };
    }
    if (method === "command/exec") {
      calls.commands++;
      const script = (params.command as string[])[2]!;
      if (script.includes("intent-to-add")) {
        const during = state.duringExport;
        delete state.duringExport;
        await during?.();
      }
      if (state.timeoutCommands && script.includes("intent-to-add")) return { exitCode: 124, stdout: "", stderr: "" };
      const run = spawnSync("sh", ["-c", script], { cwd: directory, encoding: "utf8" });
      return { exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
    }
    return {};
  };
  class Socket extends EventEmitter {
    readyState = 1;
    send(value: string, done?: (error?: Error) => void) {
      const frame = JSON.parse(value) as { id?: number; method: string; params?: Record<string, unknown> };
      done?.();
      if (frame.id === undefined) return;
      const script = frame.method === "command/exec" ? (frame.params!.command as string[])[2]! : "";
      // Counted as requested, whether or not the container answers.
      if (script.includes("intent-to-add")) calls.exports++;
      queueMicrotask(async () => {
        if (script.includes("python3") && state.dropCommands || frame.method === "thread/items/list" && state.dropItems) { this.terminate(); return; }
        const reply = frame.method === "command/exec" && state.offline
          ? { error: { code: -32602, message: "environment registry connect returned 409 Conflict: environment_offline" } }
          : frame.method === "command/exec" && state.refuseCommands
            ? { error: { code: -32603, message: `fixture refusal of the ${script.includes("intent-to-add") ? "export" : "head check"}, request ${++refusals}` } }
            : { result: await answer(frame.method, frame.params ?? {}) };
        this.emit("message", Buffer.from(JSON.stringify({ id: frame.id, ...reply })));
      });
    }
    terminate() { this.readyState = 3; this.emit("close"); }
  }
  const hosted = createHostedCloudStageClient({
    authenticate: async () => ({ token: "fixture-auth", account: "fixture-routing" }),
    socket: () => new Socket() as unknown as WebSocket,
    fetch: async () => { throw new Error("a submitted task needs no catalog read"); },
    uuid: () => "command-fixture",
  });
  return {
    state, calls,
    reads: { poll: hosted.poll, readFinalMessage: hosted.readFinalMessage, readDiff: hosted.readDiff },
    /** The agent edits through the shell, as the live tasks did. */
    agentEdits() {
      const run = spawnSync("sh", ["-c", edit], { cwd: directory, encoding: "utf8" });
      if (run.status !== 0) throw new Error(run.stderr);
    },
    receipt: { taskId: CONTAINER_TASK, taskUrl: `codex://threads/${CONTAINER_TASK}?hostId=durable`,
      thread: { threadId: CONTAINER_TASK, turnId: TURN, hosted: { environmentId: environment.environmentId, cwd: directory, model: MODEL } } },
  };
}
