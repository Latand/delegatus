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
    manageAsks: (client: string) => `<strong>${client}</strong> asks to manage ${PRODUCT_NAME} on your behalf.`,
    actScope: "It can read the items below and take these actions wherever your current permissions allow.",
    actItems: ["send messages to project orchestrators and request seat rotation",
      "create and edit tasks, including text, status, deadlines and reasons, holds and notes",
      "answer decision forms and prototype reviews",
      "pause, resume, close or publish pipelines and retry a stage"],
    manageScopeOwner: "You are the owner, so it will be able to do everything you can do, in every project.",
    manageScopeMember: "It will be able to do what you can do, only in the projects of your workspaces.",
    manageItems: ["read the board, Legatus, conversations, events, deployments and pull requests", "create and change tasks, start and steer pipelines, answer forms",
      "send messages to agents and orchestrators, and use every other Delegatus tool your role allows"],
    manageWarning: "It will act as you: what it does is recorded under your name and cannot always be undone. Allow only an application you trust.",
    manageAllow: "Allow it to act for me",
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
    manageAsks: (client: string) => `<strong>${client}</strong> просить керувати ${PRODUCT_NAME} від вашого імені.`,
    actScope: "У межах ваших поточних прав застосунок зможе читати наведені дані й виконувати такі дії.",
    actItems: ["писати оркестраторам проєктів і запитувати ротацію їхніх місць",
      "створювати й редагувати задачі, змінювати текст, статус, термін і причину перенесення, очікування та примітку",
      "відповідати на форми рішень і оцінювати прототипи",
      "призупиняти, поновлювати, закривати й публікувати конвеєри та повторювати етап"],
    manageScopeOwner: "Ви власник, тож він зможе робити все, що можете ви, в усіх проєктах.",
    manageScopeMember: "Він зможе робити те, що можете ви, лише в проєктах ваших робочих просторів.",
    manageItems: ["читати дошку, Legatus, розмови, події, деплої й pull request-и", "створювати й змінювати задачі, запускати й вести конвеєри, відповідати на форми",
      "надсилати повідомлення агентам і оркестраторам та користуватися всіма іншими інструментами Delegatus, які дозволяє ваша роль"],
    manageWarning: "Він діятиме як ви: його дії записуються на ваше ім'я, і не все можна скасувати. Дозволяйте лише застосунку, якому довіряєте.",
    manageAllow: "Дозволити діяти від мого імені",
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
  /** The grant carries `delegatus.manage`: the application will act, not only read. */
  manage?: boolean;
  act?: boolean;
  /** The signed-in person is the owner, whose authority is installation-wide. */
  owner?: boolean;
  fields: Record<string, string>;
}

export function consentPage(view: ConsentView): string {
  const t = TEXT[view.locale];
  const hidden = Object.entries(view.fields).map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`).join("");
  const list = (items: readonly string[]) => `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`;
  const scope = view.act
    ? `<p>${escapeHtml(t.actScope)} (delegatus.act)</p>${list([...t.items, ...t.actItems])}<p><strong>${escapeHtml(t.manageWarning)}</strong></p>`
    : view.manage
    ? `<p>${escapeHtml(view.owner ? t.manageScopeOwner : t.manageScopeMember)}</p>${list(t.manageItems)}<p><strong>${escapeHtml(t.manageWarning)}</strong></p>`
    : `<p>${escapeHtml(t.reads)}</p>${list(t.items)}<p><strong>${escapeHtml(t.never)}</strong></p>`;
  return page(view.locale, t.title, `<h1>${escapeHtml(t.title)}</h1>`
    + `<p>${(view.manage || view.act ? t.manageAsks : t.asks)(escapeHtml(view.clientName))}</p>`
    + `<p class="muted">${view.clientHost ? t.verified(escapeHtml(view.clientHost)) : escapeHtml(t.unverified)}</p>`
    + `<p>${t.as(escapeHtml(view.memberName))}</p>`
    + scope
    + `<p class="muted">${t.redirect(escapeHtml(view.redirectTarget))}</p>`
    + `<p class="muted">${escapeHtml(t.revoke)}</p>`
    + `<form method="post" action="/oauth/authorize">${hidden}<div class="actions">`
    + `<button type="submit" name="decision" value="deny">${escapeHtml(t.deny)}</button>`
    + `<button type="submit" name="decision" value="allow" class="allow">${escapeHtml(view.manage || view.act ? t.manageAllow : t.allow)}</button></div></form>`);
}

export function errorPage(locale: ConsentLocale, message: string): string {
  const t = TEXT[locale];
  return page(locale, t.errorTitle, `<h1>${escapeHtml(t.errorTitle)}</h1><p class="muted">${escapeHtml(message)}</p>`);
}
