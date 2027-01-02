import { redactSecrets } from "@/lib/review";

const INDENTED_CODE_BLOCK = /(?:^|\n)(?:(?: {4}|\t)[^\n]*(?:\n|$))+/g;

/**
 * The read-aloud providers on offer, in menu order, with their display names.
 * The speech routes accept exactly these ids, and `ttsBackendInfo` lists one
 * option for each. Fish Audio was taken off on 2026-12-11 when its free period
 * ended; a choice saved for it reads as no choice.
 */
const TTS_PROVIDER_NAMES = { openai: "OpenAI", elevenlabs: "ElevenLabs", soniox: "Soniox" } as const;
export type TtsBackend = keyof typeof TTS_PROVIDER_NAMES;
export const TTS_BACKENDS = Object.keys(TTS_PROVIDER_NAMES) as readonly TtsBackend[];

/** Display name of a read-aloud provider; an unknown id is shown as it came. */
export function ttsProviderName(id: string): string {
  return Object.hasOwn(TTS_PROVIDER_NAMES, id) ? TTS_PROVIDER_NAMES[id as TtsBackend] : id;
}

/** Per-request ceiling: one synthesis chunk never exceeds this. */
export const MAX_TTS_TEXT_LENGTH = 4000;

/** Marks a terminal provider response, including statuses the client usually retries. */
export const TTS_PROVIDER_REFUSAL_HEADER = "x-tts-provider-refusal";

/**
 * Ceiling for a whole read-aloud (issue #1022). Chunking replaced the old
 * "speak the first 4000 characters" slice, so a long message is now read in
 * full; this is only the point at which the control refuses out loud rather
 * than quietly eating the tail.
 */
export const MAX_TTS_MESSAGE_LENGTH = 20_000;

function stripFencedCodeBlocks(markdown: string): string {
  const kept: string[] = [];
  let fence: { char: "`" | "~"; length: number } | null = null;
  for (const line of markdown.split("\n")) {
    if (fence) {
      const closer = line.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/)?.[1];
      if (closer?.[0] === fence.char && closer.length >= fence.length) fence = null;
      continue;
    }
    const opener = line.match(/^[ \t]*(`{3,}|~{3,})/)?.[1];
    if (opener) {
      fence = { char: opener[0] as "`" | "~", length: opener.length };
      kept.push("");
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n");
}

/** Leaves only the prose that is useful when an assistant answer is spoken. */
export function spokenAnswerText(markdown: string): string {
  const normalized = stripFencedCodeBlocks(markdown)
    .replace(INDENTED_CODE_BLOCK, "\n")
    .replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/gi, "\n")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<([a-z][\w-]*)\b(?=[^>]*(?:\shidden(?=\s|=|>)|aria-hidden\s*=\s*["']?true))[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/`+[^`\n]+`+/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s*\|.*\|\s*$/gm, " table omitted ")
    .replace(/<[^>]+>/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)/gm, "")
    .replace(/[*~]{1,3}/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return redactSecrets(normalized);
}

/** Providers decoded as streamed 24 kHz signed little-endian PCM. */
export function isPcmTtsBackend(id: string | undefined): boolean {
  return id === "openai" || id === "soniox" || id === "elevenlabs";
}
