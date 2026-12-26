"use client";

import { Check } from "lucide-react";
import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { Z } from "../layers";
import { WholeRows } from "./WholeRows";

export interface DropChoice {
  id: string;
  label: string;
  /** A second line under the label: where a project of the same name lives. */
  note?: string | null;
  checked: boolean;
  lead?: ReactNode;
  /** A line above it sets it apart from the rows before it. */
  rule?: boolean;
  /** A switch of its own among the choices of one kind. */
  toggle?: boolean;
}

const ROW = 30;
const NOTE = 15;
const FRAME = 10;
/** The line under a cut list, as `WholeRows` keeps it. */
const BELOW = 30;
/** Room for six rows and that line. */
const ENOUGH = 220;

/** A short list of choices that drops from the control that names the current one. */
export function DropMenu({ anchor, label, choices, onPick, onClose, width = 220, of = "project", align = "left" }: {
  anchor: HTMLElement;
  label: string;
  choices: readonly DropChoice[];
  onPick: (id: string) => void;
  /** `true` when the keyboard closed it and focus goes back to the control. */
  onClose: (back: boolean) => void;
  width?: number;
  /** What the rows are, for the count under a list cut by the window. */
  of?: "project" | "agent";
  /** Which edge of the control the list keeps to. */
  align?: "left" | "right";
}) {
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  useEffect(() => { close.current = onClose; });
  const box = anchor.getBoundingClientRect();
  const heights = choices.map((choice) => ROW + (choice.note ? NOTE : 0) + (choice.rule ? 5 : 0));
  const wanted = heights.reduce((sum, height) => sum + height, FRAME);
  const under = window.innerHeight - box.bottom - 12;
  const over = box.top - 12;
  /* Under the control, where it hides nothing that was read before it; over it only where a few rows would not fit there. */
  const upward = wanted > under && under < ENOUGH && over > under;
  const room = upward ? over : under;
  const cut = wanted > room;
  let height = wanted;
  if (cut) {
    height = FRAME + BELOW;
    for (const row of heights) {
      if (height + row > room) break;
      height += row;
    }
  }
  useEffect(() => {
    const rows = panel.current;
    (rows?.querySelector<HTMLElement>("[aria-checked=true]") ?? rows?.querySelector<HTMLElement>("[data-drop-choice]"))?.focus();
    const down = (event: PointerEvent) => {
      if (!panel.current?.contains(event.target as Node) && !anchor.contains(event.target as Node)) close.current(false);
    };
    const resized = () => close.current(false);
    window.addEventListener("pointerdown", down);
    window.addEventListener("resize", resized);
    return () => {
      window.removeEventListener("pointerdown", down);
      window.removeEventListener("resize", resized);
    };
  }, [anchor]);
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopImmediatePropagation();
      onClose(true);
      return;
    }
    const rows = [...(panel.current?.querySelectorAll<HTMLElement>("[data-drop-choice]") ?? [])];
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: rows.length - 1 }[event.key]
      /* A letter moves to the next row that starts with it. */
      ?? (event.key.length === 1 && event.key !== " " && !event.metaKey && !event.ctrlKey && !event.altKey
        ? [...choices.keys()].map((step) => (at + 1 + step) % choices.length).find((index) => choices[index]!.label.toLocaleLowerCase().startsWith(event.key.toLocaleLowerCase()))
        : undefined);
    if (next === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    rows[(next + rows.length) % rows.length]?.focus();
  };
  return createPortal(
    <div
      ref={panel}
      data-drop-menu=""
      onKeyDown={onKeyDown}
      className={`fixed ${Z.popover} flex flex-col rounded-control border border-border bg-raised p-1 shadow-2`}
      style={{ width, height: cut ? height : undefined, left: Math.max(8, Math.min(align === "right" ? box.right - width : box.left, window.innerWidth - width - 8)), ...(upward ? { bottom: window.innerHeight - box.top + 4 } : { top: box.bottom + 4 }) }}
    >
      <WholeRows of={of}>
        <div role="menu" aria-label={label}>
          {choices.map((choice) => (
            <button
              key={choice.id}
              type="button"
              role={choice.toggle ? "menuitemcheckbox" : "menuitemradio"}
              tabIndex={-1}
              aria-checked={choice.checked}
              data-snap=""
              data-counted=""
              data-drop-choice={choice.id}
              onClick={() => onPick(choice.id)}
              className={`flex min-h-[30px] w-full items-center gap-2 rounded-[6px] px-2 text-left text-ui hover:bg-sunken focus-visible:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40 ${choice.rule ? "mt-1 rounded-t-none border-t border-border" : ""}`}
            >
              {choice.lead}
              <span className="min-w-0 flex-1 py-1 leading-4 [overflow-wrap:anywhere]">
                {choice.label}
                {choice.note ? <span className="block text-label leading-[15px] text-muted">{choice.note}</span> : null}
              </span>
              {choice.checked ? <Check className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden /> : null}
            </button>
          ))}
        </div>
      </WholeRows>
    </div>,
    document.body,
  );
}
