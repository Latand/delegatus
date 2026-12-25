"use client";

import type { MessageSender } from "@/lib/team/contract";

import { MemberAvatar } from "./MemberAvatar";

/**
 * Who sent a human message, over its first word (sign-in-and-team §6.7, D10):
 * the name starts on the text's own edge and the avatar stands before it, in
 * the margin the block keeps there. A long name wraps and is never cut. Drawn
 * on every human message in a team, the viewer's own included, so a shared
 * screen reads the same for everyone.
 */
export function SenderLine({ sender, mobile }: { sender: MessageSender; mobile: boolean }) {
  return (
    <div data-message-sender={sender.memberId} className="tl-own-sender">
      <MemberAvatar name={sender.name} initials={sender.initials} color={sender.color} size={mobile ? 14 : 16} />
      <span className="block text-label font-semibold text-secondary">{sender.name}</span>
    </div>
  );
}
