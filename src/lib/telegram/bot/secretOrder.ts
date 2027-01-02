import type { NextRequest } from "next/server";

import { internalServiceClaim } from "@/lib/agent/callerClaims";
import { hasOperatorToken, operatorBrowserRequest } from "@/lib/agent/operatorAuthority";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { relayCloneCapabilityIdentity } from "@/lib/externalRelay/routeGuard";

import { TelegramBotError } from "./errors";
import type { TelegramSecretOrder } from "./service";

type Request = Pick<NextRequest, "headers">;

/** Who may carry out an operator-ordered secret delivery. */
export interface SecretOrderSenderSources {
  /** For a request that presents a conversation capability: `operator` for the
      operator's own spawn capability, the conversation id of a current seat or
      of the operator's registered root session, null for anyone else. */
  capabilityIdentity(request: Request): string | null;
  /** A request without a capability: the operator's verified browser session
      or operator token, never a background service. */
  operatorRequest(request: Request): boolean;
}

const productionSources: SecretOrderSenderSources = {
  capabilityIdentity: relayCloneCapabilityIdentity,
  operatorRequest: (request) => operatorBrowserRequest(request)
    || (hasOperatorToken(request) && internalServiceClaim(request, { readOnly: true }).claim !== "valid"),
};

/** `operator`, a seat's conversation id, or null when the caller is neither:
    the same identity the relay clone tools accept, so a worker, a stage or a
    member-bound conversation is refused. */
export function secretOrderSender(request: Request, sources: SecretOrderSenderSources = productionSources): string | null {
  if (request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER)) return sources.capabilityIdentity(request);
  return sources.operatorRequest(request) ? "operator" : null;
}

/** The order an agent quoted in its call, bound to the sender the request
    proves. The service checks the quote itself again. */
export function readSecretOrder(request: Request, value: unknown, sources?: SecretOrderSenderSources): TelegramSecretOrder {
  const sentBy = secretOrderSender(request, sources);
  if (!sentBy) throw new TelegramBotError("secret_order_refused",
    "only the operator, the operator's own session or a project's current seat may send an operator-ordered secret");
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TelegramBotError("secret_order_refused", "operatorOrder needs {quote, via?}");
  const { quote, via } = value as { quote?: unknown; via?: unknown };
  if (via !== undefined && via !== "operator" && via !== "owner_relay")
    throw new TelegramBotError("secret_order_refused", "operatorOrder.via must be operator or owner_relay");
  return { quote: typeof quote === "string" ? quote : "", via: via ?? "operator", sentBy };
}
