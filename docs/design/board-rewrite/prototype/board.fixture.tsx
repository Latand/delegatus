"use client";

/*
 * Three from-scratch directions for the board (docs/design/board-rewrite/README.md),
 * drawn inside the real one. The kanban evidence fixture mounts the product's
 * Viewer with its bar, sidebar, Orchestrator row and phone shell; this module
 * puts one variant where the product draws its columns and changes no product
 * file.
 *
 *   ?variant=1|2|3#p=atlas
 *
 * Everything is worked by hand: press a card to open it, its tokens for the
 * spend, the ⋯ over its top edge, the right button or a long press for its menu.
 */

import "./boot";
import "@/components/kanban/issue1695Evidence.fixture";

import { useRef, type ComponentType, type RefObject } from "react";
import { createRoot } from "react-dom/client";

import { text } from "./say";
import { Desktop1, Phone1 } from "./variant1";
import { Desktop2, Phone2 } from "./variant2";
import { Desktop3, Phone3 } from "./variant3";

const VARIANT = ({ "2": 2, "3": 3 } as Record<string, number>)[new URLSearchParams(location.search).get("variant") ?? ""] ?? 1;
const DESKTOP = [Desktop1, Desktop2, Desktop3][VARIANT - 1] as ComponentType<{ root: RefObject<HTMLDivElement | null> }>;
const PHONE = [Phone1, Phone2, Phone3][VARIANT - 1]!;

function Desktop() {
  const root = useRef<HTMLDivElement>(null);
  return <div ref={root} className="br br-desktop"><DESKTOP root={root} /></div>;
}

/** `kb-viewer` keeps the board's own element resets off what is drawn here. */
function mount(parent: Element, phone: boolean) {
  const host = document.createElement("div");
  host.className = "kb-viewer br-host";
  host.dataset.brBoard = phone ? "phone" : "desktop";
  parent.append(host);
  createRoot(host).render(phone ? <div className="br br-mobile"><PHONE /></div> : <Desktop />);
}

const tag = document.createElement("div");
tag.className = "br br-tag";
tag.dataset.brVariant = String(VARIANT);
tag.textContent = text(`Варіант ${VARIANT} / 3`, `Variant ${VARIANT} / 3`);
document.body.append(tag);
document.documentElement.dataset.brPrototype = String(VARIANT);

const attach = () => {
  if (document.querySelector("[data-br-board]")) return;
  const phone = document.querySelector("[data-phone-kanban]");
  const desktop = document.querySelector("[data-kanban-board] .board-frame");
  if (phone) mount(phone, true);
  else if (desktop) mount(desktop, false);
};
new MutationObserver(attach).observe(document.body, { childList: true, subtree: true });
attach();
