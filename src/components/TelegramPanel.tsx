"use client";

import type { TelegramBotState } from "@/hooks/useTelegramBot";
import type { TelegramConnectionState } from "@/hooks/useTelegramConnection";
import type { TelegramReportsState } from "@/hooks/useTelegramReports";

import { TelegramBotRow } from "./settings/TelegramSection";
import { TelegramAccount } from "./TelegramAccount";
import { TelegramPanelShell } from "./TelegramPanelShell";

export type TelegramPanelProps = { state: TelegramConnectionState; reports?: TelegramReportsState; bot?: TelegramBotState; onClose: () => void };

export function TelegramPanel(props: TelegramPanelProps) {
  return (
    <TelegramPanelShell {...props}>
      <TelegramPanelBody {...props} />
    </TelegramPanelShell>
  );
}

export function TelegramPanelBody({ state, reports, bot, onClose }: TelegramPanelProps) {
  return (
    <div className="flex flex-col gap-2 px-3 py-2.5">
      <TelegramAccount state={state} reports={reports} onClose={onClose} />
      {bot ? <TelegramBotRow state={bot} onOpen={onClose} /> : null}
    </div>
  );
}
