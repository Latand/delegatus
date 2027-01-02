"use client";

import { useEffect, useState } from "react";

import { LinkedSettingsDialog } from "@/components/onDemand/dialogs";
import { useOwnerReadsWithheld } from "@/components/team/teamClient";
import { viewBus } from "@/hooks/viewPresenceBus";
import type { FileEntry } from "@/lib/types";

import { LINK_RESULT_EVENT, OPEN_LINKED_SETTINGS_EVENT, type LinkHint } from "./openLinkedSettings";

/** A live result is useful only while its conversation is still in front. */
export function LinkedSettingsHost({ files }: { files: readonly FileEntry[] }) {
  // An agent's link result reaches everyone reading its conversation, but only the owner can review it.
  const withheld = useOwnerReadsWithheld();
  const [open, setOpen] = useState<true | LinkHint | null>(() => {
    if (typeof window === "undefined" || window.top !== window || !window.location.hash.startsWith("#link=")) return null;
    const origin = new URLSearchParams(window.location.hash.slice(1)).get("link");
    return origin ? { origin } : null;
  });
  useEffect(() => {
    if (window.top !== window) return;
    if (window.location.hash.startsWith("#link=")) {
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    }
    const onOpen = () => setOpen(current => withheld ? true : current ?? true);
    const onResult = (event: Event) => {
      const { path, ticket } = (event as CustomEvent<{ path: string; ticket: string }>).detail;
      if (document.hidden || viewBus.getSlice().focusedPath !== path) return;
      const conversation = files.find(file => file.path === path)?.conversationId;
      if (conversation) setOpen(current => current ?? { ticket, conversation });
    };
    window.addEventListener(OPEN_LINKED_SETTINGS_EVENT, onOpen);
    window.addEventListener(LINK_RESULT_EVENT, onResult);
    return () => {
      window.removeEventListener(OPEN_LINKED_SETTINGS_EVENT, onOpen);
      window.removeEventListener(LINK_RESULT_EVENT, onResult);
    };
  }, [files, withheld]);
  useEffect(() => {
    if (!open || open === true || !("conversation" in open)) return;
    const check = () => {
      const path = viewBus.getSlice().focusedPath;
      if (document.hidden || !path || files.find(file => file.path === path)?.conversationId !== open.conversation) setOpen(null);
    };
    check();
    const unsubscribe = viewBus.subscribe(check);
    document.addEventListener("visibilitychange", check);
    return () => { unsubscribe(); document.removeEventListener("visibilitychange", check); };
  }, [files, open]);
  return open && (open === true || !withheld) ? <LinkedSettingsDialog hint={open === true ? undefined : open} onClose={() => setOpen(null)} /> : null;
}
