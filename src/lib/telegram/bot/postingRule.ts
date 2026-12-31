import type { TelegramBotErrorCode, TelegramChatType } from "./contracts";

/*
 * Who agents may write to through the bot, in one place
 * (docs/design/telegram-bot-account.md, Decision 5).
 *
 * A private chat takes agent posts by default: the person opened the bot, and
 * nothing more is asked. A group, supergroup or channel takes them only once
 * the operator switched "Agents may post" on. The switch on a private chat is
 * a block, stored as an alias with posting off. That is how a chat turned off
 * by hand was always stored, so no row changes meaning on upgrade, and an
 * older release reading the same file refuses the same chat.
 */

export type StoredPostingSwitch = { type: string; alias: string | null; post_allowed: number };

/** The one rule. `ChatRow.postAllowed` carries its answer everywhere else. */
export function agentsMayPost({ type, alias, post_allowed }: StoredPostingSwitch): boolean {
  return type === "private" ? post_allowed === 1 || alias === null : post_allowed === 1 && alias !== null;
}

/** Why an agent may not post in a chat, or null when the switch allows it. */
export function postRefusal(chat: { type: TelegramChatType; title: string; postAllowed: boolean }): { code: TelegramBotErrorCode; reason: string } | null {
  if (chat.postAllowed) return null;
  return { code: "chat_not_allowed", reason: chat.type === "private"
    ? `the operator turned posting off for the private chat with ${chat.title}; only the operator can turn "Agents may post" on again, in the Telegram panel`
    : `the operator has not allowed posting to ${chat.title}; ask them to switch "Agents may post" on for it in the Telegram panel` };
}

/** Whether a project's reports may be pointed at a chat. That stays the
    operator's setup: a private chat open to agents by default has no name yet,
    and becomes a report destination only once the operator set it up. */
export function reportsMayGoTo(chat: { type?: unknown; alias?: unknown; postAllowed?: unknown }): boolean {
  return chat.postAllowed === true && !(chat.type === "private" && chat.alias === null);
}

const PRESS_START = "The only cure is on their side: they open the bot in Telegram and press Start";

export const PERSON_NEVER_STARTED = `this person has never opened the bot, or the id is not theirs, so Telegram lets the bot send them nothing. ${PRESS_START}`;
export const PERSON_BLOCKED_BOT = `this person blocked the bot, so Telegram delivers nothing to them. ${PRESS_START}`;

/** What Telegram's refusal means in a private chat, or null when it is about
    something else (a deleted account, the content of the post). */
export function personRefusal(status: number | null, description: string | null): string | null {
  const text = description ?? "";
  if (status === 403 && /blocked by the user/i.test(text)) return PERSON_BLOCKED_BOT;
  if (status === 403 && /can't initiate conversation/i.test(text)) return PERSON_NEVER_STARTED;
  if (status === 400 && /chat not found/i.test(text)) return PERSON_NEVER_STARTED;
  return null;
}
