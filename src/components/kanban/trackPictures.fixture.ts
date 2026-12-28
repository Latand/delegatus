/* Invented pictures of a flower shop, drawn here: phone screens, a mailbox, three letters. */
export interface Picture { src: string; name: string; w: number; h: number }

const FONT = "font-family='Noto Sans, Segoe UI, Roboto, sans-serif'";
export const text = (x: number, y: number, size: number, words: string, fill = "#2b2a33", more = "") => `<text x='${x}' y='${y}' font-size='${size}' fill='${fill}' ${FONT} ${more}>${words}</text>`;
export const box = (x: number, y: number, w: number, h: number, fill: string, r = 0, more = "") => `<rect x='${x}' y='${y}' width='${w}' height='${h}' rx='${r}' fill='${fill}' ${more}/>`;
export const BOLD = "font-weight='700'";

export function svg(w: number, h: number, body: string, name: string): Picture {
  const markup = `<svg xmlns='http://www.w3.org/2000/svg' width='${w}' height='${h}' viewBox='0 0 ${w} ${h}'>${body}</svg>`;
  return { src: `data:image/svg+xml;utf8,${encodeURIComponent(markup)}`, w, h, name };
}

const PETALS = [["#e8577e", "#f7a9bd"], ["#f0a53a", "#fbd38a"], ["#7a62d6", "#c0b2f2"], ["#e4e0ef", "#ffffff"], ["#d9434b", "#f49a92"], ["#ef8fb4", "#fbd5e2"]] as const;
function flower(x: number, y: number, r: number, kind: number): string {
  const [dark, light] = PETALS[kind % PETALS.length]!;
  return `<g transform='translate(${x} ${y})'>${[0, 60, 120, 180, 240, 300].map((turn) => `<ellipse transform='rotate(${turn})' cx='0' cy='${-r * 0.62}' rx='${r * 0.42}' ry='${r * 0.6}' fill='${turn % 120 ? dark : light}'/>`).join("")}<circle r='${r * 0.28}' fill='#f9e08c'/></g>`;
}
/** A bouquet in its paper, `s` px wide. */
export function bouquet(x: number, y: number, s: number, kind: number): string {
  const k = s / 100;
  return `<g transform='translate(${x} ${y}) scale(${k})'><path d='M50 98 14 38Q50 20 86 38Z' fill='#dcc9ab'/><path d='M50 98 30 34Q50 26 70 34Z' fill='#efe2cc'/>`
    + `<path d='M22 34Q8 18 18 8M78 34Q94 20 84 8' stroke='#5e8f5b' stroke-width='4' fill='none' stroke-linecap='round'/>`
    + `${flower(28, 30, 17, kind)}${flower(72, 30, 17, kind + 1)}${flower(50, 20, 19, kind + 2)}${flower(40, 42, 15, kind + 1)}${flower(62, 43, 15, kind)}<path d='M40 70H60L56 78H44Z' fill='#b5533c'/></g>`;
}

/** `card`, `half` and `wide` top a card, `pill` and `bead` end a track, `strip` lies under a tile, `done` is a finished task. */
export type Shape = "card" | "half" | "wide" | "pill" | "bead" | "strip" | "done";
export type Shots = { name: string } & Partial<Record<Shape, Picture>>;

const SIZE: Record<Shape, [number, number]> = { card: [480, 150], half: [178, 84], wide: [366, 84], pill: [120, 34], bead: [84, 34], strip: [120, 48], done: [140, 100] };
const INK = "#2b2a33", SOFT = "#5d5a69", MID = "text-anchor='middle'";
const PANELS = ["#fde1ea", "#ece6fb", "#fdecd6"], KINDS = [5, 2, 1];
const shots = (name: string, page: string, drawn: Partial<Record<Shape, string[]>>): Shots =>
  ({ name, ...Object.fromEntries(Object.entries(drawn).map(([shape, body]) => { const [w, h] = SIZE[shape as Shape]; return [shape, svg(w, h, box(0, 0, w, h, page) + body.join(""), name)]; })) });
const star = (x: number, y: number, s: number) => `<path transform='translate(${x} ${y}) scale(${s / 24})' d='M12 1.8l3.1 6.4 7 1-5.1 4.9 1.2 7-6.2-3.3-6.2 3.3 1.2-7-5.1-4.9 7-1z' fill='#f2ab27'/>`;
const heart = (x: number, y: number, s: number) => `<path transform='translate(${x} ${y}) scale(${s / 24})' d='M12 21C5 15.5 2 12 2 8a5.3 5.3 0 0 1 10-2.5A5.3 5.3 0 0 1 22 8c0 4-3 7.5-10 13z' fill='#e0557c'/>`;
const two = <T,>(draw: (i: number) => T) => [0, 1].map(draw);
const stars = (x: number, y: number, s: number, step: number) => [0, 1, 2, 3, 4].map((i) => star(x + i * step, y, s));
const line = (x: number, y: number, w: number, h: number) => box(x, y, w, h, "#ecdcb6", h / 2);

/** A month with its taken days, and the chosen one marked. */
const month = (x: number, y: number, s: number, across: number, down: number, chosen: number, taken: number[] = []) => Array.from({ length: across * down }, (_, i) => box(x + (i % across) * s * 1.28, y + Math.floor(i / across) * s * 1.28, s, s, i === chosen ? "#c2415f" : taken.includes(i) ? "#e4cfd6" : "#ffffff", s * 0.26)).join("");
const PHONE_GLYPH = "M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3 19.5 19.5 0 0 1-6-6 19.8 19.8 0 0 1-3-8.7A2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8.1 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2z";
const PRICE = shots("Сторінка з ціною", "#fde1ea", {
  card: [bouquet(120, 14, 128, 5), text(276, 70, 40, "2 450 ₴", INK, BOLD), box(278, 90, 150, 34, "#c2415f", 11)],
  half: [bouquet(14, 6, 70, 5), text(92, 38, 19, "2 450 ₴", INK, BOLD), box(92, 48, 68, 18, "#c2415f", 6)],
  pill: [bouquet(9, 3, 29, 5), text(44, 22.5, 15.5, "2 450 ₴", INK, BOLD)],
  bead: [bouquet(6, 4, 26, 5), text(34, 21.5, 11.5, "2 450 ₴", INK, BOLD)],
  strip: [bouquet(5, 5, 39, 5), text(49, 29.5, 15.5, "2 450 ₴", INK, BOLD)],
});
const GIFTS = shots("Список бажань", "#f7fbef", {
  card: two((i) => { const y = 14 + i * 66; return box(100, y, 356, 58, "#ffffff", 14) + bouquet(110, y + 2, 52, i + 1) + text(180, y + 38, 25, ["Лаванда", "Піони"][i]!, INK, BOLD) + heart(406, y + 13, 32); }),
  half: two((i) => box(8 + i * 84, 7, 78, 48, "#ffffff", 12) + bouquet(12 + i * 84, 11, 40, i + 1) + heart(56 + i * 84, 19, 24)),
  pill: two((i) => bouquet(9 + i * 54, 3, 28, i + 1) + heart(38 + i * 54, 8, 18)),
  bead: [bouquet(13, 3, 28, 1), heart(46, 6, 22)],
  strip: two((i) => bouquet(5 + i * 58, 7, 34, i + 1) + heart(40 + i * 58, 15, 18)),
});
const REVIEW = shots("Відгук із фото", "#fdf3da", {
  card: [box(100, 14, 132, 150, "#fbe2b4", 14), bouquet(108, 20, 116, 1), ...stars(252, 22, 36, 42), line(254, 78, 200, 12), line(254, 100, 200, 12), line(254, 122, 120, 12)],
  wide: [box(76, 8, 84, 68, "#fbe2b4", 12), bouquet(87, 11, 62, 1), ...stars(176, 14, 28, 34), line(178, 52, 164, 8), line(178, 66, 104, 8)],
  pill: [bouquet(8, 3, 28, 1), ...stars(40, 10, 14, 14.4)],
  bead: stars(8, 10, 13.5, 13.7),
  strip: [bouquet(5, 6, 36, 1), ...stars(44, 17, 13.5, 14.2)],
});
const FOUR = shots("Чотири букети в ряд", "#ffffff", {
  done: [0, 1, 2, 3].map((i) => box(5 + (i % 2) * 67, 5 + (i >> 1) * 47, 63, 43, ["#fbe3e9", "#e8e3fa", "#fdeacf", "#dfeedd"][i]!, 9) + bouquet(17 + (i % 2) * 67, 7 + (i >> 1) * 47, 39, i)),
});
const RECEIPT = shots("Один чек на пошті", "#d9f0ec", {
  done: [box(17, 11, 106, 100, "#ffffff", 11), text(70, 44, 21, "Ваш чек", SOFT, MID), text(70, 78, 28, "890 ₴", INK, `${BOLD} ${MID}`)],
});

const CALLING = shots("Набір номера", "#dcebc6", { done: [box(17, 11, 106, 100, "#ffffff", 11), `<circle cx='70' cy='55' r='32' fill='#5b8f2f'/><path transform='translate(53.5 38.5) scale(1.375)' d='${PHONE_GLYPH}' fill='#ffffff'/>`] });

/** The picture of a task on the board, by the first frame of the stage that stands for it (`pictureOf`). */
export const SHOTS: Record<string, Shots> = { "price-whole": PRICE, gifts: GIFTS, stars: REVIEW, four: FOUR, receipt: RECEIPT, "call-phone": CALLING };
/** Whether a task has a picture for this shape. */

/* ---------- the frames an agent listed: a phone's page, 240 by 300 ---------- */

/** `words` is off for a small one: its words would be too small to read there. */
type Page = (words: boolean) => string;
const W = 240, H = 300;
const said = (words: boolean, x: number, y: number, size: number, line: string, fill = INK, more = "") => (words ? text(x, y, size, line, fill, more) : box(more === MID ? x - line.length * size * 0.22 : x, y - size * 0.62, line.length * size * 0.44, size * 0.5, fill === "#ffffff" ? "#f3d3da" : "#d9d2d8", size * 0.25));
const button = (words: boolean, y: number, line: string) => box(20, y, 200, 38, "#c2415f", 12) + said(words, 120, y + 25, 16, line, "#ffffff", MID);
const price = (cut: boolean): Page => (words) => box(20, 18, 200, 190, "#fde1ea", 18) + bouquet(40, 24, 160, 5) + said(words, 20, 236, 17, "Ніжність") + (words ? `<svg x='140' y='214' width='${cut ? 56 : 90}' height='34'>${text(0, 22, 17, "2 450 ₴", INK, BOLD)}</svg>` : box(150, 226, cut ? 40 : 70, 9, "#8c8790", 4)) + (cut ? box(134, 212, 70, 34, "none", 9, "stroke='#c2415f' stroke-width='3'") : "") + button(words, 252, "Замовити");
const PAGES: Record<string, [string, string, Page]> = {
  "page-photo": ["Великі фото", "#fff6f8", (words) => box(0, 0, W, 214, "#fde1ea") + bouquet(26, 14, 188, 5) + said(words, 20, 240, 18, "Весільні букети", INK, BOLD) + button(words, 254, "Обрати")],
  "page-grid": ["Сітка букетів", "#fff6f8", (words) => said(words, 20, 34, 18, "Весільні букети", INK, BOLD) + [0, 1, 2, 3].map((i) => box(20 + (i % 2) * 104, 52 + (i >> 1) * 116, 96, 106, PANELS[i % 3]!, 14) + bouquet(32 + (i % 2) * 104, 62 + (i >> 1) * 116, 72, [5, 2, 1, 0][i]!)).join("")],
  "page-dark": ["Темна сторінка", "#2a2030", (words) => bouquet(36, 22, 168, 3) + said(words, 120, 224, 18, "Весільні букети", "#ffffff", MID) + button(words, 246, "Обрати")],
  "page-phone": ["Сторінка на телефоні", "#fff6f8", (words) => box(0, 0, W, 150, "#fde1ea") + bouquet(56, 10, 128, 5) + said(words, 20, 180, 18, "Весільні букети", INK, BOLD) + [0, 1, 2].map((i) => box(20 + i * 70, 196, 62, 88, PANELS[i]!, 12) + bouquet(25 + i * 70, 212, 52, KINDS[i]!)).join("")],
  "price-cut": ["Ціна обрізана", "#ffffff", price(true)],
  "price-whole": ["Ціна вміщується", "#ffffff", price(false)],
  "date-form": ["Заявка", "#fff6f8", (words) => said(words, 20, 34, 18, "День весілля", INK, BOLD) + box(12, 48, 216, 150, "#fde1ea", 16) + month(24, 60, 21, 7, 4, 11, [2, 9, 20]) + box(20, 210, 200, 32, "#ffffff", 10, "stroke='#e4cfd6'") + said(words, 32, 231, 14, "Телефон", SOFT) + button(words, 250, "Надіслати")],
  "date-twice": ["Один день двічі", "#fff6f8", (words) => [0, 1].map((i) => box(14, 16 + i * 138, 212, 126, "#ffffff", 16, "stroke='#eed6dd'") + bouquet(24, 34 + i * 138, 74, [5, 2][i]!) + said(words, 112, 66 + i * 138, 17, "14 червня", INK, BOLD) + said(words, 112, 92 + i * 138, 17, ["Пара 1", "Пара 2"][i]!, SOFT) + `<circle cx='202' cy='${40 + i * 138}' r='10' fill='#c2415f'/>`).join("")],
  "date-sent": ["Без відповіді", "#fff6f8", (words) => box(20, 24, 200, 40, "#ffffff", 12, "stroke='#eed6dd'") + said(words, 34, 50, 16, "14 червня", INK) + box(20, 74, 200, 40, "#ffffff", 12, "stroke='#eed6dd'") + box(20, 128, 200, 120, "none", 14, "stroke='#c2415f' stroke-width='3' stroke-dasharray='8 7'") + button(words, 254, "Надіслати")],
  "call-phone": ["Набір номера", "#f3f9ea", (words) => box(20, 24, 200, 118, "#ffffff", 16) + said(words, 120, 62, 17, "Магазин на розі", INK, MID) + said(words, 120, 102, 18, "Відчинено", SOFT, MID) + `<circle cx='120' cy='214' r='46' fill='#5b8f2f'/><path transform='translate(96 190) scale(2)' d='${PHONE_GLYPH}' fill='#ffffff'/>`],
  "colour-dots": ["Кола над букетами", "#ffffff", () => DOTS.map((fill, i) => `<circle cx='${32 + i * 35}' cy='38' r='${i === 1 ? 15 : 12}' fill='${fill}' stroke='${i === 1 ? INK : "#e3dce6"}' stroke-width='${i === 1 ? 3 : 1}'/>`).join("") + [0, 1, 2, 3].map((i) => box(20 + (i % 2) * 104, 68 + (i >> 1) * 112, 96, 102, "#f3eefb", 14) + bouquet(32 + (i % 2) * 104, 76 + (i >> 1) * 112, 72, 2)).join("")],
  "colour-side": ["Смуга збоку", "#ffffff", () => DOTS.map((fill, i) => box(16, 18 + i * 45, i === 1 ? 44 : 34, 38, fill, 10, `stroke='${i === 1 ? INK : "#e3dce6"}' stroke-width='${i === 1 ? 3 : 1}'`)).join("") + [0, 1].map((i) => box(74, 18 + i * 136, 150, 126, "#f3eefb", 16) + bouquet(98, 28 + i * 136, 102, 2)).join("")],
};
const DOTS = ["#e8577e", "#7a62d6", "#f0a53a", "#ffffff", "#d9434b", "#fbd5e2"];
const sheet = (id: string, words: boolean) => { const [name, page, body] = PAGES[id]!; return svg(W, H, box(0, 0, W, H, page) + body(words), name); };
/** A frame at its size with words, and a small one, under 176 px across, without. */
export const frame = (id: string, small = false) => sheet(id, !small);
