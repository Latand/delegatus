/* The app header's ⋯ (docs/design/header-menu.md): the mix the operator
   chose on 2026-10-06, variant 2's row of icon cells on top and variant 3's
   rows below it. This file says where every entry of the menu stands; the
   components draw it and call each entry's own handler. */

import type { SettingsSection } from "@/components/settings/openSettings";
import type { MemorySettingView } from "@/lib/memory/viewTypes";

/** Every entry of today's header menu (the design note's inventory), with the
    memory and key rows that were blocks of the old Settings dialog and the
    phone's two device rows. `memorySource` is the installation's one memory
    (docs/design/memory-source-switch.md §3.4), on the overview too. */
export const HEADER_ITEMS = [
  "activity", "team", "update", "qr", "language", "push", "memory", "memorySource", "key",
  "mapping", "workers", "dictation", "telegram", "voice", "linked", "relay", "ping", "guide", "walk", "year", "signOut", "sound", "awake", "stop",
] as const;
export type HeaderItem = (typeof HEADER_ITEMS)[number];
export type HeaderSurface = "desktop" | "phone";

export type HeaderRow =
  | { kind: "item"; item: HeaderItem }
  /** Settings opens the Settings window, whose sections hold these items; Help is a page of the phone's menu. */
  | { kind: "page"; id: "settings" | "help"; items: readonly HeaderItem[] }
  /** Opens in place under its own row. */
  | { kind: "fold"; id: "help"; items: readonly HeaderItem[] };

export interface HeaderLayout {
  cells: readonly HeaderItem[];
  rows: readonly HeaderRow[];
}

const CELLS = ["activity", "team", "update"] as const;
const HELP_ITEMS = ["guide", "walk", "year"] as const;

/* The desktop has no board-menu home for the language, the QR and the bell, so
   they stand here; the phone keeps them as the three buttons in its drawer
   header, keeps sound and keep-awake in this menu, and signs out on the Team
   page. The voice companion is a window on the desktop and a head on the phone,
   whose «Показати голос» row is drawn by the phone menu itself while the head is
   hidden; its settings on both surfaces also show the last call and, through the
   API, the monthly spend. The settings items stand in the Settings window's sections. */
export const HEADER_LAYOUTS: Record<HeaderSurface, HeaderLayout> = {
  desktop: {
    cells: CELLS,
    rows: [
      { kind: "item", item: "qr" },
      { kind: "page", id: "settings", items: ["language", "push", "memory", "memorySource", "key", "mapping", "workers", "dictation", "ping", "telegram", "voice", "linked", "relay"] },
      { kind: "fold", id: "help", items: HELP_ITEMS },
      /* `delegatus stop --all` from the page: with the session-ending row. */
      { kind: "item", item: "stop" },
      { kind: "item", item: "signOut" },
    ],
  },
  phone: {
    cells: CELLS,
    rows: [
      /* The sheet at rest has no room left, so stopping is the last row of Settings. */
      { kind: "page", id: "settings", items: ["sound", "awake", "stop", "memory", "memorySource", "key", "mapping", "workers", "dictation", "ping", "telegram", "voice", "linked", "relay"] },
      /* A page on the phone: the sheet at rest already stands near today's 743 px, and in place it would scroll. */
      { kind: "page", id: "help", items: HELP_ITEMS },
    ],
  },
};

const SECTION_OF: Partial<Record<HeaderItem, SettingsSection>> = {
  language: "general", push: "general", sound: "general", awake: "general", stop: "general",
  memory: "memory", memorySource: "memory", key: "keys", mapping: "roles", workers: "roles",
  dictation: "dictation", ping: "privacy", telegram: "telegram", voice: "voice", linked: "linked", relay: "relay",
};

/** The Settings window's sections, in the order the layout's items first reach them. */
export function settingsSectionsOf(layout: HeaderLayout): SettingsSection[] {
  const items = layout.rows.flatMap((row) => (row.kind === "page" && row.id === "settings" ? row.items : []));
  return [...new Set(items.flatMap((item) => SECTION_OF[item] ?? []))];
}

/** Where an entry stands on a surface, and how many presses from the closed menu reach it. */
export function headerHome(surface: HeaderSurface, item: HeaderItem): { where: "cell" | "rest" | "settings" | "help"; presses: number } | null {
  const layout = HEADER_LAYOUTS[surface];
  if (layout.cells.includes(item)) return { where: "cell", presses: 2 };
  for (const row of layout.rows) {
    if (row.kind === "item" && row.item === item) return { where: "rest", presses: 2 };
    if (row.kind !== "item" && row.items.includes(item)) return { where: row.id, presses: 3 };
  }
  return null;
}

/* ---- Shared memory's state, in words ---------------------------------- */

export type MemoryView = Partial<MemorySettingView> & { enabled: boolean; status?: "unavailable" };
export type MemoryTone = "working" | "off" | "paused" | "noKey" | "capped" | "notOwner" | "unknown";

/** The one state a person needs at a glance, from the reasons the product
    reports: the installation's own memory first, because while it is on
    nothing is picked whatever else holds; then what blocks memory, the one a
    person can lift first among them; then the switch. */
export function memoryTone(view: MemoryView | null): MemoryTone {
  if (!view || view.status === "unavailable" || !view.reasons) return "unknown";
  if (view.reasons.includes("memorySource")) return "paused";
  for (const reason of ["noKey", "capped", "notOwner"] as const) if (view.reasons.includes(reason)) return reason;
  return view.reasons.includes("projectOff") || !view.enabled ? "off" : "working";
}

export const memoryBlocked = (tone: MemoryTone) => tone === "paused" || tone === "noKey" || tone === "capped" || tone === "notOwner";

type Lang = "en" | "uk";
const monthParts = (value: string | undefined) => {
  const [year, index] = (value ?? "").split("-").map(Number);
  return year && index ? { year, index } : null;
};

/** "жовтень" / "October" for a `2026-10` month. */
export function monthName(value: string | undefined, lang: Lang): string {
  const parts = monthParts(value);
  return parts ? new Date(Date.UTC(parts.year, parts.index - 1, 1)).toLocaleDateString(lang, { month: "long", timeZone: "UTC" }) : "";
}

/** The first day of the month after `value`: "1 листопада" / "November 1". */
export function monthResets(value: string | undefined, lang: Lang): string {
  const parts = monthParts(value);
  return parts ? new Date(Date.UTC(parts.year, parts.index, 1)).toLocaleDateString(lang, { day: "numeric", month: "long", timeZone: "UTC" }) : "";
}

/** Dollars with two decimals, and none on a whole amount. */
export const money = (value: number) => `$${Number.isInteger(value) ? value : value.toFixed(2)}`;
