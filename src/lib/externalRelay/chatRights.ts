import { createHash } from "node:crypto";
import fs from "node:fs";
import { statePath } from "@/lib/configDir";
import type { ActionResolution } from "./actionOutcome";
import type { ExternalRelayRequest } from "./protocol";
import { RelayStoreBusy, withFileLockAsync, writeRelayFile } from "./store";
import type { ToolProjection } from "./toolLoop";

export const trustedRightsRule = "A listed direct change_chat_rights admits this trusted requester's explicit instruction, subject to live service checks. Only the owner can change trusted_access.";

type Args = Record<string, unknown>;

/** The unresolved call survives a new lease or process. Evidence belongs only
 * to the model that saw the read, and only for that particular unresolved call. */
export function chatRightsGuard(relayId: string, request: ExternalRelayRequest) {
  const reads = new Map<string, { file: string; pending: string }>();
  const seen = new Map<string, string>();
  function target(args: Args) {
    return args.target_user_id ?? request.input.conversation.find(row => row.id === args.target_message_id)?.author.key ?? args.target_message_id;
  }
  function fileFor(subject: unknown) {
    const key = createHash("sha256").update(JSON.stringify([relayId, request.target_id, request.chat?.key, subject])).digest("hex");
    return statePath(`external-relay/chat-rights/${key}.json`);
  }
  function pendingCall(file: string): string | undefined {
    if (!fs.existsSync(file)) return;
    const id: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof id !== "string" || !id) throw new Error("invalid pending rights change");
    return id;
  }
  async function read(args: Args, callId: string, send: () => Promise<ActionResolution>) {
    const subject = args.scope === "member" ? target(args) : args.scope === "chat_defaults" ? "chat_defaults" : null;
    if (!subject) return send();
    const file = fileFor(subject);
    // A read begun before or during a change cannot resolve it.
    const pending = await withFileLockAsync(file, () => pendingCall(file), Date.now()).catch(error => {
      if (!(error instanceof RelayStoreBusy)) throw error;
    });
    const result = await send();
    if (pending && result.result?.effect === "read" && !result.result.replayed) reads.set(callId, { file, pending });
    return result;
  }
  function presented(row: ToolProjection, callId: string) {
    const read = reads.get(callId);
    if (!read || row.status !== "ok" || row.truncated || !row.arguments) return;
    let data;
    try { data = JSON.parse(row.output); } catch { return; }
    if (data?.status !== "ok" || data.scope !== row.arguments.scope) return;
    if (data.scope === "member") {
      const expected = target(row.arguments);
      if (!data.member?.status || !data.member.user_id || (expected !== row.arguments.target_message_id && data.member.user_id !== expected)) return;
    } else if (!data.chat_defaults || typeof data.chat_defaults !== "object" || Array.isArray(data.chat_defaults)) return;
    seen.set(read.file, read.pending);
  }
  async function change(args: Args, callId: string, recovering: boolean, send: () => Promise<ActionResolution>): Promise<ActionResolution> {
    // The service exposes no read for trusted_access. An uncertain toggle
    // must never be repeated on the strength of a chat permissions read.
    const subject = args.action === "set_chat_defaults" ? "chat_defaults"
      : args.action === "trusted_access" ? ["trusted_access", args.enabled] : target(args);
    const file = fileFor(subject);
    const blocked = { result: null, code: "rights_read_required",
      output: args.action === "trusted_access" ? "No change sent. The previous trusted_access outcome cannot be verified."
        : "No change sent. Read the member or chat defaults with get_chat_rights and check the result before requesting a repeat." };
    // Only this subject is locked. Competing writes fail immediately. A crash
    // after dispatch leaves the same marker as an unresolved receipt.
    let admitted = false;
    try {
      return await withFileLockAsync(file, async () => {
        admitted = true;
        const pending = pendingCall(file);
        if (pending && !(recovering && pending === callId) && seen.get(file) !== pending) return blocked;
        writeRelayFile(file, callId);
        const result = await send();
        const raw = result.result;
        if (!result.unknown && (raw?.status !== "denied" || raw.code === "not_permitted" && raw.reason_code))
          fs.unlinkSync(file);
        return result;
      }, Date.now());
    } catch (error) {
      if (!admitted && error instanceof RelayStoreBusy) return blocked;
      throw error;
    }
  }
  return { read, change, presented };
}
