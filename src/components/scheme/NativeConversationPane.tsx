"use client";

import { Component, memo, useCallback, useLayoutEffect, useState, type ComponentProps } from "react";
import { createPortal } from "react-dom";
import { BranchPane } from "@/components/BranchPane";
import { ConversationComposer } from "@/components/onDemand/conversation";
import { DormantView } from "@/components/conversation/DormantView";
import { firstRowPastTop, readingRows } from "@/components/feed/scrollMemory";

type Props = ComponentProps<typeof BranchPane> & {
  active: boolean;
  place: HTMLElement | null;
  fullWindowPlace: HTMLElement | null;
};

/** A portal's target never changes. Moving that target preserves the actual
 * reader, textarea and selection through a full-window round trip. */
export const NativeConversationPane = memo(function NativeConversationPane({
  active, place, fullWindowPlace, ...pane
}: Props) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [composerDock, setComposerDock] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const element = document.createElement("div");
    element.className = "flex min-h-0 min-w-0 flex-1";
    const dock = document.createElement("div");
    dock.className = "contents";
    setContainer(element);
    setComposerDock(dock);
    return () => { element.remove(); };
  }, []);
  useLayoutEffect(() => {
    if (!container) return;
    container.dataset.nativeOwner = pane.file.conversationId ?? pane.file.path;
    container.dataset.nativePath = pane.file.path;
  }, [container, pane.file.conversationId, pane.file.path]);
  const attachComposer = useCallback((node: HTMLDivElement | null) => {
    if (node && composerDock && composerDock.parentNode !== node) node.append(composerDock);
  }, [composerDock]);
  if (!container || !composerDock) return null;
  return <NativePlacement active={active} container={container} place={place} fullWindowPlace={fullWindowPlace}>{createPortal(<>
    <DormantView active={active}>
      <BranchPane {...pane} noComposer composerMount={attachComposer} />
    </DormantView>
    {createPortal(<ConversationComposer file={pane.file} pollPaused={!active} viewActive={active} />, composerDock)}
  </>, container)}</NativePlacement>;
}, (before, after) => !before.active && !after.active && before.place === after.place && before.fullWindowPlace === after.fullWindowPlace);


// Moving a reader can blur the field. A focus choice made while it was
// parked still wins even if that newer target has since left the document.
const readerFocus = new WeakMap<Document, WeakRef<Element>>();
function trackReaderFocus(event: Event) {
  const target = event.target as Element;
  // The board focuses its shell on every switch for keyboard navigation.
  // Some browsers also re-emit focus on the same field during a DOM move.
  if (!target.hasAttribute("data-kanban-reader")) {
    readerFocus.set(event.currentTarget as Document, new WeakRef(target));
  }
}

/** What moving a reader's DOM would lose: focus, selection, field carets and
 * feed scroll. Shared with the kanban board's readers (#1695), which move the
 * same way between cards. */
export function captureReader(container: HTMLElement) {
  const owner = container.ownerDocument;
  const focused = owner.activeElement instanceof HTMLElement && container.contains(owner.activeElement) ? owner.activeElement : null;
  const selection = owner.getSelection();
  const range = selection?.rangeCount && container.contains(selection.anchorNode) ? selection.getRangeAt(0).cloneRange() : null;
  const scrolls = [...container.querySelectorAll<HTMLElement>("[data-log-feed-scroller]")].map(element => {
    const frame = element.getBoundingClientRect(), scale = frame.height / element.clientHeight || 1;
    const row = firstRowPastTop(readingRows(element), frame.top);
    return {
      element, top: element.scrollTop, row, offset: row ? (row.getBoundingClientRect().top - frame.top) / scale : 0,
      followed: element.scrollHeight - element.scrollTop - element.clientHeight < 2
    };
  });
  const fields = [...container.querySelectorAll<HTMLTextAreaElement>("textarea, input[type=text]")].map(element => ({ element, top: element.scrollTop, start: element.selectionStart, end: element.selectionEnd, direction: element.selectionDirection }));
  if (focused || range) owner.addEventListener("focusin", trackReaderFocus, true);
  if (focused && !focused.hasAttribute("data-kanban-reader")) readerFocus.set(owner, new WeakRef(focused));
  return { owner, focusChoice: readerFocus.get(owner), focused, range, scrolls, fields };
}

export type ReaderSnapshot = ReturnType<typeof captureReader>;

/** Put back what `captureReader` saw, once the reader is in its new place. */
export function restoreReader(snapshot: ReaderSnapshot) {
  const latest = readerFocus.get(snapshot.owner);
  if (snapshot.focusChoice === latest || latest?.deref() === snapshot.focused) {
    // The board focuses its own shell after both readers have moved.
    if (!snapshot.focused?.hasAttribute("data-kanban-reader")) snapshot.focused?.focus({ preventScroll: true });
    const selection = snapshot.owner.getSelection();
    if (snapshot.range && selection) { selection.removeAllRanges(); selection.addRange(snapshot.range); }
  }
  for (const { element, start, end, direction, top } of snapshot.fields) {
    element.setSelectionRange(start, end, direction ?? undefined);
    element.scrollTop = top;
  }
  for (const { element, top, row, offset, followed } of snapshot.scrolls) {
    if (followed) { element.scrollTop = element.scrollHeight; continue; }
    element.scrollTop = top;
    if (row) { const frame = element.getBoundingClientRect(), scale = frame.height / element.clientHeight || 1; element.scrollTop += (row.getBoundingClientRect().top - frame.top) / scale - offset; }
  }
}

type PlacementProps = { active: boolean; container: HTMLElement; place: HTMLElement | null; fullWindowPlace: HTMLElement | null; children: React.ReactNode };
/** Capture before React hides/removes the old destination. A layout effect is
 * too late to measure a reader whose former ancestor already left the DOM. */
class NativePlacement extends Component<PlacementProps> {
  private retained: ReaderSnapshot | null = null;
  getSnapshotBeforeUpdate() {
    const snapshot=captureReader(this.props.container);
    if(snapshot.scrolls.some(({element})=>element.getBoundingClientRect().height>0))this.retained=snapshot;
    return this.retained??snapshot;
  }
  componentDidMount() { this.place(null); }
  componentDidUpdate(previous: PlacementProps, _state: unknown, snapshot: ReturnType<typeof captureReader>) { this.place(snapshot, this.props.active && !previous.active); }
  place(snapshot: ReturnType<typeof captureReader> | null, restore = false) {
    const { container, place, fullWindowPlace } = this.props;
    const destination = fullWindowPlace ?? place;
    if (!destination || (container.parentNode === destination && !restore)) return;
    destination.append(container);
    if (!snapshot) return;
    restoreReader(snapshot);
  }
  render() { return this.props.children; }
}
