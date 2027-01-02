import { describe, expect, test } from "bun:test";

import {
  applySonioxFrame,
  sonioxLiveInitialState,
  sonioxStartRequest,
  SONIOX_FINALIZE_MESSAGE,
  SONIOX_LIVE_MODEL,
  SONIOX_LIVE_WS_URL,
} from "./sonioxLive";

/* Frames mirror the documented realtime schema
   (soniox.com/docs/stt/api-reference/websocket-api): a tokens array whose
   entries carry text/is_final, plus final_audio_proc_ms, total_audio_proc_ms,
   finished and a null error_code on every healthy frame. */
function frame(tokens: { text: string; is_final: boolean }[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    tokens,
    final_audio_proc_ms: 4800,
    total_audio_proc_ms: 5250,
    finished: false,
    error_code: null,
    ...extra,
  });
}

describe("Soniox realtime start request", () => {
  test("asks for raw PCM at the context's own rate, with endpoint detection", () => {
    expect(SONIOX_LIVE_WS_URL).toBe("wss://stt-rt.soniox.com/transcribe-websocket");
    expect(sonioxStartRequest({ token: "temp:ABC", sampleRate: 48_000 })).toEqual({
      api_key: "temp:ABC",
      model: SONIOX_LIVE_MODEL,
      audio_format: "pcm_s16le",
      sample_rate: 48_000,
      num_channels: 1,
      enable_endpoint_detection: true,
      language_hints: ["uk", "ru", "en"],
      language_hints_strict: true,
      enable_language_identification: true,
    });
  });

  test("keeps the allowed set despite caller hints, and rounds a fractional rate", () => {
    expect(sonioxStartRequest({ token: "t", sampleRate: 44_100.4, languageHints: ["be", "fr"] })).toMatchObject({
      sample_rate: 44_100,
      language_hints: ["uk", "ru", "en"],
      language_hints_strict: true,
    });
    expect(sonioxStartRequest({ token: "t", sampleRate: 16_000, languageHints: [] })).toHaveProperty("language_hints", ["uk", "ru", "en"]);
  });
});

describe("Soniox realtime frame folding", () => {
  test("non-final tokens render as the live tail without committing anything", () => {
    const update = applySonioxFrame(sonioxLiveInitialState(), frame([
      { text: "What's", is_final: false },
      { text: " the", is_final: false },
    ]));
    expect(update).not.toBeNull();
    expect(update!.liveText).toBe("What's the");
    expect(update!.commit).toBe("");
    expect(update!.state.finalText).toBe("");
  });

  test("sub-word final tokens join into one word instead of one commit each", () => {
    /* The reason a segment is only cut at the endpoint: committing per token
       would spell "Hel lo" into the draft. */
    let state = sonioxLiveInitialState();
    const first = applySonioxFrame(state, frame([{ text: "Hel", is_final: true }]))!;
    state = first.state;
    expect(first.commit).toBe("");
    expect(first.liveText).toBe("Hel");

    const second = applySonioxFrame(state, frame([
      { text: "lo", is_final: true },
      { text: " there", is_final: false },
    ]))!;
    expect(second.commit).toBe("");
    expect(second.liveText).toBe("Hello there");
    expect(second.state.finalText).toBe("Hello");
  });

  test("the endpoint token closes the segment and clears the carry", () => {
    let state = sonioxLiveInitialState();
    state = applySonioxFrame(state, frame([{ text: "Hello", is_final: true }]))!.state;
    const closed = applySonioxFrame(state, frame([
      { text: " there", is_final: true },
      { text: "<end>", is_final: true },
    ]))!;
    expect(closed.commit).toBe("Hello there");
    expect(closed.liveText).toBe("");
    expect(closed.state.finalText).toBe("");

    /* The next utterance starts clean — no leftovers from the committed one. */
    const next = applySonioxFrame(closed.state, frame([{ text: "Second", is_final: false }]))!;
    expect(next.commit).toBe("");
    expect(next.liveText).toBe("Second");
  });

  test("a frame that both closes a segment and starts the next keeps them apart", () => {
    const update = applySonioxFrame({ finalText: "Hello" }, frame([
      { text: "<end>", is_final: true },
      { text: "Next", is_final: false },
    ]))!;
    expect(update.commit).toBe("Hello");
    expect(update.liveText).toBe("Next");
  });

  test("two endpoints in one frame commit as separate segments", () => {
    const update = applySonioxFrame({ finalText: "One" }, frame([
      { text: "<end>", is_final: true },
      { text: "Two", is_final: true },
      { text: "<end>", is_final: true },
    ]))!;
    expect(update.commit).toBe("One Two");
    expect(update.state.finalText).toBe("");
  });

  test("a healthy frame's null error_code is not an error, and finished is reported", () => {
    const healthy = applySonioxFrame(sonioxLiveInitialState(), frame([{ text: "hi", is_final: false }]))!;
    expect(healthy.error).toBeNull();
    expect(healthy.finished).toBe(false);

    const done = applySonioxFrame({ finalText: "" }, frame([], { finished: true }))!;
    expect(done.finished).toBe(true);
    expect(done.error).toBeNull();
  });

  test("an error frame surfaces the server's message", () => {
    const update = applySonioxFrame(
      sonioxLiveInitialState(),
      JSON.stringify({
        error_code: 401,
        error_type: "unauthorized",
        error_message: "Invalid API key.",
        request_id: "req_1",
      }),
    )!;
    expect(update.error).toBe("Invalid API key.");
  });

  test("an error code without a message still reads as a failure", () => {
    expect(applySonioxFrame(sonioxLiveInitialState(), JSON.stringify({ error_code: 429 }))!.error).toContain("429");
  });

  test("frames that are not JSON objects are ignored", () => {
    const state = sonioxLiveInitialState();
    expect(applySonioxFrame(state, new ArrayBuffer(8))).toBeNull();
    expect(applySonioxFrame(state, "not json")).toBeNull();
    expect(applySonioxFrame(state, "[1,2,3]")).toBeNull();
    expect(applySonioxFrame(state, "null")).toBeNull();
  });

  test("malformed tokens are skipped rather than rendered", () => {
    const update = applySonioxFrame(sonioxLiveInitialState(), frame([]))!;
    expect(update.liveText).toBe("");
    const mixed = applySonioxFrame(
      sonioxLiveInitialState(),
      JSON.stringify({ tokens: [null, { is_final: true }, { text: 7 }, { text: "ok", is_final: false }] }),
    )!;
    expect(mixed.liveText).toBe("ok");
  });
});

test("a live provider language outside the allowed set retains text with an allowed tag", () => {
  const update = applySonioxFrame(sonioxLiveInitialState(), JSON.stringify({
    tokens: [{ text: "мовлення", is_final: true, language: "be" }, { text: "<end>", is_final: true }],
  }));
  expect(update).toMatchObject({ commit: "мовлення", language: "uk" });
});

test("a language tag survives final tokens arriving before their endpoint", () => {
  const first = applySonioxFrame(sonioxLiveInitialState(), JSON.stringify({ tokens: [{ text: "speech", is_final: true, language: "be" }] }))!;
  const endpoint = applySonioxFrame(first.state, frame([{ text: "<end>", is_final: true }]))!;
  expect(endpoint).toMatchObject({ commit: "speech", language: "uk" });
});


test("replayed final tokens are identified by time while repeated speech stays", () => {
  const firstFrame = JSON.stringify({ tokens: [
    { text: "again", start_ms: 0, end_ms: 100, is_final: true },
    { text: " again", start_ms: 100, end_ms: 200, is_final: true },
    { text: "<end>", is_final: true },
  ] });
  const first = applySonioxFrame(sonioxLiveInitialState(), firstFrame)!;
  expect(first.commit).toBe("again again");
  const replay = applySonioxFrame(first.state, firstFrame)!;
  expect(replay.commit).toBe("");
  const later = applySonioxFrame(replay.state, JSON.stringify({ tokens: [
    { text: "again", start_ms: 200, end_ms: 300, is_final: true },
    { text: "<end>", is_final: true },
  ] }))!;
  expect(later.commit).toBe("again");
});


test("an old replayed endpoint cannot cut a newer segment still in progress", () => {
  const first = JSON.stringify({ tokens: [
    { text: "first", start_ms: 0, end_ms: 100, is_final: true }, { text: "<end>", is_final: true },
  ] });
  let state = applySonioxFrame(sonioxLiveInitialState(), first)!.state;
  state = applySonioxFrame(state, JSON.stringify({ tokens: [{ text: "new", start_ms: 200, end_ms: 300, is_final: true }] }))!.state;
  const replay = applySonioxFrame(state, first)!;
  expect(replay.commit).toBe(""); expect(replay.liveText).toBe("new");
  const next = applySonioxFrame(replay.state, JSON.stringify({ tokens: [
    { text: " words", start_ms: 300, end_ms: 400, is_final: true }, { text: "<end>", is_final: true },
  ] }))!;
  expect(next.commit).toBe("new words");
});


test("finished counts the remaining timed final as a segment without an endpoint", () => {
  const update = applySonioxFrame(sonioxLiveInitialState(), JSON.stringify({ tokens: [
    { text: "tail", start_ms: 0, end_ms: 100, is_final: true },
  ], finished: true }))!;
  expect(update).toMatchObject({ commit: "tail", finalSegments: 1, segments: 1, finished: true });
});


test("missing timestamps after a timed commit cannot reuse the earlier segment identity", () => {
  const first = applySonioxFrame(sonioxLiveInitialState(), JSON.stringify({ tokens: [
    { text: "first", start_ms: 0, end_ms: 100, is_final: true }, { text: "<end>", is_final: true },
  ] }))!;
  const next = applySonioxFrame(first.state, JSON.stringify({ tokens: [
    { text: "untimed", is_final: true }, { text: "<end>", is_final: true },
    { text: "timed", start_ms: 200, end_ms: 300, is_final: true }, { text: "<end>", is_final: true },
  ] }))!;
  expect(next.stableCommit).toBe(false);
});


test("a timestamp collision requests audio recovery instead of removing a distinct subword", () => {
  const update = applySonioxFrame(sonioxLiveInitialState(), JSON.stringify({ tokens: [
    { text: "Hel", start_ms: 0, end_ms: 100, is_final: true },
    { text: "lo", start_ms: 0, end_ms: 100, is_final: true }, { text: "<end>", is_final: true },
  ] }))!;
  expect(update).toMatchObject({ identityBranch: "token-range", recoveryEndMs: 100 });
  expect(update.error).toBe("Soniox token identity is ambiguous"); expect(update.commit).toBe("");
});

test("untimed finals cannot bypass the retained token limit, across frames or in one frame", () => {
  const huge = applySonioxFrame(sonioxLiveInitialState(), JSON.stringify({ tokens: Array.from({ length: 100000 }, () => ({ text: "x", is_final: true })) }))!;
  expect(huge.error).not.toBeNull(); expect(huge.state.finalText).toBe("");
  let state = sonioxLiveInitialState();
  for (let i = 0; i < 8192; i++) state = applySonioxFrame(state, frame([{ text: "x", is_final: true }]))!.state;
  const overflow = applySonioxFrame(state, frame([{ text: "x", is_final: true }]))!;
  expect(overflow.error).toBe("Soniox token limit"); expect(overflow.state.finalText.length).toBe(8192); expect(overflow.commit).toBe("");
});

test.each([true, false])("retained text is bounded independently of token count (final=%s)", is_final => {
  const update = applySonioxFrame(sonioxLiveInitialState(), frame([{ text: "x".repeat(65537), is_final }]))!;
  expect(update.error).not.toBeNull(); expect(update.state.finalText).toBe(""); expect(update.liveText).toBe("");
});

test("the wire frame has a bound before parsing", () => {
  const update = applySonioxFrame(sonioxLiveInitialState(), " ".repeat(1048577))!;
  expect(update.error).not.toBeNull(); expect(update.commit).toBe("");
});

test("positioned finals also reach the token bound", () => {
  const update = applySonioxFrame(sonioxLiveInitialState(), JSON.stringify({ tokens: Array.from({ length: 10000 }, (_, i) => ({ text: "x", is_final: true, start_ms: i, end_ms: i + 1 })) }))!;
  expect(update.error).toBe("Soniox token limit"); expect(update.commit).toBe("");
});

test("text at the bound is accepted, and a later frame cannot grow it", () => {
  const first = applySonioxFrame(sonioxLiveInitialState(), frame([{ text: "x".repeat(65536), is_final: true }]))!;
  expect(first.error).toBeNull(); expect(first.state.finalText.length).toBe(65536);
  const overflow = applySonioxFrame(first.state, frame([{ text: "x", is_final: true }]))!;
  expect(overflow.error).toBe("Soniox text limit"); expect(overflow.state.finalText.length).toBe(65536);
});

test("the finalised audio position never passes the start of a non-final word", () => {
  const quiet = applySonioxFrame(sonioxLiveInitialState(), frame([], { final_audio_proc_ms: 4800 }))!;
  expect(quiet.finalAudioMs).toBe(4800);
  const speaking = applySonioxFrame(sonioxLiveInitialState(), JSON.stringify({
    tokens: [{ text: "wor", is_final: false, start_ms: 4500, end_ms: 4700 }], final_audio_proc_ms: 4800,
  }))!;
  expect(speaking.finalAudioMs).toBe(4500);
  const untimed = applySonioxFrame(sonioxLiveInitialState(), frame([{ text: "wor", is_final: false }]))!;
  expect(untimed.finalAudioMs).toBe(0);
});

test.each([undefined, null, -1, "4800", Number.NaN])("a missing or malformed finalised position (%p) moves nothing", value => {
  const update = applySonioxFrame(sonioxLiveInitialState(), JSON.stringify({ tokens: [], final_audio_proc_ms: value }))!;
  expect(update.finalAudioMs).toBeUndefined();
});

test("the finalize probe's <fin> marker is never text, never a boundary, and finalised words stay pending", () => {
  const answer = applySonioxFrame(sonioxLiveInitialState(), JSON.stringify({ tokens: [
    { text: " more", is_final: true, start_ms: 100, end_ms: 200 }, { text: "<fin>", is_final: true },
  ], final_audio_proc_ms: 900 }))!;
  expect(answer.error).toBeNull(); expect(answer.commit).toBe(""); expect(answer.liveText).toBe("more");
  expect(answer.state.finalText).toBe(" more"); expect(answer.finalSegments).toBe(0);
  const closed = applySonioxFrame(answer.state, JSON.stringify({ tokens: [{ text: "<end>", is_final: true }, { text: "<fin>", is_final: true }] }))!;
  expect(closed.commit).toBe("more");
  const quiet = applySonioxFrame(sonioxLiveInitialState(), JSON.stringify({ tokens: [{ text: "<fin>", is_final: true }], final_audio_proc_ms: 4800 }))!;
  expect(quiet).toMatchObject({ commit: "", liveText: "", error: null, finalAudioMs: 4800 }); expect(quiet.state.finalText).toBe("");
  expect(JSON.parse(SONIOX_FINALIZE_MESSAGE)).toEqual({ type: "finalize" });
});

test("a failed frame says whether the provider, a timestamp identity or a client limit failed", () => {
  const provider = applySonioxFrame(sonioxLiveInitialState(), JSON.stringify({ error_code: 503, error_message: "overloaded" }))!;
  expect(provider).toMatchObject({ errorKind: "provider", errorCode: 503 });
  expect(applySonioxFrame(sonioxLiveInitialState(), JSON.stringify({ error_code: "x", error_message: "odd" }))).toMatchObject({ errorKind: "provider" });
  expect(applySonioxFrame(sonioxLiveInitialState(), JSON.stringify({ error_code: "x", error_message: "odd" }))!.errorCode).toBeUndefined();
  const identity = applySonioxFrame(sonioxLiveInitialState(), JSON.stringify({ tokens: [
    { text: "a", is_final: true, start_ms: 0, end_ms: 50 }, { text: "b", is_final: true, start_ms: 0, end_ms: 50 }] }))!;
  expect(identity.errorKind).toBe("identity");
  expect(applySonioxFrame(sonioxLiveInitialState(), " ".repeat(1048577))!.errorKind).toBe("limit");
  const healthy = applySonioxFrame(sonioxLiveInitialState(), frame([]))!;
  expect(healthy.errorKind).toBeUndefined(); expect(healthy.errorCode).toBeUndefined();
});
