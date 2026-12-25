"use client";

import { useSyncExternalStore } from "react";

import { FailureToast, onDemand } from "@/components/onDemand/onDemand";
import { getActiveCall, getServerActiveCall, subscribeActiveCall } from "@/lib/realtime/activeCall";

const CallHosts = onDemand(() => import("./CallHosts").then((file) => file.CallHosts), FailureToast);

/** The voice call's Viewer-level owners, downloaded with the first call. An
    ended call stays the active one, so they then stay mounted. */
export function LateCallHosts({ mobile }: { mobile: boolean }) {
  return useSyncExternalStore(subscribeActiveCall, getActiveCall, getServerActiveCall) ? <CallHosts mobile={mobile} /> : null;
}
