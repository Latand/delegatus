"use client";

import { useEffect, useState } from "react";

import { ExternalRelaySettingsDialog } from "@/components/onDemand/dialogs";

import { OPEN_EXTERNAL_RELAY_SETTINGS_EVENT } from "./openExternalRelaySettings";

/** Mounted once in the Viewer; opens from the menus, and on a requester proposal in the address. */
export function ExternalRelaySettingsHost() {
  const [open, setOpen] = useState(false);
  const [proposal, setProposal] = useState<string>();
  useEffect(() => {
    const onOpen = () => setOpen(true);
    const openProposal = () => {
      const match = /^#relay-requester=([a-f0-9]{48})$/.exec(window.location.hash);
      if (!match) return;
      setProposal(match[1]);
      setOpen(true);
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    };
    openProposal();
    window.addEventListener(OPEN_EXTERNAL_RELAY_SETTINGS_EVENT, onOpen);
    window.addEventListener("hashchange", openProposal);
    return () => {
      window.removeEventListener(OPEN_EXTERNAL_RELAY_SETTINGS_EVENT, onOpen);
      window.removeEventListener("hashchange", openProposal);
    };
  }, []);
  return open ? <ExternalRelaySettingsDialog proposal={proposal} clearProposal={() => setProposal(undefined)}
    onClose={() => { setOpen(false); setProposal(undefined); }} /> : null;
}
