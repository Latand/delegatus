import { NextRequest } from "next/server";
import type { BoardTask } from "@/lib/tasks/types";
import type { PrototypeWorld } from "@/lib/prototypeReview/world";

export const TASK_ID = "draft-task";
export const PROJECT = "draft-project";
export const AT = Date.UTC(2026, 0, 15);
export const SOURCE = { conversationId: "conversation_publisher" };

export function draftTask(overrides: Partial<BoardTask> = {}): BoardTask {
  const at = new Date(AT).toISOString();
  return { id: TASK_ID, project: PROJECT, status: "inbox", placement: "unplaced", text: "Review layout",
    assignments: [], sources: [], createdAt: at, updatedAt: at, ...overrides };
}

export function draftWorld(overrides: Partial<PrototypeWorld> = {}): PrototypeWorld {
  return { caller: () => ({ ...SOURCE, project: PROJECT }), stage: () => null,
    pipeline: () => { throw new Error("a draft must not inspect critic history"); },
    orchestrator: () => "conversation_seat", ...overrides };
}

export function draftRequest(url: string, method = "GET", headers: HeadersInit = {}, body?: unknown) {
  const held = new Headers(headers);
  if (!held.has("host")) held.set("host", "localhost");
  if (body !== undefined) held.set("content-type", "application/json");
  return new NextRequest(new URL(url, "http://localhost"), { method, headers: held,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
