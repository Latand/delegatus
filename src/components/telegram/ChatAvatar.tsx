"use client";

import { useState } from "react";

import { MemberAvatar } from "@/components/team/MemberAvatar";
import { MEMBER_COLORS, type MemberColor } from "@/lib/team/contract";

/**
 * A Telegram chat's mark in the report-group picker: the chat's own photo,
 * which `GET /api/telegram/bot/avatar` reads through the bot on the server,
 * over the team's lettered circle (`MemberAvatar`) in a colour the chat key
 * picks. The circle is drawn first and stays until the photo has loaded, so a
 * slow, missing or refused photo shows the letter, never a broken image; the
 * box is a fixed size either way, so nothing moves when the photo lands.
 * Decoration beside the chat's name, so hidden from assistive technology.
 */

/** A stable colour for a chat key (FNV-1a over its UTF-16 units). */
export function chatAvatarColor(key: string): MemberColor {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return MEMBER_COLORS[hash % MEMBER_COLORS.length]!;
}

/** The first letter of a chat's name, uppercased; a whole emoji or
    surrogate pair stays one letter. */
export function chatAvatarLetter(name: string): string {
  const first = Array.from(name.replace(/^[^\p{L}\p{N}\p{Extended_Pictographic}]+/u, ""))[0] ?? Array.from(name.trim())[0];
  return first ? first.toLocaleUpperCase() : "?";
}

export function chatAvatarUrl(chat: string): string {
  return `/api/telegram/bot/avatar?chat=${encodeURIComponent(chat)}`;
}

export function ChatAvatar({ chat, name, size }: { chat: string; name: string; size: number }) {
  /* Keyed by chat so a row that changes chats starts over. */
  const [state, setState] = useState<{ chat: string; status: "loading" | "photo" | "placeholder" }>({ chat, status: "loading" });
  const status = state.chat === chat ? state.status : "loading";
  return (
    <span
      aria-hidden
      data-chat-avatar={status}
      className="relative inline-flex shrink-0 overflow-hidden rounded-full"
      style={{ width: size, height: size }}
    >
      {status === "photo" ? null : <MemberAvatar name={name} initials={chatAvatarLetter(name)} color={chatAvatarColor(chat)} size={size} />}
      {status === "placeholder" ? null : (
        // eslint-disable-next-line @next/next/no-img-element -- a same-origin route's bytes at a fixed size; next/image's optimizer would fetch it again server-side.
        <img
          key={chat}
          src={chatAvatarUrl(chat)}
          alt=""
          width={size}
          height={size}
          decoding="async"
          draggable={false}
          onLoad={(event) => setState({ chat, status: event.currentTarget.naturalWidth > 0 ? "photo" : "placeholder" })}
          onError={() => setState({ chat, status: "placeholder" })}
          className={`absolute inset-0 h-full w-full rounded-full object-cover ${status === "photo" ? "" : "opacity-0"}`}
        />
      )}
    </span>
  );
}
