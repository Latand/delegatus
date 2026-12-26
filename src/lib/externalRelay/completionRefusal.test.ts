import { expect, spyOn, test } from "bun:test";
import { completionRefusal, answerTooLongNotice } from "./completionRefusal";
import { ExternalRelayError } from "./errors";
import { completeRelayRequest } from "./relayCompletion";
import { answerCapabilities } from "./answerV2";
import { richRequest } from "./rich.fixture";
import { startTestRelay } from "./testRelay";
import type { PairedRelay } from "./store";
import type { ExternalRelayCompletion } from "./protocol";

// Receiver pinned at 0f1ca74c6eb5323af988902183a8c774e9a14c52.
// In relay_v1.py, _error emits this envelope. relay_protocol.py validates
// the answer before settlement and compares body bytes after acceptance.
const malformedCompletion = { status: 400, body: { error: { code: "malformed", message: "malformed" } } };
const completionAck = { body: { status: "accepted", duplicate: false } };

function formatFixture() {
  const request = richRequest();
  const body: Extract<ExternalRelayCompletion, { outcome: "answered" }> = {
    lease_id: request.lease_id, outcome: "answered", duration_ms: 1,
    answer: { action: "reply", text: "😀 Person has an **update**.", reply_to: "m1", format: "rich_markdown", buttons: [],
      mentions: [{ author_key: "u1", offset: 2, length: 6 }] },
  };
  return { request, body };
}

for (const part of ["declared author", "unknown author", "invalid scalar span", "guide block limit", "unoffered mentions"] as const) {
  test(`completion repairs ${part} after a structured malformed refusal`, async () => {
    const { request, body } = formatFixture();
    switch (part) {
      case "declared author": request.input.mentionable = ["u1"]; break;
      case "unknown author": body.answer.mentions![0]!.author_key = "foreign"; break;
      case "invalid scalar span": body.answer.mentions![0]!.offset = [...body.answer.text].length - 1; break;
      case "guide block limit":
        body.answer.text = "😀 Person has an **update**.\n\nSecond paragraph.";
        request.input.format = { ...request.input.format!, max_blocks: 1 };
        break;
      case "unoffered mentions": request.input.format = { ...request.input.format!, mentions: undefined }; break;
    }
    const posted: unknown[] = [];
    const server = await startTestRelay((_req, received) => {
      posted.push(received);
      return posted.length === 1 ? malformedCompletion : completionAck;
    });
    const relay = { api_base: `${server.origin}/v1`, credential: "fixture", limits: { max_response_bytes: 1048576 } } as PairedRelay;
    const until = Date.now() + 5000;
    const context = answerCapabilities(request, "");
    const { mentions, ...answer } = body.answer;
    const repaired: typeof body = { ...body, answer: part === "guide block limit"
      ? { ...answer, format: "plain", text: "😀 Person has an update.\n\nSecond paragraph." }
      : answer };
    try {
      const result = await completeRelayRequest(relay, "format_revalidation", body, () => until,
        undefined, undefined, undefined, undefined, undefined, undefined, context);
      expect(result).toEqual({ body: repaired, delivery: "accepted", formatRepaired: true });
      expect(posted).toEqual([body, repaired]);
      expect(body.answer.mentions).toEqual(mentions!);
    } finally { await server.close(); }
  });
}

for (const failure of ["unstructured 400", "different 400 code", "lost repair acknowledgement", "invalid format", "invalid format after repair", "lease lost"] as const) {
  test(`completion keeps the delivery boundary on ${failure}`, async () => {
    const { request, body } = formatFixture();
    const repaired = { ...body, answer: { ...body.answer } };
    delete repaired.answer.mentions;
    const posted: unknown[] = [];
    const raw: string[] = [];
    const server = await startTestRelay((_req, received, bytes) => {
      posted.push(received);
      raw.push(bytes!.toString());
      if (failure === "lost repair acknowledgement")
        return posted.length === 2 ? { drop: true } : malformedCompletion;
      if (failure === "invalid format after repair")
        return posted.length === 1 ? malformedCompletion : { status: 422, body: { error: { code: "invalid_format" } } };
      if (failure === "unstructured 400") return { status: 400, raw: Buffer.from("proxy error") };
      if (failure === "different 400 code") return { status: 400, body: { error: { code: "invalid_answer" } } };
      if (failure === "lease lost") return { status: 409, body: { error: { code: "lease_lost" } } };
      return posted.length === 1 ? { status: 422, body: { error: { code: "invalid_format" } } } : completionAck;
    });
    const relay = { api_base: `${server.origin}/v1`, credential: "fixture", limits: { max_response_bytes: 1048576 } } as PairedRelay;
    const until = Date.now() + 4000;
    const context = answerCapabilities(request, "");
    try {
      const result = await completeRelayRequest(relay, "format_delivery_boundary", body, () => until,
        undefined, undefined, undefined, undefined, undefined, undefined, context);
      if (failure === "lost repair acknowledgement") {
        // The structured refusal of the replay proves the repair did not
        // settle, so the one plain fallback follows and the second refusal stops.
        const plain: typeof body = { ...body, answer: { action: "reply", text: "😀 Person has an update.", reply_to: "m1", format: "plain", buttons: [] } };
        expect(result).toEqual({ body: plain, delivery: "refused", formatRepaired: true, refusalCode: "malformed" });
        expect(raw).toEqual([JSON.stringify(body), JSON.stringify(repaired), JSON.stringify(repaired), JSON.stringify(plain)]);
      } else if (failure === "invalid format after repair") {
        expect(result).toEqual({ body: repaired, delivery: "refused", formatRepaired: true });
        expect(posted).toEqual([body, repaired]);
      } else if (failure === "invalid format") {
        const plain: typeof body = { ...body, answer: { action: "reply", text: body.answer.text, reply_to: "m1", format: "plain", buttons: [] } };
        expect(result).toEqual({ body: plain, delivery: "accepted" });
        expect(posted).toEqual([body, plain]);
      } else {
        expect(result).toEqual({ body, delivery: failure === "unstructured 400" ? "unconfirmed" : "refused",
          ...(failure === "lease lost" ? { refusalCode: "lease_lost" } : {}) });
        expect(posted).toEqual([body]);
      }
    } finally { await server.close(); }
  });
}

for (const replayAnswer of ["invalid format", "malformed", "rate limit", "already completed", "unstructured 400"] as const) {
  test(`completion after an unanswered attempt handles a replay answered by ${replayAnswer}`, async () => {
    const { request, body } = formatFixture();
    if (replayAnswer === "invalid format") delete body.answer.mentions;
    const posted: unknown[] = [];
    const raw: string[] = [];
    const server = await startTestRelay((_req, received, bytes) => {
      posted.push(received);
      raw.push(bytes!.toString());
      if (posted.length === 1) return { drop: true };
      if (posted.length > 2) return completionAck;
      switch (replayAnswer) {
        case "invalid format": return { status: 422, body: { error: { code: "invalid_format" } } };
        case "malformed": return malformedCompletion;
        case "rate limit": return { status: 429, body: { error: { code: "rate_limited", retry_after_s: 0 } } };
        case "already completed": return { status: 409, body: { error: { code: "already_completed" } } };
        case "unstructured 400": return { status: 400, raw: Buffer.from("proxy error") };
      }
    });
    const relay = { api_base: `${server.origin}/v1`, credential: "fixture", limits: { max_response_bytes: 1048576 } } as PairedRelay;
    const until = Date.now() + 5000;
    const context = answerCapabilities(request, "");
    try {
      const result = await completeRelayRequest(relay, "format_replay_refusal", body, () => until,
        undefined, undefined, undefined, undefined, undefined, undefined, context);
      const replay = JSON.stringify(body);
      if (replayAnswer === "invalid format") {
        const plain: typeof body = { ...body, answer: { action: "reply", text: body.answer.text, reply_to: "m1", format: "plain", buttons: [] } };
        expect(result).toEqual({ body: plain, delivery: "accepted" });
        expect(raw).toEqual([replay, replay, JSON.stringify(plain)]);
      } else if (replayAnswer === "malformed") {
        const repaired = { ...body, answer: { ...body.answer } };
        delete repaired.answer.mentions;
        expect(result).toEqual({ body: repaired, delivery: "accepted", formatRepaired: true });
        expect(raw).toEqual([replay, replay, JSON.stringify(repaired)]);
      } else if (replayAnswer === "rate limit") {
        expect(result).toEqual({ body, delivery: "accepted" });
        expect(raw).toEqual([replay, replay, replay]);
      } else {
        expect(result).toEqual({ body, delivery: "unconfirmed" });
        expect(raw).toEqual([replay, replay]);
      }
    } finally { await server.close(); }
  });
}

test("completion sends no second copy of a plain fallback the revalidation already produced", async () => {
  const { request, body } = formatFixture();
  body.answer.text = "😀 Person has an **update**.\n\nSecond paragraph.";
  request.input.format = { ...request.input.format!, max_blocks: 1 };
  const raw: string[] = [];
  const server = await startTestRelay((_req, _received, bytes) => {
    raw.push(bytes!.toString());
    return malformedCompletion;
  });
  const relay = { api_base: `${server.origin}/v1`, credential: "fixture", limits: { max_response_bytes: 1048576 } } as PairedRelay;
  const until = Date.now() + 5000;
  const plain: typeof body = { ...body, answer: { action: "reply", text: "😀 Person has an update.\n\nSecond paragraph.",
    reply_to: "m1", format: "plain", buttons: [] } };
  try {
    const result = await completeRelayRequest(relay, "format_plain_once", body, () => until,
      undefined, undefined, undefined, undefined, undefined, undefined, answerCapabilities(request, ""));
    expect(result).toEqual({ body: plain, delivery: "refused", formatRepaired: true, refusalCode: "malformed" });
    expect(raw).toEqual([JSON.stringify(body), JSON.stringify(plain)]);
  } finally { await server.close(); }
});

test("completion answers a length refusal of the repaired body with the plain resend", async () => {
  const { request, body } = formatFixture();
  const repaired = { ...body, answer: { ...body.answer } };
  delete repaired.answer.mentions;
  const plain: typeof body = { ...body, answer: { action: "reply", text: body.answer.text, reply_to: "m1", format: "plain", buttons: [] } };
  const raw: string[] = [];
  const server = await startTestRelay((_req, _received, bytes) => {
    raw.push(bytes!.toString());
    return raw.length === 1 ? malformedCompletion : raw.length === 2 ? { status: 413, body: { error: { code: "too_large" } } } : completionAck;
  });
  const relay = { api_base: `${server.origin}/v1`, credential: "fixture", limits: { max_response_bytes: 1048576 } } as PairedRelay;
  const until = Date.now() + 5000;
  try {
    const result = await completeRelayRequest(relay, "format_repair_length", body, () => until,
      undefined, undefined, undefined, undefined, undefined, undefined, answerCapabilities(request, ""));
    expect(result).toEqual({ body: plain, delivery: "accepted", formatRepaired: true });
    expect(raw).toEqual([JSON.stringify(body), JSON.stringify(repaired), JSON.stringify(plain)]);
  } finally { await server.close(); }
});

for (const revokeAt of [1, 2]) {
  test(`completion rechecks owner authority after malformed refusal ${revokeAt}`, async () => {
    const { request, body } = formatFixture();
    const repaired = { ...body, answer: { ...body.answer } };
    delete repaired.answer.mentions;
    const posted: unknown[] = [];
    let allowed = true;
    const server = await startTestRelay((_req, received) => {
      posted.push(received);
      return posted.length <= revokeAt ? malformedCompletion : completionAck;
    });
    const relay = { api_base: `${server.origin}/v1`, credential: "fixture", limits: { max_response_bytes: 1048576 } } as PairedRelay;
    const until = Date.now() + 5000;
    const context = answerCapabilities(request, "");
    const cancelled = { lease_id: body.lease_id, outcome: "failed", reason: "cancelled", detail: null };
    try {
      const result = await completeRelayRequest(relay, "format_revoked", body, () => until, () => allowed,
        undefined, undefined, () => { if (posted.length === revokeAt) allowed = false; }, undefined, undefined, context);
      expect(result).toMatchObject({ body: cancelled, delivery: "accepted" });
      expect(posted).toEqual(revokeAt === 1 ? [body, cancelled] : [body, repaired, cancelled]);
    } finally { await server.close(); }
  });
}

test("a service completion keeps its marker on downgrade and sends no substitute on a length refusal", async () => {
  const sent: unknown[] = [];
  const server = await startTestRelay((_request, body) => {
    sent.push(body);
    return { status: 422, body: { error: { code: "invalid_format" } } };
  });
  const relay = { api_base: `${server.origin}/v1`, credential: "fixture", limits: { max_response_bytes: 1048576 } } as PairedRelay;
  const body: ExternalRelayCompletion = { lease_id: "fixture", outcome: "answered", duration_ms: 1,
    answer: { action: "reply", text: "Delivery could not be confirmed.", reply_to: "m1", format: "rich_markdown", buttons: [],
      service: { code: "handoff_uncertain", language: "en" } } };
  try {
    const plain: ExternalRelayCompletion = { ...body, answer: { ...body.answer, format: "plain" } };
    expect(await completeRelayRequest(relay, "service_downgrade", body, () => Date.now() + 5000))
      .toEqual({ delivery: "refused", body: plain });
    expect(sent).toEqual([body, plain]);
    expect(await completeRelayRequest(relay, "service_length", body, () => Date.now() + 5000, undefined, undefined, 12))
      .toEqual({ delivery: "refused", body });
    expect(sent).toEqual([body, plain, body]);
  } finally { await server.close(); }
});

test("refusal diagnostics keep only approved service vocabulary", () => {
  expect(answerTooLongNotice(20)).toBe("Answer too long.");
  expect(answerTooLongNotice(32)).toBe("Answer too long to deliver.");
  expect(answerTooLongNotice(9)).toBe("Too long.");
  expect(answerTooLongNotice(1)).toBeNull();
  for (const error of [{ reason: "secret parser text" }, { reason: { text: "private input" } }]) {
    expect(completionRefusal(new ExternalRelayError("secret-code", 422, null, { error }))).toEqual({
      status: 422, code: "unrecognized_service_code", reason: "redacted_service_reason",
    });
  }
  expect(completionRefusal(new ExternalRelayError("invalid_format", 422, null, { error: [{ reason: "rich_limit_exceeded" }] })))
    .toEqual({ status: 422, code: "invalid_format", reason: "rich_limit_exceeded" });
  expect(completionRefusal(new ExternalRelayError("malformed", Infinity))).toEqual({ status: 0, code: "malformed", reason: "malformed" });
  expect(answerTooLongNotice(32)).toBe("Answer too long to deliver.");
  expect(answerTooLongNotice(1)).toBeNull();
});

test("a requester_unavailable completion refusal keeps the service code", async () => {
  const service = await startTestRelay(() => ({
    status: 409, body: { error: { code: "requester_unavailable", message: "private input" } },
  }));
  const refusals: unknown[] = [];
  const log = spyOn(console, "error").mockImplementation(() => {});
  const relay = { api_base: `${service.origin}/v1`, credential: "fixture", limits: { max_response_bytes: 65536 } } as PairedRelay;
  try {
    const result = await completeRelayRequest(relay, "requester_fixture", {
      lease_id: "fixture", outcome: "answered", duration_ms: 1,
      answer: { action: "reply", text: "An answer", reply_to: null },
    }, () => Date.now() + 5000, undefined, undefined, 4000, refusal => refusals.push(refusal));
    expect(result.delivery).toBe("refused");
    expect(refusals).toEqual([{ status: 409, code: "requester_unavailable", reason: "requester_unavailable" }]);
  } finally { log.mockRestore(); await service.close(); }
});

for (const [status, code] of [[422, "invalid_format"], [400, "malformed"], [415, "invalid_format"], [413, "too_large"]] as const) {
  for (const rejectNotice of [false, true]) test(`length refusal ${status}, notice refused=${rejectNotice}`, async () => {
    const sent: ExternalRelayCompletion[] = [];
    const refusals: unknown[] = [];
    const log = spyOn(console, "error").mockImplementation(() => {});
    const service = await startTestRelay((_request, body) => {
      sent.push(body as ExternalRelayCompletion);
      return sent.length === 1 || rejectNotice ? { status, body: { error: { code, reason: "answer_too_long", message: "private input" } } } : { body: {} };
    });
    const relay = { api_base: `${service.origin}/v1`, credential: "fixture", limits: { max_response_bytes: 1048576 } } as PairedRelay;
    const body: ExternalRelayCompletion = { lease_id: "fixture", outcome: "answered", duration_ms: 1,
      answer: { action: "reply", text: "я".repeat(7200), reply_to: "m1", format: "rich_markdown", buttons: [] } };
    const until = Date.now() + 5000;
    try {
      const result = await completeRelayRequest(relay, "length_fixture", body, () => until, undefined, undefined, 4000, refusal => refusals.push(refusal));
      expect(sent).toHaveLength(2);
      expect(result).toMatchObject({ delivery: rejectNotice ? "refused" : "accepted", tooLong: true,
        body: { outcome: "answered", answer: { text: answerTooLongNotice(4000), reply_to: "m1" } } });
      expect(body.answer.text).toHaveLength(7200);
      expect(refusals).toEqual(Array(rejectNotice ? 2 : 1).fill({ status, code, reason: "answer_too_long" }));
      expect(log.mock.calls.filter(call => call[0] === "External relay completion refused")).toHaveLength(refusals.length);
      expect(JSON.stringify(log.mock.calls)).not.toContain("private input");
    } finally { log.mockRestore(); await service.close(); }
  });
}

test("owner authority revoked after refusal prevents the replacement reply", async () => {
  const sent: ExternalRelayCompletion[] = [];
  let allowed = true;
  const service = await startTestRelay((_request, body) => {
    sent.push(body as ExternalRelayCompletion);
    return sent.length === 1 ? { status: 422, body: { error: { code: "invalid_format" } } } : { body: {} };
  });
  const relay = { api_base: `${service.origin}/v1`, credential: "fixture", limits: { max_response_bytes: 1048576 } } as PairedRelay;
  const until = Date.now() + 5000;
  try {
    const result = await completeRelayRequest(relay, "revoked_fixture", {
      lease_id: "fixture", outcome: "answered", duration_ms: 1,
      answer: { action: "reply", text: "я".repeat(7200), reply_to: null, format: "rich_markdown", buttons: [] },
    }, () => until, () => allowed, undefined, 4000, () => { allowed = false; });
    expect(result).toMatchObject({ body: { outcome: "failed", reason: "cancelled" }, delivery: "accepted" });
    expect(sent).toHaveLength(2);
    expect(sent[1]).not.toHaveProperty("answer");
  } finally { await service.close(); }
});

test("service message length reasons become fixed categories without parser text", () => {
  for (const [message, reason] of [
    ["rich_markdown answer exceeds the character limit: private parser input", "rich_limit_exceeded"],
    ["plain answer exceeds the length limit: private parser input", "plain_limit_exceeded"],
    ["answer too long: private parser input", "answer_too_long"],
    ["private parser input", "invalid_format"],
  ]) {
    expect(completionRefusal(new ExternalRelayError("invalid_format", 422, null, { error: { message } })))
      .toEqual({ status: 422, code: "invalid_format", reason });
  }
});

test("a rate-limited length notice retries the identical body", async () => {
  const sent: ExternalRelayCompletion[] = [];
  const refusals: unknown[] = [];
  const service = await startTestRelay((_request, body) => {
    sent.push(body as ExternalRelayCompletion);
    return sent.length === 1 ? { status: 422, body: { error: { code: "invalid_format" } } }
      : sent.length === 2 ? { status: 429, body: { error: { code: "rate_limited", retry_after_s: 0 } } } : { body: {} };
  });
  const relay = { api_base: `${service.origin}/v1`, credential: "fixture", limits: { max_response_bytes: 1048576 } } as PairedRelay;
  const until = Date.now() + 5000;
  try {
    const result = await completeRelayRequest(relay, "rate_fixture", {
      lease_id: "fixture", outcome: "answered", duration_ms: 1,
      answer: { action: "reply", text: "я".repeat(7200), reply_to: null, format: "rich_markdown", buttons: [] },
    }, () => until, undefined, undefined, 4000, refusal => refusals.push(refusal));
    expect(result).toMatchObject({ delivery: "accepted", tooLong: true });
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual(sent[1]);
    expect(refusals).toEqual([{ status: 422, code: "invalid_format", reason: "invalid_format" }, { status: 429, code: "rate_limited", reason: "rate_limited" }]);
  } finally { await service.close(); }
});

test("a Markdown image marker in a fenced code sample does not block the length notice", async () => {
  const sent: ExternalRelayCompletion[] = [];
  const service = await startTestRelay((_request, body) => {
    sent.push(body as ExternalRelayCompletion);
    return sent.length === 1 ? { status: 422, body: { error: { code: "invalid_format", reason: "rich_limit_exceeded" } } } : { body: {} };
  });
  const relay = { api_base: `${service.origin}/v1`, credential: "fixture", limits: { max_response_bytes: 1048576 } } as PairedRelay;
  const answer = ["```md", "x".repeat(7000), "```", "Example: ![literal]"].join("\n");
  try {
    const result = await completeRelayRequest(relay, "code_media_fixture", {
      lease_id: "fixture", outcome: "answered", duration_ms: 1,
      answer: { action: "reply", text: answer, reply_to: null, format: "rich_markdown", buttons: [] },
    }, () => Date.now() + 5000, undefined, undefined, 4000);
    expect(result).toMatchObject({ delivery: "accepted", tooLong: true, body: { answer: { text: answerTooLongNotice(4000) } } });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ outcome: "answered", answer: { text: answerTooLongNotice(4000) } });
    const notice = sent[1];
    if (!notice || notice.outcome !== "answered") throw new Error("expected an answered notice");
    expect(notice.answer).not.toHaveProperty("format");
    expect(answer).toContain("![literal]");
  } finally { await service.close(); }
});

test("an active attachment reference still refuses an invalid rich composition", async () => {
  const sent: ExternalRelayCompletion[] = [];
  const service = await startTestRelay((_request, body) => {
    sent.push(body as ExternalRelayCompletion);
    return { status: 422, body: { error: { code: "invalid_format", reason: "rich_limit_exceeded" } } };
  });
  const relay = { api_base: `${service.origin}/v1`, credential: "fixture", limits: { max_response_bytes: 1048576 } } as PairedRelay;
  const answer = "whole text ".repeat(600) + "\n![](attachment:file1)";
  try {
    const result = await completeRelayRequest(relay, "active_media_fixture", {
      lease_id: "fixture", outcome: "answered", duration_ms: 1,
      answer: { action: "reply", text: answer, reply_to: null, format: "rich_markdown", buttons: [],
        attachments: [{ attachment_id: "file1", kind: "document" }] },
    }, () => Date.now() + 5000, undefined, undefined, 4000);
    expect(result).toMatchObject({ delivery: "refused", body: { outcome: "answered", answer: { text: answer } } });
    expect(sent).toHaveLength(1);
  } finally { await service.close(); }
});

test("a quoted tilde fence containing an attachment marker still gets a bounded notice", async () => {
  const sent: ExternalRelayCompletion[] = [];
  const refusals: unknown[] = [];
  const service = await startTestRelay((_request, body) => {
    sent.push(body as ExternalRelayCompletion);
    return sent.length === 1 ? { status: 422, body: { error: { code: "attachment_not_ready" } } }
      : sent.length === 2 ? { status: 422, body: { error: { code: "invalid_format", reason: "rich_limit_exceeded" } } } : { body: {} };
  });
  const relay = { api_base: `${service.origin}/v1`, credential: "fixture", limits: { max_response_bytes: 1048576 } } as PairedRelay;
  const text = ["> ~~~md", "> ![](attachment:example)", "> ~~~", "", "x".repeat(7200)].join("\n");
  const original: Extract<ExternalRelayCompletion, { outcome: "answered" }> = { lease_id: "fixture", outcome: "answered", duration_ms: 1,
    answer: { action: "reply" as const, text, reply_to: null, format: "rich_markdown" as const, buttons: [],
      attachments: [{ attachment_id: "file1", kind: "document" }] } };
  try {
    const result = await completeRelayRequest(relay, "quoted_fence_media", original, () => Date.now() + 5000,
      undefined, undefined, 4000, refusal => refusals.push(refusal));
    expect(result).toMatchObject({ delivery: "accepted", tooLong: true, body: { answer: { text: answerTooLongNotice(4000) } } });
    expect(original.answer.text).toBe(text);
    expect(sent).toHaveLength(3);
    expect(sent[1]).toMatchObject({ answer: { text } });
    const stripped = sent[1];
    if (!stripped || stripped.outcome !== "answered") throw new Error("expected the attachment-stripped answer");
    expect(stripped.answer).not.toHaveProperty("attachments");
    expect(sent[2]).toMatchObject({ answer: { text: answerTooLongNotice(4000) } });
    const notice = sent[2];
    if (!notice || notice.outcome !== "answered") throw new Error("expected the plain length notice");
    expect(notice.answer).not.toHaveProperty("attachments");
    expect(refusals).toEqual([
      { status: 422, code: "attachment_not_ready", reason: "attachment_not_ready" },
      { status: 422, code: "invalid_format", reason: "rich_limit_exceeded" },
    ]);
  } finally { await service.close(); }
});

for (const [status, code] of [[415, "unsupported_format"], [400, "malformed"], [422, "invalid_format"]] as const) {
  test(`attachment removal permits a bounded notice after ${status} ${code}`, async () => {
    const sent: ExternalRelayCompletion[] = [];
    const refusals: unknown[] = [];
    const service = await startTestRelay((_request, body) => {
      sent.push(body as ExternalRelayCompletion);
      return sent.length === 1 ? { status: 422, body: { error: { code: "attachment_not_ready" } } }
        : sent.length === 2 ? { status, body: { error: { code, reason: "rich_limit_exceeded", message: "private parser input" } } } : { body: {} };
    });
    const relay = { api_base: `${service.origin}/v1`, credential: "fixture", limits: { max_response_bytes: 1048576 } } as PairedRelay;
    const text = "whole answer ".repeat(600);
    const original: Extract<ExternalRelayCompletion, { outcome: "answered" }> = { lease_id: "fixture", outcome: "answered", duration_ms: 1,
      answer: { action: "reply", text, reply_to: null, format: "rich_markdown", buttons: [], attachments: [{ attachment_id: "file1", kind: "document" }] } };
    try {
      const result = await completeRelayRequest(relay, "attachment_format_refusal", original, () => Date.now() + 5000,
        undefined, undefined, 4000, refusal => refusals.push(refusal));
      expect(result).toMatchObject({ delivery: "accepted", tooLong: true, body: { outcome: "answered", answer: { text: answerTooLongNotice(4000) } } });
      expect(original.answer.text).toBe(text);
      expect(sent).toHaveLength(3);
      expect(sent[1]).toMatchObject({ outcome: "answered", answer: { text } });
      expect(sent[2]).toMatchObject({ outcome: "answered", answer: { text: answerTooLongNotice(4000) } });
      expect(refusals).toEqual([
        { status: 422, code: "attachment_not_ready", reason: "attachment_not_ready" },
        { status, code, reason: "rich_limit_exceeded" },
      ]);
      expect(JSON.stringify(refusals)).not.toContain("private parser input");
    } finally { await service.close(); }
  });
}

test("attachment removal keeps a short answer unchanged after a format refusal", async () => {
  const sent: ExternalRelayCompletion[] = [];
  const downgrades: unknown[] = [];
  const service = await startTestRelay((_request, body) => {
    sent.push(body as ExternalRelayCompletion);
    return sent.length === 1 ? { status: 422, body: { error: { code: "attachment_not_ready" } } }
      : sent.length === 2 ? { status: 422, body: { error: { code: "invalid_format", reason: "unsupported_format" } } } : { body: {} };
  });
  const relay = { api_base: `${service.origin}/v1`, credential: "fixture", limits: { max_response_bytes: 1048576 } } as PairedRelay;
  const original: Extract<ExternalRelayCompletion, { outcome: "answered" }> = { lease_id: "fixture", outcome: "answered", duration_ms: 1,
    answer: { action: "reply", text: "Done.", reply_to: null, format: "rich_markdown", buttons: [], attachments: [{ attachment_id: "file1", kind: "document" }] } };
  try {
    const result = await completeRelayRequest(relay, "attachment_short_answer", original, () => Date.now() + 5000,
      undefined, undefined, 4000, undefined, undefined, refusal => downgrades.push(refusal));
    expect(result).toEqual({ delivery: "accepted", body: { ...original, answer: { action: "reply", text: "Done.", reply_to: null, format: "plain", buttons: [] } } });
    expect(sent).toHaveLength(3);
    expect(sent[2]).toMatchObject({ outcome: "answered", answer: { text: "Done.", format: "plain" } });
    expect(sent[2]).not.toMatchObject({ answer: { text: answerTooLongNotice(4000) } });
    expect(downgrades).toEqual([
      { status: 422, code: "attachment_not_ready", reason: "attachment_not_ready" },
      { status: 422, code: "invalid_format", reason: "unsupported_format" },
    ]);
    expect(result).not.toHaveProperty("downgrade");
  } finally { await service.close(); }
});

for (const [status, code] of [[415, "invalid_format"], [400, "malformed"], [422, "invalid_format"]] as const)
  test(`a refused plain fallback ends after three recorded refusals (${status})`, async () => {
    const sent: ExternalRelayCompletion[] = [];
    const refusals: unknown[] = [];
    const log = spyOn(console, "error").mockImplementation(() => {});
    const service = await startTestRelay((_request, body) => {
      sent.push(body as ExternalRelayCompletion);
      if (sent.length === 1) return { status: 422, body: { error: { code: "attachment_not_ready" } } };
      if (sent.length === 2) return { status: 422, body: { error: { code: "invalid_format" } } };
      return { status, body: { error: { code } } };
    });
    const relay = { api_base: `${service.origin}/v1`, credential: "fixture", limits: { max_response_bytes: 1048576 } } as PairedRelay;
    const original: ExternalRelayCompletion = { lease_id: "fixture", outcome: "answered", duration_ms: 1,
      answer: { action: "reply", text: "Done.", reply_to: null, format: "rich_markdown", buttons: [], attachments: [{ attachment_id: "file1", kind: "document" }] } };
    try {
      const result = await completeRelayRequest(relay, "plain_refused", original, () => sent.length >= 3 ? 0 : Date.now() + 5000,
        undefined, undefined, 4000, refusal => refusals.push(refusal));
      expect(result.delivery).toBe("refused");
      expect(sent).toHaveLength(3);
      expect(sent[0]).toEqual(original);
      expect(sent[2]).toMatchObject({ outcome: "answered", answer: { text: "Done.", format: "plain", buttons: [] } });
      expect(refusals).toEqual([
        { status: 422, code: "attachment_not_ready", reason: "attachment_not_ready" },
        { status: 422, code: "invalid_format", reason: "invalid_format" },
        { status, code, reason: code },
      ]);
    } finally { log.mockRestore(); await service.close(); }
  });

test("an empty ignore keeps its existing invalid-format behavior", async () => {
  const sent: ExternalRelayCompletion[] = [];
  const downgrades: unknown[] = [];
  const service = await startTestRelay((_request, body) => {
    sent.push(body as ExternalRelayCompletion);
    return sent.length === 1 ? { status: 422, body: { error: { code: "invalid_format" } } } : { body: {} };
  });
  const relay = { api_base: `${service.origin}/v1`, credential: "fixture", limits: { max_response_bytes: 1048576 } } as PairedRelay;
  const until = Date.now() + 5000;
  try {
    const result = await completeRelayRequest(relay, "ignore_fixture", {
      lease_id: "fixture", outcome: "answered", duration_ms: 1,
      answer: { action: "ignore", text: "", reply_to: null, format: "rich_markdown", buttons: [] },
    }, () => until, undefined, undefined, 4000, undefined, undefined, refusal => downgrades.push(refusal));
    expect(result).toEqual({ body: { lease_id: "fixture", outcome: "failed", reason: "invalid_answer", detail: null }, delivery: "accepted" });
    expect(downgrades).toEqual([{ status: 422, code: "invalid_format", reason: "invalid_format" }]);
    expect(sent).toHaveLength(2);
    expect(sent[1]).not.toHaveProperty("answer");
  } finally { await service.close(); }
});

for (const status of [415, 422] as const) test(`format downgrade ${status} retains DM task fallback text`, async () => {
  const sent: ExternalRelayCompletion[] = [];
  const attempts = new Map<string, number>();
  const service = await startTestRelay((_request, body) => {
    sent.push(body as ExternalRelayCompletion);
    const count = (attempts.get(_request.url ?? "") ?? 0) + 1;
    attempts.set(_request.url ?? "", count);
    return count === 1 ? { status, body: { error: { code: status === 422 ? "invalid_format" : "unsupported_format" } } } : { body: {} };
  });
  const relay = { api_base: `${service.origin}/v1`, credential: "fixture", limits: { max_response_bytes: 1048576 } } as PairedRelay;
  try {
    const fallbacks = [
      { id: "link", text: "Task created.\nhttps://board.example.invalid/#task=fixture",
        parts: { buttons: [[{ text: "Open", url: "https://board.example.invalid/#task=fixture" }]] } },
      { id: "choice", text: "Which project should receive this task? Choose a project and resend the request with that project name.",
        parts: { choice_buttons: { message_id: "prompt", expires_at: new Date(Date.now() + 60_000).toISOString(), rows: [[{ text: "Atlas", value: "a".repeat(64) }]] } } },
    ];
    for (const fallback of fallbacks) {
      const before = sent.length;
      const result = await completeRelayRequest(relay, `dm_${fallback.id}_${status}`, { lease_id: "fixture", outcome: "answered", duration_ms: 1,
        answer: { action: "reply", text: fallback.text, reply_to: "message", format: "rich_markdown", buttons: [], ...fallback.parts } },
      () => Date.now() + 5000);
      expect(result.delivery).toBe("accepted");
      expect(sent[before + 1]).toMatchObject({ answer: { format: "plain", text: fallback.text } });
    }
  } finally { await service.close(); }
});
