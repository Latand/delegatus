"use client";

/*
 * Three opened task cards (docs/design/board-rewrite/open-card/README.md) on
 * the board the operator chose, inside the product's own Viewer.
 *
 *   ?variant=1|2|3&first=parts|receipt|night#p=atlas
 *
 * `first` puts one task on top. Everything is worked by hand: a press on a card
 * opens it, a press on a row opens its conversation in the large window.
 */

import "./boot";
import "@/components/kanban/issue1695Evidence.fixture";

import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

import { MessageCircleQuestion } from "lucide-react";

import type { Task } from "../prototype/data";
import { Fold, Summary } from "../prototype/frame";
import { toWindow } from "../prototype/parts";
import { Scene } from "../prototype/scenes";
import { say, shotsOf, text } from "../prototype/say";
import { Card, Desktop1, Phone1, type CardProps } from "../prototype/variant1";
import { WORK, type Talk } from "./data";
import { holdBack } from "./edge";
import { Closed, Open, workMenu } from "./parts";
import { Work1 } from "./variant1";
import { Work2 } from "./variant2";
import { Strip, Work3 } from "./variant3";
import { TalkWindow } from "./window";

const VARIANT = ({ "2": 2, "3": 3 } as Record<string, number>)[new URLSearchParams(location.search).get("variant") ?? ""] ?? 1;
const Work = [Work1, Work2, Work3][VARIANT - 1]!;

/** The chosen opened card, with the variant's drawing of the work where its one chain stood. */
function Opened({ task, layout }: { task: Task; layout: CardProps["layout"] }) {
  return (
    <div className="v1-open" onClick={(event) => event.stopPropagation()}>
      <Summary task={task} />
      <Work task={task} layout={layout} />
      {task.news?.length ? (
        <dl className="v1-facts">
          <dt>{text("Новини", "News")}</dt>
          <dd>{task.news.map((entry) => <p key={entry.at}><time>{entry.at}</time>{say(entry.text)}</p>)}</dd>
          {task.images?.length ? <><dt>{shotsOf(task.images.length)}</dt><dd className="br-shots">{task.images.map((id) => <Scene key={id} id={id} />)}</dd></> : null}
        </dl>
      ) : null}
      <div className="br-links"><a className="br-ask" {...toWindow}><MessageCircleQuestion aria-hidden />{text("Запитати про задачу", "Ask about this task")}</a></div>
      <Fold task={task} />
    </div>
  );
}

function WorkCard(props: CardProps) {
  const { task, layout } = props;
  if (!WORK[task.id]) return <Card {...props} />;
  return <Card {...props} closed={(tokens) => <Closed task={task} layout={layout} tokens={tokens} />} opened={<Opened task={task} layout={layout} />} />;
}

function Stage({ phone, children }: { phone: boolean; children: ReactNode }) {
  const [at, setAt] = useState<{ task: Task; talk: Talk } | null>(null);
  const show = useCallback((task: Task, talk: Talk) => setAt({ task, talk }), []);
  const close = useCallback(() => setAt(null), []);
  const opening = useMemo(() => ({ shown: at?.talk.id ?? null, show }), [at, show]);
  return (
    <Open.Provider value={opening}>
      {children}
      {at ? <TalkWindow key={at.task.id} task={at.task} talk={at.talk} variant={VARIANT} phone={phone} Work={Work} Strip={VARIANT === 3 ? Strip : undefined} onShow={(talk) => setAt({ task: at.task, talk })} onClose={close} /> : null}
    </Open.Provider>
  );
}

function Desktop() {
  const root = useRef<HTMLDivElement>(null);
  return <Stage phone={false}><div ref={root} className="br br-desktop"><Desktop1 root={root} card={WorkCard} menu={workMenu} edging={holdBack} /></div></Stage>;
}

function mount(parent: Element, phone: boolean) {
  const host = document.createElement("div");
  host.className = "kb-viewer br-host";
  host.dataset.brBoard = phone ? "phone" : "desktop";
  parent.append(host);
  createRoot(host).render(phone ? <Stage phone><div className="br br-mobile"><Phone1 card={WorkCard} menu={workMenu} edging={holdBack} /></div></Stage> : <Desktop />);
}

const tag = document.createElement("div");
tag.className = "br br-tag";
tag.dataset.brVariant = String(VARIANT);
tag.textContent = text(`Варіант ${VARIANT} / 3`, `Variant ${VARIANT} / 3`);
document.body.append(tag);
document.documentElement.dataset.brPrototype = "1";

const attach = () => {
  if (document.querySelector("[data-br-board]")) return;
  const phone = document.querySelector("[data-phone-kanban]");
  const desktop = document.querySelector("[data-kanban-board] .board-frame");
  if (phone) mount(phone, true);
  else if (desktop) mount(desktop, false);
};
new MutationObserver(attach).observe(document.body, { childList: true, subtree: true });
attach();
