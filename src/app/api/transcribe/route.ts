import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import mediaTypes from "mime-db/db.json";
import { NextRequest, NextResponse } from "next/server";

import { resolveService } from "@/lib/openaiServices/policy";
import { openAiTranscribe } from "@/lib/transcribe/openai";
import { readCodexAuth } from "@/lib/codexAuth";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { callTranscribe } from "@/lib/transcribe/chatgpt";
import { elevenLabsTranscribe } from "@/lib/transcribe/elevenlabs";
import { hasTranscript, transcriptionLanguage, transcriptionResult } from "@/lib/transcribe/languages";
import { localTranscribe } from "@/lib/transcribe/local";
import { sonioxTranscribe } from "@/lib/transcribe/soniox";
import type { TranscribeResponse } from "@/lib/transcribe/types";
import type { ApiError } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_AUDIO_BYTES = 16 * 1024 * 1024;

// Prefer the recording format over the database's first alias (e.g. .weba for WebM).
const AUDIO_SUFFIXES = new Map([
  ["audio/x-pn-wav", ".wav"],
  ["audio/vnd.wave", ".wav"],
  ["audio/webm", ".webm"],
  ["audio/ogg", ".ogg"],
  ["audio/opus", ".opus"],
  ["audio/mp4", ".mp4"],
  ["audio/x-mp4", ".mp4"],
  ["audio/m4a", ".m4a"],
  ["audio/mpeg", ".mp3"],
  ["audio/x-mp3", ".mp3"],
  ["audio/aac", ".aac"],
  ["audio/flac", ".flac"],
  ["audio/aiff", ".aiff"],
  ["audio/x-aiff", ".aiff"],
  ["audio/3gpp", ".3gp"],
  ["audio/3gpp2", ".3g2"],
  // Additional audio extensions listed in the system MIME table but missing in mime-db.
  ["audio/32kadpcm", ".726"],
  ["audio/ac3", ".ac3"],
  ["audio/amr-wb", ".awb"],
  ["audio/annodex", ".axa"],
  ["audio/asc", ".acn"],
  ["audio/atrac-advanced-lossless", ".aal"],
  ["audio/atrac-x", ".atx"],
  ["audio/atrac3", ".at3"],
  ["audio/csound", ".csd"],
  ["audio/dls", ".dls"],
  ["audio/evrc", ".evc"],
  ["audio/evrc-qcp", ".qcp"],
  ["audio/evrcb", ".evb"],
  ["audio/evrcnw", ".enw"],
  ["audio/evrcwb", ".evw"],
  ["audio/ilbc", ".lbc"],
  ["audio/l16", ".l16"],
  ["audio/mhas", ".mhas"],
  ["audio/mpegurl", ".m3u"],
  ["audio/prs.sid", ".sid"],
  ["audio/smv", ".smv"],
  ["audio/sofa", ".sofa"],
  ["audio/sp-midi", ".mid"],
  ["audio/usac", ".loas"],
  ["audio/vnd.audiokoz", ".koz"],
  ["audio/vnd.dolby.mlp", ".mlp"],
  ["audio/vnd.everad.plj", ".plj"],
  ["audio/vnd.nortel.vbk", ".vbk"],
  ["audio/vnd.presonus.multitrack", ".multitrack"],
  ["audio/vnd.sealedmedia.softseal.mpeg", ".smp3"],
  ["audio/x-gsm", ".gsm"],
  ["audio/x-scpls", ".pls"],
  ["audio/x-sd2", ".sd2"],
]);

const formats = mediaTypes as Record<string, { extensions?: string[] }>;

// Bun can drop the part type for extensions it does not recognize. Only
// look up known audio formats, and never use the supplied suffix as a path.
const audioBySuffix = new Map<string, string>();
for (const [mime, format] of Object.entries(formats)) {
  if (!mime.startsWith("audio/")) continue;
  for (const ext of format.extensions ?? []) audioBySuffix.set(`.${ext}`, mime);
}
for (const [mime, suffix] of AUDIO_SUFFIXES) {
  if (!audioBySuffix.has(suffix)) audioBySuffix.set(suffix, mime);
}

function audioSuffix(mime: string): string {
  const preferred = AUDIO_SUFFIXES.get(mime);
  if (preferred) return preferred;
  const extension = formats[mime]?.extensions?.[0];
  return extension && /^[a-z0-9]+$/.test(extension) ? `.${extension}` : ".bin";
}

export async function POST(req: NextRequest): Promise<NextResponse<TranscribeResponse | ApiError>> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "expected multipart/form-data with a file field" }, { status: 400 });
  }
  const file = form.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "missing audio file in the file field" }, { status: 400 });
  }
  if (file.size > MAX_AUDIO_BYTES) {
    return NextResponse.json({ error: "audio is too large (16 MB limit)" }, { status: 413 });
  }
  // Audio-only recordings can carry a video container MIME. In particular,
  // Bun infers video/webm from dictation.webm when parsing multipart uploads.
  const type = file.type.split(";")[0].trim().toLowerCase();
  const containerAudioType = new Map([
    ["video/webm", "audio/webm"],
    ["video/ogg", "audio/ogg"],
    ["video/mp4", "audio/mp4"],
  ]).get(type);
  if (type && !/^audio\/[a-z0-9!#$&^_.+-]+$/.test(type) && !containerAudioType) {
    return NextResponse.json({ error: "expected audio" }, { status: 415 });
  }
  const mime = containerAudioType || type || audioBySuffix.get(path.extname(file.name).toLowerCase()) || "audio/webm";
  const rawLanguage = form.get("language");
  const language = transcriptionLanguage(rawLanguage);
  const resolution = resolveService("dictation");
  const backend = resolution.effective;
  // The composer may receive this response on Stop or on a stored retry.
  // Keep credentials, configuration paths and provider diagnostics out of both.
  if (backend === "openai" || backend === "elevenlabs" || backend === "soniox") {
    const key = resolution.apiKey;
    if (!key) return NextResponse.json({ error: "missing transcription key" }, { status: 503 });
    try {
      if (backend === "openai") return NextResponse.json(await openAiTranscribe(key, new File([file], file.name, { type: mime }), language));
      const transcribe = backend === "elevenlabs" ? elevenLabsTranscribe : sonioxTranscribe;
      return NextResponse.json(await transcribe(key, file, language));
    } catch {
      return NextResponse.json({ error: "transcription unavailable" }, { status: 502 });
    }
  }

  // Never interpolate a client filename or an unknown subtype into the path.
  const suffix = audioSuffix(mime);
  const tmpPath = path.join(os.tmpdir(), `viewer-dictation-${randomUUID()}${suffix}`);
  try {
    await fs.writeFile(tmpPath, Buffer.from(await file.arrayBuffer()), { mode: 0o600 });

    if (backend === "local") {
      const result = await localTranscribe(tmpPath, language);
      return NextResponse.json(result);
    }

    const auth = readCodexAuth();
    if (!auth) {
      return NextResponse.json(
        { error: "ChatGPT sign-in required" },
        { status: 503 },
      );
    }
    const upstream = await callTranscribe(auth, tmpPath, mime, language);
    if (upstream.status === 401) {
      return NextResponse.json({ error: "ChatGPT session expired" }, { status: 502 });
    }
    if (upstream.status !== 200) {
      return NextResponse.json({ error: `transcription backend: HTTP ${upstream.status || "0 (network)"}` }, { status: 502 });
    }
    const json = JSON.parse(upstream.body) as { text?: unknown; language?: unknown; language_code?: unknown; languages?: Array<{ code?: unknown }> };
    if (!hasTranscript(json)) return NextResponse.json({ error: "invalid transcription response" }, { status: 502 });
    return NextResponse.json(transcriptionResult(json.text, [json.language, json.language_code, ...(Array.isArray(json.languages) ? json.languages.map(item => item?.code) : [])], language));
  } catch {
    return NextResponse.json({ error: "transcription unavailable" }, { status: 502 });
  } finally {
    await fs.rm(tmpPath, { force: true });
  }
}
