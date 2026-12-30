import type { VoiceCompanionAdapter } from "@/lib/voiceCompanion/contract";

/* The phone's rendered-evidence fixture puts a simulator behind the companion here; no setting does. */
let factory: (() => VoiceCompanionAdapter) | null = null;

export function setVoiceCompanionAdapterForTests(next: (() => VoiceCompanionAdapter) | null) {
  factory = next;
}

export const adapterForTests = (): VoiceCompanionAdapter | null => factory?.() ?? null;
