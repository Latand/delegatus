import { expect, test } from "bun:test";
import path from "node:path";
import { sendFailure, TelegramBotError } from "./errors";
import { readTelegramBotRefusals, TELEGRAM_BOT_ERROR_TEXT, type TelegramBotRefusal } from "./contracts";
import { BridgeReportTelegramAdmissionRefusal } from "@/lib/bridge/reportTelegram";

test.each([
  ["document_too_large", "The multipart upload exceeds the clone relay's request size limit."],
  ["photo_invalid", "The document attachment exceeds the clone relay's pixel limit or its dimensions could not be read."],
] as const)("only the exact local diagnostic selects the detailed %s refusal", (code, message) => {
  const failure = { ok: false as const, kind: "http" as const, status: null, description: message,
    retryAfterSeconds: null, migrateToChatId: null, classified: { code, fallback: false } };
  expect(sendFailure(failure)).toMatchObject({ code, message });
  for (const description of [null, "Unknown provider detail", `${message} Provider detail`]) {
    expect(sendFailure({ ...failure, description })).toMatchObject({ code, message: TELEGRAM_BOT_ERROR_TEXT[code] });
  }
  const otherCode = code === "photo_invalid" ? "document_too_large" : "photo_invalid";
  expect(sendFailure({ ...failure, classified: { code: otherCode, fallback: false } }))
    .toMatchObject({ code: otherCode, message: TELEGRAM_BOT_ERROR_TEXT[otherCode] });
  expect(sendFailure({ ...failure, classified: undefined, status: 400 }))
    .toMatchObject({ code: "bad_request", message: TELEGRAM_BOT_ERROR_TEXT.bad_request });
});

/* The production build carries this module twice (the instrumentation bundle
   that creates the shared bot service and the route bundles). A query string
   gives the test the same situation: a second, separately evaluated copy. */
async function bundleCopy(): Promise<typeof import("./errors")> {
  return import(`${path.resolve(import.meta.dir, "errors.ts")}?bundle-copy`);
}

test("an error thrown by another bundle copy is recognised in both directions with its code", async () => {
  const copy = await bundleCopy();
  expect(copy.TelegramBotError).not.toBe(TelegramBotError);
  const foreign = new copy.TelegramBotError("rate_limited", "retry later", { retryAfterSeconds: 3 });
  expect(foreign instanceof TelegramBotError).toBe(true);
  expect(new TelegramBotError("forbidden", "blocked") instanceof copy.TelegramBotError).toBe(true);
  expect(foreign.code).toBe("rate_limited");
  expect(foreign.retryable).toBe(true);
});

test("a look-alike without the brand is not a bot error", () => {
  const lookalike = Object.assign(new Error("not ours"), { name: "TelegramBotError", code: "forbidden" });
  expect(lookalike instanceof TelegramBotError).toBe(false);
  expect({ code: "forbidden" } instanceof TelegramBotError).toBe(false);
  for (const value of [null, undefined, "forbidden", 7] as unknown[]) expect(value instanceof TelegramBotError).toBe(false);
});

test("a subclass keeps its own prototype check", async () => {
  const sub = new BridgeReportTelegramAdmissionRefusal("chat_not_allowed", "refused");
  expect(sub instanceof TelegramBotError).toBe(true);
  expect(sub instanceof BridgeReportTelegramAdmissionRefusal).toBe(true);
  expect(new TelegramBotError("chat_not_allowed", "refused") instanceof BridgeReportTelegramAdmissionRefusal).toBe(false);
  const copy = await bundleCopy();
  expect(new copy.TelegramBotError("chat_not_allowed", "refused") instanceof BridgeReportTelegramAdmissionRefusal).toBe(false);
});

test("the shared brand requires a native error, an own marker and an own allowlisted code", () => {
  const brand = Symbol.for("delegatus.telegram.bot.error");
  const branded = { [brand]: true, code: "forbidden" };
  const getter = () => { throw new Error("accessor was invoked"); };
  const marked = (error: Error) => Object.defineProperty(error, brand, { value: true });
  const inherited = Object.setPrototypeOf(new Error(), Object.assign(new Error(), branded));
  Object.defineProperty(inherited, "code", { value: "forbidden" });
  const inheritedCode = Object.setPrototypeOf(marked(new Error()), Object.assign(new Error(), { code: "forbidden" }));
  const cases = [
    branded,
    Object.assign(Object.create(TelegramBotError.prototype), branded),
    inherited,
    inheritedCode,
    Object.assign(marked(new Error()), { code: "constructor" }),
    Object.assign(marked(new Error()), { code: 429 }),
    Object.defineProperty(marked(new Error()), "code", { get: getter }),
    Object.defineProperty(Object.assign(new Error(), { code: "forbidden" }), brand, { get: getter }),
  ];
  for (const value of cases) expect(value instanceof TelegramBotError).toBe(false);
});

test("an invalid optional retry delay does not discard a valid refusal", () => {
  const refusal: TelegramBotRefusal = { bot: { name: "Primary", username: null }, code: "rate_limited", reason: "Retry later", source: "send", at: "2026-12-09T00:00:00Z" };
  expect(readTelegramBotRefusals([{ ...refusal, retryAfterSeconds: Number.MAX_SAFE_INTEGER + 1 }])).toEqual([refusal]);
  expect(readTelegramBotRefusals([{ ...refusal, retryAfterSeconds: 7 }])).toEqual([{ ...refusal, retryAfterSeconds: 7 }]);
});
