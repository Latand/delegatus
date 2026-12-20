import fs from "node:fs";
import path from "node:path";

import { withWaitCorrelation } from "@/lib/blockingWaits";
import { resolveService } from "@/lib/openaiServices/policy";
import { configFilePath } from "@/lib/configDir";
import { withFileTransactionAsync, withFileTransactionSync } from "@/lib/state/fileTransaction";
import { readElevenLabsApiKey, readSonioxApiKey } from "@/lib/transcribeBackend";
import { TTS_BACKENDS, type TtsBackend } from "@/lib/tts";

export { TTS_BACKENDS, type TtsBackend };

export interface TtsBackendOption {
  id: TtsBackend;
  available: boolean;
  keyPath: string;
  model: string;
  voice: string;
  voiceLockedByEnv?: boolean;
  voiceList: boolean;
  cap: number;
  /** Soniox requires the language of the input text on every request; the
      other providers infer it from the text. */
  language?: string;
}

export interface TtsBackendInfo {
  backend: TtsBackend;
  requested?: TtsBackend;
  held?: boolean;
  lockedByEnv: boolean;
  options: TtsBackendOption[];
}

/** A saved or configured id that is no longer offered (Fish Audio, retired
    2026-12-11) fails this check, so it reads as no choice and the default
    provider speaks; the saved file is left as it is. */
export function isTtsBackend(value: unknown): value is TtsBackend {
  return typeof value === "string" && (TTS_BACKENDS as readonly string[]).includes(value);
}

function readFile(name: string): string | null {
  try {
    return fs.readFileSync(configFilePath(name), "utf8").trim() || null;
  } catch {
    return null;
  }
}

export function resolveTtsBackend(): TtsBackend { return resolveService("read").effective; }

export function nativeTtsBackend(): TtsBackend {
  const env = process.env.LLV_TTS_BACKEND?.trim().toLowerCase();
  if (isTtsBackend(env)) return env;
  const saved = readFile("tts-backend")?.toLowerCase();
  return isTtsBackend(saved) ? saved : "openai";
}

/* Each choice is written under its file's lock, which an install transfer
   holds while it writes the same file, so the two never interleave. */
function writeChoice(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  withFileTransactionSync(file, "the voice settings are busy", () => fs.writeFileSync(file, text));
}

// Keep the synchronous APIs for transfer/CLI callers. Async admission also
// registers queued writes, so a same-process sync writer refuses before it
// can block the event loop that must advance the queue.
function writeChoiceAsync(file: string, text: string): Promise<void> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withWaitCorrelation({ label: "voice-settings.write" }, () =>
    withFileTransactionAsync(file, "the voice settings are busy", () => fs.writeFileSync(file, text)));
}

export function writeTtsBackendAsync(backend: TtsBackend): Promise<void> {
  return writeChoiceAsync(configFilePath("tts-backend"), `${backend}\n`);
}

export function writeTtsVoiceAsync(backend: TtsBackend, voice: string): Promise<void> {
  if (!isTtsVoiceId(voice)) return Promise.reject(new Error("invalid voice id"));
  return writeChoiceAsync(configFilePath(`tts-voice-${backend}`), `${voice}\n`);
}

export function writeTtsBackend(backend: TtsBackend): void {
  writeChoice(configFilePath("tts-backend"), `${backend}\n`);
}

export function readOpenAiApiKey(): string | null {
  return process.env.OPENAI_API_KEY?.trim() || readFile("openai-api-key");
}

export function isTtsVoiceId(value: unknown): value is string {
  return typeof value === "string" && value === value.trim() && value.length > 0 && value.length <= 128 && !/[\p{Cc}\p{Zl}\p{Zp}]|[^\S ]/u.test(value);
}

export function writeTtsVoice(backend: TtsBackend, voice: string): void {
  if (!isTtsVoiceId(voice)) throw new Error("invalid voice id");
  writeChoice(configFilePath(`tts-voice-${backend}`), `${voice}\n`);
}

export function ttsBackendInfo(native = false): TtsBackendInfo {
  const env = process.env.LLV_TTS_BACKEND?.trim().toLowerCase();
  const resolution = native ? null : resolveService("read");
  return {
    backend: resolution?.effective ?? nativeTtsBackend(),
    ...(resolution ? { requested: resolution.requested, held: resolution.held } : {}),
    lockedByEnv: isTtsBackend(env),
    options: [
      {
        id: "openai",
        voiceList: false,
        voiceLockedByEnv: Boolean(process.env.LLV_TTS_OPENAI_VOICE?.trim()),
        available: readOpenAiApiKey() !== null,
        keyPath: configFilePath("openai-api-key"),
        model: openAiRealtimeModel(process.env.LLV_TTS_OPENAI_MODEL?.trim() || readFile("tts-model-openai")),
        voice: openAiRealtimeVoice(process.env.LLV_TTS_OPENAI_VOICE?.trim() || readFile("tts-voice-openai")),
        cap: 4000,
      },
      {
        id: "elevenlabs",
        voiceList: true,
        voiceLockedByEnv: Boolean(process.env.LLV_TTS_ELEVENLABS_VOICE?.trim()),
        available: readElevenLabsApiKey() !== null,
        keyPath: configFilePath("elevenlabs-api-key"),
        model: process.env.LLV_TTS_ELEVENLABS_MODEL?.trim() || readFile("tts-model-elevenlabs") || "eleven_v4_turbo",
        voice: process.env.LLV_TTS_ELEVENLABS_VOICE?.trim() || readFile("tts-voice-elevenlabs") || "JBFqnCBsd6RMkjVDRZzb",
        cap: 4000,
      },
      {
        id: "soniox",
        voiceList: true,
        voiceLockedByEnv: Boolean(process.env.LLV_TTS_SONIOX_VOICE?.trim()),
        available: readSonioxApiKey() !== null,
        keyPath: configFilePath("soniox-api-key"),
        model: process.env.LLV_TTS_SONIOX_MODEL?.trim() || readFile("tts-model-soniox") || "tts-rt-v2",
        voice: process.env.LLV_TTS_SONIOX_VOICE?.trim() || readFile("tts-voice-soniox") || "Adrian",
        language: process.env.LLV_TTS_SONIOX_LANGUAGE?.trim() || readFile("tts-language-soniox") || "en",
        cap: 4000,
      },
    ],
  };
}

export function activeTtsOption(): TtsBackendOption {
  const info = ttsBackendInfo();
  return info.options.find((option) => option.id === info.backend)!;
}

export const OPENAI_REALTIME_VOICES = ["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar"] as const;
function openAiRealtimeModel(model: string | null): string { return model?.startsWith("gpt-realtime") ? model : "gpt-realtime-2.1-mini"; }
function openAiRealtimeVoice(voice: string | null): string { return voice && (OPENAI_REALTIME_VOICES as readonly string[]).includes(voice) ? voice : "alloy"; }
