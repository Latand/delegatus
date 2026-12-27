import { useState } from "react";
import { useLocale } from "@/lib/i18n";
import type { CompanionStore } from "@/hooks/useVoiceCompanion";
import type { CompanionState } from "@/lib/voiceCompanion/reducer";

/** Only a server event changes the badge, even when the tap's reply is lost. */
export function useHandsFree(store: CompanionStore, state: CompanionState) {
  const { t } = useLocale();
  const [failed, setFailed] = useState<{ generation: number; enabled: boolean } | null>(null);
  const [pending, setPending] = useState(false);
  const toggle = async () => {
    setFailed(null);
    setPending(true);
    try {
      await store.command({ type: "hands-free", enabled: !state.handsFree });
    } catch {
      setFailed({ generation: state.generation, enabled: state.handsFree });
    } finally { setPending(false); }
  };
  const error = failed?.generation === state.generation && failed.enabled === state.handsFree
    ? t(state.handsFree ? "voiceCompanion.handsFree.disableFailed" : "voiceCompanion.handsFree.enableFailed") : null;
  const action = t(state.handsFree ? "voiceCompanion.handsFree.disable" : "voiceCompanion.handsFree.enable");
  const label = error ? `${error} ${t("voiceCompanion.handsFree.retry")}` : action;
  return { toggle, pending: pending || state.phase === "reconnecting", error, label };
}
