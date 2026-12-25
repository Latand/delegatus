"use client";

import { useEffect, useState } from "react";

import { SelfUpdateDialog } from "@/components/onDemand/dialogs";

import { OPEN_SELF_UPDATE_EVENT } from "./openSelfUpdate";

/** Mounted once in the Viewer; opens from the menus. */
export function SelfUpdateHost() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(OPEN_SELF_UPDATE_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_SELF_UPDATE_EVENT, onOpen);
  }, []);
  if (!open) return null;
  return <SelfUpdateDialog onClose={() => setOpen(false)} />;
}
