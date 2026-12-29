"use client";

import { useEffect, useState } from "react";

import { ExternalRelaySettingsDialog } from "@/components/onDemand/dialogs";

import type { RelayProposalLink } from "./ExternalRelaySettingsDialog";
import { OPEN_EXTERNAL_RELAY_SETTINGS_EVENT } from "./openExternalRelaySettings";

/** Mounted once in the Viewer; opens from the menus, and on a requester or owner-tools proposal in the address. */
export function ExternalRelaySettingsHost() {
  const [open, setOpen] = useState(false);
  const [proposal, setProposal] = useState<RelayProposalLink>();
  useEffect(() => {
    const onOpen = () => setOpen(true);
    const openProposal = () => {
      const match = /^#relay-(requester|owner-tools)=([a-f0-9]{48})$/.exec(window.location.hash);
      if (!match) return;
      setProposal({ kind: match[1] === "requester" ? "requester" : "owner-tools", id: match[2]! });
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
