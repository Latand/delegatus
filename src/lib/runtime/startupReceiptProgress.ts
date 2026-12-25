import { stat } from "node:fs/promises";
import type { RegistryFile } from "@/lib/agent/registry";
import { statePath } from "@/lib/configDir";
import type { RuntimeHostClient } from "./client";

async function fileVersion(file: string): Promise<string | null> {
  try {
    const s = await stat(file, { bigint: true });
    return s.isFile() ? `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` : null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : null;
  }
}

/** Owned by one startup controller until drain. Only an already durable
 * failure confirmed by the journal can finish a row here. A positive proof
 * still goes through the normal projection and acknowledgement path.
 * A journal write invalidates status, even for an unrelated session. Keep
 * recipient evidence separately so it needn't scan an unchanged transcript. */
export class StartupReceiptProgress {
  private readonly finished = new Map<string, { recipient: string; version: string }>();

  async page(client: RuntimeHostClient) {
    const witness = await client.startupSessionEvidence?.([]).catch(() => null);
    if (!witness?.generation || !witness.version) return;
    const { generation, version } = witness;
    return async (snapshot: RegistryFile, id: string, operationId: string) => {
      const owner = snapshot.deliveryOperationOwners[operationId];
      const held = snapshot.heldDeliveries[id];
      if (!held || held.state !== "failed" || held.command.operationId !== operationId
        || owner?.deliveryId !== id || owner.terminalState !== "failed" || !owner.settledAt
        || owner.conversationId !== held.conversationId) return;
      const conversation = snapshot.conversations[owner.conversationId];
      const target = conversation?.generations.find(row => row.id === (owner.targetGenerationId ?? held.generationId));
      if (!target || (conversation.engine !== "claude" && conversation.engine !== "codex")) return;
      const transcript = await fileVersion(target.path);
      const ledger = conversation.engine === "claude"
        ? await fileVersion(statePath("claude-delivery-ledger", encodeURIComponent(target.id) + ".jsonl")) : "";
      if (transcript === null || ledger === null) return;
      const recipient = JSON.stringify([generation, id, owner.conversationId, owner.command.kind,
        owner.requestDigest, owner.contentDigest, owner.evidenceImageCount, owner.batchId, owner.settledAt, owner.terminalReason,
        held.error, conversation.engine, target.id, target.path, transcript, ledger]);
      const prior = this.finished.get(operationId);
      const sameRecipient = prior?.recipient === recipient;
      return {
        sameRecipient,
        complete: sameRecipient && prior.version === version,
        finish: (codexAbsent: boolean) => {
          if (conversation.engine === "codex" && !sameRecipient && !codexAbsent) return;
          this.finished.set(operationId, { recipient, version });
          if (this.finished.size > 4096) this.finished.delete(this.finished.keys().next().value!);
        },
      };
    };
  }
}
