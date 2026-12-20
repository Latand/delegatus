import { NextRequest } from "next/server";
import { conversationHostPOST } from "@/app/api/conversation-host/handlers";
import { POST as relayPOST } from "@/app/api/orchestrator/message/route";
import { internalServiceHeaders } from "@/lib/agent/operatorAuthority";
import { withNativeRelayHandoff } from "./nativeRelayHandoff";

export const sender = "conversation_legatus_channel";
const project = "channel-project";

export async function legatusSend(recipient: string, key: string, message: string, route: "direct" | "urgent" | "ordinary") {
  const direct = route === "direct";
  const pathname = direct ? "/api/conversation-host" : "/api/orchestrator/message";
  const body = { conversationId: recipient, clientMessageId: key, text: message,
    ...(direct ? {} : { project, urgent: route === "urgent" }) };
  const response = await withNativeRelayHandoff<Response>(body, () => sender, headers => {
    const req = new NextRequest(`http://localhost${pathname}`, { method: "POST",
      headers: { host: "localhost", ...internalServiceHeaders("mcp"), ...headers }, body: JSON.stringify(body) });
    return direct ? conversationHostPOST(req) : relayPOST(req);
  });
  const result = await response.json();
  if (!response.ok || typeof result.operationId !== "string") throw new Error(JSON.stringify(result));
  return result.operationId as string;
}
