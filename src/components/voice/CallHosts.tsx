"use client";

import { VoiceBridgeRelayHost } from "./VoiceBridgeRelayHost";
import { VoicePipHost } from "./VoicePipHost";

/** What a voice call needs beside its card: the panel's one owner and the report relay's one mount. */
export function CallHosts({ mobile }: { mobile: boolean }) {
  return <><VoicePipHost mobile={mobile} /><VoiceBridgeRelayHost /></>;
}
