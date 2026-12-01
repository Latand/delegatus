import { expect, test } from "bun:test";
import { ownerAnswer } from "./ownerRun";
import { richRequest } from "./rich.fixture";

// Run against an isolated export of the receiving service. No bot or HTTP
// transport is imported: its admitted Markdown renderer and Telethon's HTML
// entity parser are enough to exercise the delivery boundary offline.
const render = process.env.LLV_RELAY_SERVICE_ROOT && process.env.LLV_RELAY_RENDER_PYTHON ? test : test.skip;
const cases = [
  ["😀 **Вітаю**", "😀 Вітаю", [{ type: "MessageEntityBold", offset: 3, length: 5 }]],
  ["😀 *Вітаю*", "😀 Вітаю", [{ type: "MessageEntityItalic", offset: 3, length: 5 }]],
  ["[Опис](https://example.com/)", "Опис", [{ type: "MessageEntityTextUrl", offset: 0, length: 4, url: "https://example.com/" }]],
  ["- **Перший**\n- *Другий*", "- Перший\n\n\n- Другий", [{ type: "MessageEntityBold", offset: 2, length: 6 }, { type: "MessageEntityItalic", offset: 13, length: 6 }]],
] as const;

/** The service's own admission and HTML rendering of one answer, as Telegram entities. */
async function serviceEntities(answer: unknown): Promise<{ text: string; entities: readonly unknown[] }> {
  const child = Bun.spawn([process.env.LLV_RELAY_RENDER_PYTHON!, "-c", `
import json, sys
from html import escape
from application.usecase.clones.relay_output import validate_answer, fallback_html
from telethon.extensions.html import parse
answer = json.load(sys.stdin)
_, output = validate_answer({"lease_id": "lease_fixture", "outcome": "answered", "answer": answer, "duration_ms": 1}, ("relay_rich_messages",), {})
# A plain answer is sent as escaped text; a rich one through its HTML rendering.
html = fallback_html(output.flat_markdown) if output.format == "rich_markdown" else escape(output.fallback_text)
text, entities = parse(html)
print(json.dumps({"text": text, "entities": [{"type": type(entity).__name__, "offset": entity.offset, "length": entity.length, **({"url": entity.url} if hasattr(entity, "url") else {})} for entity in entities]}))
`], { cwd: process.env.LLV_RELAY_SERVICE_ROOT, env: { ...process.env, PYTHONPATH: process.env.LLV_RELAY_SERVICE_ROOT, PYTHONDONTWRITEBYTECODE: "1" }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  await child.stdin.write(JSON.stringify(answer));
  child.stdin.end();
  const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  return JSON.parse(stdout);
}

for (const [source, text, entities] of cases)
render(`owner reply renders Telegram entities: ${entities.map(entity => entity.type).join(", ")}`, async () => {
  const request = richRequest();
  const answer = ownerAnswer(source, request, { messageId: request.input.respond_to!, text: "Привіт", requestText: null });
  expect(answer).toMatchObject({ action: "reply", format: "rich_markdown" });
  expect(await serviceEntities(answer)).toEqual({ text, entities });
});

render("an answer the agent staged as plain still reaches the chat with clickable links", async () => {
  const request = richRequest();
  const text = "Найдешевше: [hetzner](https://www.hetzner.com/cloud) або [ovh](https://www.ovh.com/).";
  const owner = { messageId: request.input.respond_to!, text: "скільки коштує хостити", requestText: null };
  // The service escapes plain text, so the staged choice alone shows the brackets.
  const staged = { action: "reply", text, reply_to: owner.messageId, format: "plain", buttons: [] };
  expect(await serviceEntities(staged)).toEqual({ text, entities: [] });
  const answer = ownerAnswer(text, request, owner, [], false, { text, format: "plain", buttons: [], attachments: [] });
  expect(answer).toMatchObject({ format: "rich_markdown" });
  expect(await serviceEntities(answer)).toEqual({ text: "Найдешевше: hetzner або ovh.", entities: [
    { type: "MessageEntityTextUrl", offset: 12, length: 7, url: "https://www.hetzner.com/cloud" },
    { type: "MessageEntityTextUrl", offset: 24, length: 3, url: "https://www.ovh.com/" },
  ] });
});
