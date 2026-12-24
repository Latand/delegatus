"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Bot, ChevronDown, ChevronUp, Copy, ListPlus, Maximize2 } from "lucide-react";

import { BranchName } from "@/components/pipelines/BranchName";
import { useLocale } from "@/lib/i18n";

import { compactLayout, menuPlacement, type CompactLayout, type MenuAction, type MenuSide } from "./compactMenuModel";
import { KanbanMenu, useMenuDismiss, type KanbanMenuProps } from "./kanbanMenus";

/* A conversation's ⋯ (docs/design/compact-card-menu.md): the frequent actions
   as icon cells, the rows that say what they do, and the rest behind «More»,
   which opens in place. The entries, their handlers and their labels are the
   ones the board builds. No state of the menu is taller than 360 px. */

/* The caption under an icon cell: the short form of the entry's own label. */
const CELL_CAPTION = { full: "kanban.menu.cell.full", copyLink: "kanban.menu.cell.copyLink", link: "kanban.menu.cell.link", addAgent: "kanban.menu.cell.addAgent" } as const;
const CELL_ICON: Record<string, ReactNode> = { full: <Maximize2 aria-hidden />, copyLink: <Copy aria-hidden />, link: <ListPlus aria-hidden />, addAgent: <Bot aria-hidden /> };

function Row({ action, onPick }: { action: MenuAction; onPick: (action: MenuAction) => void }) {
  return (
    <button
      type="button"
      className={action.why || action.branch || action.warn ? "cm-tall" : undefined}
      role={action.type === "check" ? "menuitemcheckbox" : "menuitem"}
      aria-checked={action.type === "check" ? Boolean(action.checked) : undefined}
      aria-disabled={action.disabled ? true : undefined}
      aria-keyshortcuts={action.kbd ?? undefined}
      data-cm-item={action.id ?? ""}
      onClick={() => onPick(action)}
    >
      {action.icon ?? null}
      <span className="lbl">
        {action.label}
        {action.why ? <span className="why">{action.why}</span> : null}
        {action.branch ? <BranchName branch={action.branch} className="why" /> : null}
        {/* What a choice waits on is never folded into a tooltip. */}
        {action.warn ? <span className="why warn">{action.warn}</span> : null}
      </span>
    </button>
  );
}

function MenuView({ layout, open, onPick, onMore }: { layout: CompactLayout; open: boolean; onPick: (action: MenuAction) => void; onMore: () => void }) {
  const { t } = useLocale();
  const caption = (action: MenuAction) => (action.id && action.id in CELL_CAPTION ? t(CELL_CAPTION[action.id as keyof typeof CELL_CAPTION]) : action.label);
  const Chevron = open ? ChevronUp : ChevronDown;
  return (
    <>
      {layout.quick.length ? (
        <div className="cm-quick" role="group" data-cm-quick="">
          {layout.quick.map((action) => (
            <button key={action.id} type="button" role="menuitem" aria-label={action.label} aria-disabled={action.disabled ? true : undefined} title={[action.label, action.why].filter(Boolean).join(" · ")} data-cm-item={action.id ?? ""} onClick={() => onPick(action)}>
              {CELL_ICON[action.id ?? ""] ?? null}
              <span className="cm-cap">{caption(action)}</span>
            </button>
          ))}
        </div>
      ) : null}
      {/* What a cell does beyond its name, and why it cannot be used, in words under the cells. */}
      {layout.quick.map((action) => ({ action, text: action.disabled ? action.why : action.note })).filter(({ text }) => text).map(({ action, text }) => (
        <p key={action.id} className="cm-note" data-cm-note={action.id ?? ""}>{caption(action)}: {text}</p>
      ))}
      {layout.quick.length && (layout.rows.length || layout.more.length) ? <div className="sep" role="separator" /> : null}
      {layout.rows.map((action) => <Row key={action.id} action={action} onPick={onPick} />)}
      {layout.more.length ? (
        <button type="button" role="menuitem" aria-expanded={open} data-cm-section="more" onClick={onMore}>
          <span className="lbl">{t("kanban.menu.more")}</span>
          <Chevron className="cm-chev" aria-hidden />
        </button>
      ) : null}
      {open ? <div className="cm-body" role="group" aria-label={t("kanban.menu.more")} data-cm-body="more">{layout.more.map((action) => <Row key={action.id ?? action.label} action={action} onPick={onPick} />)}</div> : null}
    </>
  );
}

function CompactMenu({ layout, anchor, label, onClose }: { layout: CompactLayout } & Pick<KanbanMenuProps, "anchor" | "label" | "onClose">) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  /* Placed once, for its tallest state, and hung from its top edge: opening
     «More» never moves the menu, so the row that was pressed stays under the
     pointer. That state is laid out unseen on the first pass to learn its
     height, and dropped before the first paint. */
  const [placed, setPlaced] = useState<MenuSide | null>(null);
  useMenuDismiss(ref, anchor, onClose);
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const rest = menu.offsetHeight;
    const chrome = rest - (menu.querySelector<HTMLElement>("[data-cm-shown]")?.offsetHeight ?? rest);
    const cap = parseFloat(menu.ownerDocument.defaultView?.getComputedStyle?.(menu).maxHeight ?? "") || window.innerHeight - 16;
    const probe = menu.querySelector<HTMLElement>("[data-cm-probe]")?.offsetHeight ?? 0;
    const spot = menuPlacement(anchor.getBoundingClientRect(), menu.offsetWidth, Math.min(cap, Math.max(rest, probe + chrome)), { width: window.innerWidth, height: window.innerHeight });
    menu.style.left = `${Math.round(spot.left)}px`;
    menu.style.top = `${Math.round(spot.top)}px`;
    setPlaced(spot.side);
    menu.querySelector<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])')?.focus();
  }, [anchor]);
  const pick = (action: MenuAction) => {
    if (action.disabled) return;
    onClose(!action.keepFocus);
    action.onSelect();
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    const list = [...(ref.current?.querySelectorAll<HTMLElement>('[data-cm-shown] [role^="menuitem"]') ?? [])].filter((item) => item.getAttribute("aria-disabled") !== "true");
    const index = list.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown" || event.key === "ArrowRight") { event.preventDefault(); list[(index + 1) % list.length]?.focus(); }
    else if (event.key === "ArrowUp" || event.key === "ArrowLeft") { event.preventDefault(); list[(index - 1 + list.length) % list.length]?.focus(); }
    else if (event.key === "Home") { event.preventDefault(); list[0]?.focus(); }
    else if (event.key === "End") { event.preventDefault(); list[list.length - 1]?.focus(); }
    else if (event.key === "Tab") { event.preventDefault(); onClose(true); }
  };
  const noop = () => {};
  return (
    <div ref={ref} className="menu cm" role="menu" aria-label={label} data-cm-view={open ? "more" : "rest"} data-cm-side={placed ?? undefined} onKeyDown={onKeyDown}>
      <div data-cm-shown="" role="none"><MenuView layout={layout} open={open} onPick={pick} onMore={() => setOpen(!open)} /></div>
      {placed || !layout.more.length ? null : (
        <div className="cm-probe" aria-hidden inert><div data-cm-probe="more"><MenuView layout={layout} open onPick={noop} onMore={noop} /></div></div>
      )}
    </div>
  );
}

/** One of the board's menus: the compact layout for a conversation, the plain list for every other kind. */
export function BoardMenu(props: KanbanMenuProps) {
  const layout = compactLayout(props.kind, props.items);
  if (!layout) return <KanbanMenu {...props} />;
  return <CompactMenu layout={layout} anchor={props.anchor} label={props.label} onClose={props.onClose} />;
}
