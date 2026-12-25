import { NextRequest } from "next/server";
import { LEGATUS_RESTORE, type LegatusStep } from "@/lib/orchestrator/legatusSubjects";

type Handler = (request: NextRequest, context: { params: Promise<Record<string, string>> }) => Response | Promise<Response>;
type RouteModule = Partial<Record<LegatusStep["method"], unknown>>;

/* The writers a Legatus change and its undo reach. Each is the route its own
   control calls, so the same validation and locks apply. */
const ROUTES: Record<string, () => Promise<RouteModule>> = {
  [LEGATUS_RESTORE]: () => import("./restore"),
  "/api/tasks/[id]": () => import("@/app/api/tasks/[id]/route"),
  "/api/pipelines/[id]": () => import("@/app/api/pipelines/[id]/route"),
  "/api/monitor/seat-tick/settings": () => import("@/app/api/monitor/seat-tick/settings/route"),
  "/api/roles": () => import("@/app/api/roles/route"),
  "/api/operator/worker-limit": () => import("@/app/api/operator/worker-limit/route"),
  "/api/operator/settings": () => import("@/app/api/operator/settings/route"),
  "/api/projects/settings": () => import("@/app/api/projects/settings/route"),
  "/api/projects/cloud-environments": () => import("@/app/api/projects/cloud-environments/route"),
  "/api/memory/settings": () => import("@/app/api/memory/settings/route"),
  "/api/spawn/policy": () => import("@/app/api/spawn/policy/route"),
  "/api/transcribe/backend": () => import("@/app/api/transcribe/backend/route"),
  "/api/tts/backend": () => import("@/app/api/tts/backend/route"),
  "/api/voice-companion/settings": () => import("@/app/api/voice-companion/settings/route"),
  "/api/self-update/auto": () => import("@/app/api/self-update/auto/route"),
  "/api/account-project-bindings": () => import("@/app/api/account-project-bindings/route"),
  "/api/accounts/inactive": () => import("@/app/api/accounts/inactive/route"),
  "/api/accounts/claude/active": () => import("@/app/api/accounts/claude/active/route"),
  "/api/accounts/codex/active": () => import("@/app/api/accounts/codex/active/route"),
  "/api/accounts/copilot": () => import("@/app/api/accounts/copilot/route"),
  "/api/accounts/codex/policy": () => import("@/app/api/accounts/codex/policy/route"),
  "/api/accounts/codex/spend-credits": () => import("@/app/api/accounts/codex/spend-credits/route"),
  "/api/accounts/codex/reset-credits": () => import("@/app/api/accounts/codex/reset-credits/route"),
};

/** A writer that refused, with its own words. */
export class LegatusStepError extends Error {
  constructor(message: string, readonly status: number, readonly body: Record<string, unknown>) { super(message); }
}

/** Sends one step to its writer in this process, as the caller of `request`. */
export async function runLegatusStep(request: NextRequest, step: LegatusStep): Promise<Record<string, unknown>> {
  const handler = (Object.hasOwn(ROUTES, step.route) ? await ROUTES[step.route]!() : {})[step.method] as Handler | undefined;
  if (typeof handler !== "function") throw new LegatusStepError("no such setting", 400, {});
  const url = new URL(step.route === LEGATUS_RESTORE ? request.nextUrl.pathname : step.route.replace(/\[(\w+)\]/g, (_, key: string) => encodeURIComponent(step.params?.[key] ?? "")), request.nextUrl.origin);
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  headers.set("content-type", "application/json");
  const response = await handler(new NextRequest(url, { method: step.method, headers, ...(step.body ? { body: JSON.stringify(step.body) } : {}) }),
    { params: Promise.resolve(step.params ?? {}) });
  const parsed: unknown = await response.json().catch(() => null);
  const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  if (!response.ok) {
    const words = [body.message, body.detail, body.error, body.code].find(value => typeof value === "string" && value);
    throw new LegatusStepError(typeof words === "string" ? words : `the setting was refused (${response.status})`, response.status, body);
  }
  return body;
}
