/* The tasks' invented screenshots, drawn small. They stand for attached
   pictures, so they keep their own light paper in both themes. */

import type { ReactNode } from "react";

import { say, text } from "./say";
import type { SceneId } from "./data";

const INK = "#22252e";
const SOFT = "#8a8f9c";
const LINE = "#dcdfe6";
const PAPER = "#ffffff";
const GROUND = "#eef0f4";

const bar = (x: number, y: number, w: number, h = 4, fill = LINE) => <rect key={`${x}:${y}:${w}`} x={x} y={y} width={w} height={h} rx={h / 2} fill={fill} />;

function Retry() {
  return <>
    <rect x="46" y="8" width="68" height="84" rx="8" fill={PAPER} stroke={LINE} />
    <circle cx="80" cy="38" r="17" fill="none" stroke={LINE} strokeWidth="4" />
    <path d="M80 21a17 17 0 1 1-14.7 25.5" fill="none" stroke="#2f7d5b" strokeWidth="4" strokeLinecap="round" />
    <text x="80" y="41.5" textAnchor="middle" fontSize="9" fontWeight="700" fill={INK}>0:42</text>
    <text x="80" y="66" textAnchor="middle" fontSize="6" fontWeight="600" fill={INK}>{text("Спробуємо ще раз", "Trying again")}</text>
    <rect x="56" y="73" width="48" height="12" rx="4" fill="#2f7d5b" />
    <text x="80" y="81.2" textAnchor="middle" fontSize="6" fontWeight="600" fill={PAPER}>{text("Оплатити", "Pay now")}</text>
  </>;
}

function Webhook() {
  const rows: Array<[string, string, number]> = [["200", "#2f7d5b", 62], ["200", "#2f7d5b", 48], ["504", "#c2453d", 70], ["200", "#2f7d5b", 54], ["200", "#2f7d5b", 66]];
  return <>
    <rect x="10" y="9" width="140" height="82" rx="5" fill={PAPER} stroke={LINE} />
    <rect x="10" y="9" width="140" height="13" rx="5" fill="#22304a" />
    <text x="17" y="18" fontSize="6.5" fontWeight="600" fill={PAPER}>{text("Події оплати", "Payment events")}</text>
    {rows.map(([code, tone, width], index) => <g key={index}>
      <circle cx="20" cy={31 + index * 12} r="2.4" fill={tone} />
      <text x="26" y={33.3 + index * 12} fontSize="6.5" fontWeight="600" fill={INK}>{code}</text>
      {bar(46, 29 + index * 12, width)}
      {bar(126, 29 + index * 12, 16, 4, "#c9ced9")}
    </g>)}
  </>;
}

function Invoice() {
  return <>
    <rect x="38" y="6" width="84" height="88" rx="3" fill={PAPER} stroke={LINE} />
    <rect x="46" y="13" width="14" height="14" rx="3" fill="#d2762c" />
    <text x="114" y="20" textAnchor="end" fontSize="7" fontWeight="700" fill={INK}>{text("Рахунок 2041", "Invoice 2041")}</text>
    {bar(86, 24, 28, 3)}
    {[0, 1, 2, 3].map((row) => <g key={row}>{bar(46, 38 + row * 8, 36 - (row % 2) * 8, 3)}{bar(100, 38 + row * 8, 14, 3, "#c9ced9")}</g>)}
    <path d="M46 71h68" stroke={LINE} />
    <text x="46" y="82" fontSize="7" fontWeight="600" fill={SOFT}>{text("Разом", "Total")}</text>
    <text x="114" y="82" textAnchor="end" fontSize="8" fontWeight="700" fill={INK}>12 480</text>
  </>;
}

function Report() {
  const heights = [18, 26, 22, 34, 30, 41];
  return <>
    <rect x="20" y="6" width="72" height="88" rx="3" fill={PAPER} stroke={LINE} />
    <rect x="98" y="6" width="42" height="88" rx="3" fill={PAPER} stroke={LINE} />
    <text x="27" y="18" fontSize="7" fontWeight="700" fill={INK}>{text("IV квартал", "Q4 report")}</text>
    {bar(27, 23, 34, 3)}
    {heights.map((height, index) => <rect key={index} x={28 + index * 10} y={80 - height} width="6" height={height} rx="1.5" fill={index === 5 ? "#2f64b5" : "#a9c1e6"} />)}
    <path d="M26 80.5h60" stroke={LINE} />
    {[0, 1, 2, 3, 4, 5, 6].map((row) => bar(104, 16 + row * 10, 30 - (row % 3) * 6, 3))}
  </>;
}

function Label() {
  const strokes = [2, 1, 3, 1, 2, 1, 1, 3, 2, 1, 2, 3, 1, 1, 2, 1, 3, 1];
  let x = 48;
  return <>
    <rect x="38" y="14" width="84" height="72" rx="5" fill={PAPER} stroke={LINE} />
    <text x="46" y="28" fontSize="8" fontWeight="700" fill={INK}>{text("Лампа настільна", "Desk lamp")}</text>
    <text x="46" y="38" fontSize="6.5" fill={SOFT}>{text("Полиця 14", "Shelf 14")}</text>
    {strokes.map((width, index) => { const at = x; x += width + 1.9; return <rect key={index} x={at} y="46" width={width} height="26" fill={INK} />; })}
    <text x="80" y="81" textAnchor="middle" fontSize="6" fill={SOFT}>58 {text("мм", "mm")}</text>
  </>;
}

function Tills() {
  return <>
    <rect x="10" y="12" width="140" height="76" rx="5" fill={PAPER} stroke={LINE} />
    {[1, 1, 0.45, 0].map((share, index) => <g key={index}>
      <text x="18" y={29 + index * 17} fontSize="6.5" fontWeight="600" fill={INK}>{text("Магазин", "Shop")} {index + 1}</text>
      {bar(58, 24.5 + index * 17, 80, 5)}
      {share ? bar(58, 24.5 + index * 17, 80 * share, 5, share === 1 ? "#2f7d5b" : "#d2a02c") : null}
    </g>)}
  </>;
}

const SCENES: Record<SceneId, () => ReactNode> = { retry: Retry, webhook: Webhook, invoice: Invoice, report: Report, label: Label, tills: Tills };
const NAMES: Record<SceneId, readonly [string, string]> = {
  retry: ["Екран повторної спроби", "The retry screen"], webhook: ["Журнал подій оплати", "Payment event log"], invoice: ["Рахунок після оплати", "The paid invoice"],
  report: ["Сторінки звіту", "Report pages"], label: ["Етикетка 58 мм", "A 58 mm label"], tills: ["Перенесені магазини", "Shops moved so far"],
};

/** An attached picture: whole, never cropped, opening in the large window. */
export function Scene({ id }: { id: SceneId }) {
  const Drawing = SCENES[id];
  return (
    <a className="br-shot" href="#window" onClick={(event) => { event.preventDefault(); event.stopPropagation(); }} aria-label={say(NAMES[id])} title={say(NAMES[id])}>
      <svg viewBox="0 0 160 100" aria-hidden><rect width="160" height="100" fill={GROUND} /><Drawing /></svg>
    </a>
  );
}
