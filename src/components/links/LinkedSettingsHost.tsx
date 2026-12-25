"use client";

import { useEffect, useState } from "react";

import { LinkedSettingsDialog } from "@/components/onDemand/dialogs";

import { OPEN_LINKED_SETTINGS_EVENT } from "./openLinkedSettings";

/** Mounted once in the Viewer; opens from the menus. */
export function LinkedSettingsHost() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(OPEN_LINKED_SETTINGS_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_LINKED_SETTINGS_EVENT, onOpen);
  }, []);
  return open ? <LinkedSettingsDialog onClose={() => setOpen(false)} /> : null;
}
