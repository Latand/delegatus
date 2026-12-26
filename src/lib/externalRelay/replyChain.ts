import type { ExternalRelayRequest } from "./protocol";

/** The triggering instruction and up to eleven explicit ancestors. A missing
 * parent may still have a server-side publication receipt. */
export function ownerReplyChain(request: ExternalRelayRequest, ownerMessageId: string): ReadonlySet<string> {
  const byId = new Map(request.input.conversation.map(message => [message.id, message]));
  const retained = new Set<string>();
  let id: string | null = ownerMessageId;
  while (id && retained.size < 12 && !retained.has(id)) {
    retained.add(id);
    id = byId.get(id)?.reply_to ?? null;
  }
  return retained;
}
