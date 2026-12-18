import { PRODUCT_NAME } from "@/lib/brand";

/* The consent page and the error page of /oauth/authorize. Plain server HTML:
   no script, no external asset, never framed. */

export type ConsentLocale = "en" | "uk";

export function consentLocale(acceptLanguage: string | null): ConsentLocale {
  /* The most preferred tag decides; ties keep the header's order. */
  const tags = (acceptLanguage ?? "").split(",").map((part, index) => {
    const [tag = "", ...params] = part.trim().split(";");
    const q = Number(params.find((param) => param.trim().startsWith("q="))?.trim().slice(2) ?? 1);
    return { tag: tag.trim().toLowerCase(), q: Number.isFinite(q) ? q : 0, index };
  }).filter((entry) => entry.tag && entry.q > 0).sort((a, b) => b.q - a.q || a.index - b.index);
  return tags[0]?.tag.split("-")[0] === "uk" ? "uk" : "en";
}

const TEXT = {
  en: {
    title: "Connect an application",
    asks: (client: string) => `<strong>${client}</strong> asks to read ${PRODUCT_NAME} on your behalf.`,
    as: (member: string) => `Signed in as <strong>${member}</strong>.`,
    reads: "It will be able to read, in the projects you can open:",
    items: ["the board: projects, cards, what waits on the owner", "Legatus decisions and status, the orchestrator's messages", "lifecycle events, deployments and pull requests"],
    never: "It cannot change anything: no messages, no tasks, no launches.",
    unverified: "The application named itself; this name is not verified.",
    verified: (host: string) => `The application is published at <strong>${host}</strong>.`,
    redirect: (target: string) => `After you answer, you return to <strong>${target}</strong>.`,
    revoke: "You can disconnect it at any time under Team → Sessions → Connected applications.",
    allow: "Allow read access",
    deny: "Deny",
    errorTitle: "This connection request cannot be used",
  },
  uk: {
    title: "Підключення застосунку",
    asks: (client: string) => `<strong>${client}</strong> просить доступ на читання до ${PRODUCT_NAME} від вашого імені.`,
    as: (member: string) => `Ви ввійшли як <strong>${member}</strong>.`,
    reads: "У проєктах, які ви можете відкрити, він зможе читати:",
    items: ["дошку: проєкти, картки, що чекає на власника", "рішення й стан Legatus, повідомлення оркестратора", "події життєвого циклу, деплої й pull request-и"],
    never: "Змінити він нічого не зможе: жодних повідомлень, задач чи запусків.",
    unverified: "Цю назву застосунок дав собі сам; вона не перевірена.",
    verified: (host: string) => `Застосунок опублікований на <strong>${host}</strong>.`,
    redirect: (target: string) => `Після відповіді ви повернетеся на <strong>${target}</strong>.`,
    revoke: "Відключити його можна будь-коли: Команда → Сеанси → Підключені застосунки.",
    allow: "Дозволити читання",
    deny: "Відмовити",
    errorTitle: "Цей запит на підключення не можна використати",
  },
} as const;

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}

const STYLE = `
  :root { color-scheme: light dark; --bg: #f6f6f4; --card: #fff; --text: #1d1d1b; --muted: #6b6b66; --accent: #2f5bd3; --border: #e2e2dd; }
  @media (prefers-color-scheme: dark) { :root { --bg: #161615; --card: #20201e; --text: #ececea; --muted: #a2a29c; --accent: #7d9cf0; --border: #34342f; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--text);
    font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; padding: 16px; }
  main { width: 100%; max-width: 440px; background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 24px; }
  h1 { font-size: 19px; margin: 0 0 12px; }
  p { margin: 0 0 10px; }
  ul { margin: 0 0 12px; padding-left: 20px; }
  .muted { color: var(--muted); font-size: 13px; }
  .actions { display: flex; gap: 10px; margin-top: 18px; }
  button { flex: 1; font: inherit; font-weight: 600; border-radius: 9px; padding: 10px 12px; cursor: pointer; border: 1px solid var(--border); background: transparent; color: var(--text); }
  button.allow { background: var(--accent); border-color: var(--accent); color: #fff; }
`;

function page(locale: ConsentLocale, title: string, body: string): string {
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<meta name="referrer" content="same-origin"><title>${escapeHtml(title)} · ${escapeHtml(PRODUCT_NAME)}</title><style>${STYLE}</style></head>`
    + `<body><main>${body}</main></body></html>`;
}

export const CONSENT_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  /* same-origin, never no-referrer: under no-referrer a browser may send
     `Origin: null` with the consent form's POST, which the origin rule
     refuses. A cross-origin navigation still carries no referrer. */
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
};

export interface ConsentView {
  locale: ConsentLocale;
  clientName: string;
  /** The host that publishes a metadata document client, or null for a registered one. */
  clientHost: string | null;
  redirectTarget: string;
  memberName: string;
  fields: Record<string, string>;
}

export function consentPage(view: ConsentView): string {
  const t = TEXT[view.locale];
  const hidden = Object.entries(view.fields).map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`).join("");
  return page(view.locale, t.title, `<h1>${escapeHtml(t.title)}</h1>`
    + `<p>${t.asks(escapeHtml(view.clientName))}</p>`
    + `<p class="muted">${view.clientHost ? t.verified(escapeHtml(view.clientHost)) : escapeHtml(t.unverified)}</p>`
    + `<p>${t.as(escapeHtml(view.memberName))}</p>`
    + `<p>${escapeHtml(t.reads)}</p><ul>${t.items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`
    + `<p><strong>${escapeHtml(t.never)}</strong></p>`
    + `<p class="muted">${t.redirect(escapeHtml(view.redirectTarget))}</p>`
    + `<p class="muted">${escapeHtml(t.revoke)}</p>`
    + `<form method="post" action="/oauth/authorize">${hidden}<div class="actions">`
    + `<button type="submit" name="decision" value="deny">${escapeHtml(t.deny)}</button>`
    + `<button type="submit" name="decision" value="allow" class="allow">${escapeHtml(t.allow)}</button></div></form>`);
}

export function errorPage(locale: ConsentLocale, message: string): string {
  const t = TEXT[locale];
  return page(locale, t.errorTitle, `<h1>${escapeHtml(t.errorTitle)}</h1><p class="muted">${escapeHtml(message)}</p>`);
}
