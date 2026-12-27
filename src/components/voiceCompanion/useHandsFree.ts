import { useState } from "react";
import type { CompanionStore } from "@/hooks/useVoiceCompanion";
import type { CompanionState } from "@/lib/voiceCompanion/reducer";

/** Only a server event changes the badge, even when the tap's reply is lost. */
export function useHandsFree(store: CompanionStore, state: CompanionState) {
  const [failed, setFailed] = useState<{ generation: number; enabled: boolean } | null>(null);
  const [pending, setPending] = useState(false);
  const toggle = async () => {
    setFailed(null);
    setPending(true);
    try {
      await store.command({ type: "hands-free", enabled: !state.handsFree });
      await store.refresh();
    } catch {
      setFailed({ generation: state.generation, enabled: state.handsFree });
    } finally { setPending(false); }
  };
  return { toggle, pending: pending || state.phase === "reconnecting",
    failed: failed?.generation === state.generation && failed.enabled === state.handsFree };
}
