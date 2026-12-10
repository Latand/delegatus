"use client";

import { useMemo } from "react";

import { useConversationRole } from "@/components/brand/RoleAvatar";
import { useLocale, type Locale, type TFunction } from "@/lib/i18n";
import { roleKey, seatTranslator } from "@/lib/seatWords";

/** `useLocale` for the surfaces of `project`'s seat: the words naming its holder follow the project (`seatWords`). */
export function useSeatLocale(project: string | null | undefined): { locale: Locale; t: TFunction } {
  const { locale, t } = useLocale();
  return { locale, t: useMemo(() => seatTranslator(t, project), [t, project]) };
}

/** `useLocale` for a feed's own rows: the words follow the role the surface gave the conversation. */
export function useFeedSeatLocale(): { locale: Locale; t: TFunction } {
  const { locale, t } = useLocale();
  const role = useConversationRole();
  return { locale, t: useMemo<TFunction>(() => (role === "legatus" ? (key, params) => t(roleKey(role, key), params) : t), [t, role]) };
}
