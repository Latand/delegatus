import { expect, test } from "bun:test";
import { answerCapabilities, checkedAnswerV2, richTextRefusal, checkedButtons, checkedCaption, withAnswerParts } from "./answerV2";
import { answerSchema, checkedAnswer, requestSchema, RELAY_SERVICE_STATUS } from "./protocol";
import { sampleRequest } from "./request.fixture";
import { richRequest } from "./rich.fixture";
const request = richRequest(true);
const caps = answerCapabilities(request, "codex");
const reply = (text: string, format = "rich_markdown", extra = {}) => ({ action: "reply", text, reply_to: "unknown", format, ...extra });
test("negotiated rich model replies cannot set service status", () => {
  const request = richRequest();
  request.features!.push(RELAY_SERVICE_STATUS);
  const raw = reply("Which project?", "rich_markdown", { service: { code: "no_answer", language: null } });
  expect(checkedAnswerV2(raw, request, answerCapabilities(request, "codex")))
    .toEqual({ action: "reply", text: "Which project?", reply_to: null, format: "rich_markdown", buttons: [] });
});
test("negotiation requires per-request features, guide and attachment limits", () => {
  expect(caps).toMatchObject({ rich: true, media: true, generate: true, plainMax: 4000, richMax: 32000 });
  expect(answerCapabilities(request, "claude").generate).toBe(false);
  expect(answerCapabilities({ ...request, features: undefined }, "codex").rich).toBe(false);
  expect(answerCapabilities({ ...request, features: ["relay_media_out"] }, "codex").media).toBe(false);
  expect(answerCapabilities({ ...request, input: { ...request.input, format: undefined } }, "codex")).toMatchObject({ rich: false, plainMax: 4000 });
  const legacy = requestSchema.parse(sampleRequest);
  expect(withAnswerParts(answerSchema, answerCapabilities(legacy, "codex"))).toBe(answerSchema);
  expect(checkedAnswerV2(reply("hi"), legacy, answerCapabilities(legacy, "codex"))).toEqual(checkedAnswer(reply("hi"), legacy));
});
test("service limits bound negotiated capabilities and the first composed answer", () => {
  const request = richRequest();
  request.input.format!.formats = { plain: 2000, rich_markdown: 6000 };
  request.answer.max_chars = 5000;
  const caps = answerCapabilities(request, "codex");
  expect(caps).toMatchObject({ plainMax: 2000, richMax: 5000 });
  expect(answerCapabilities({ ...request, features: undefined }, "codex")).toMatchObject({ rich: false, plainMax: 2000 });
  expect(checkedAnswerV2(reply("я".repeat(5000)), request, caps)?.text).toHaveLength(5000);
  expect(checkedAnswerV2(reply("я".repeat(7200)), request, caps)).toBeNull();
  request.answer.max_chars = 1000;
  expect(answerCapabilities(request, "codex")).toMatchObject({ plainMax: 1000, richMax: 1000 });
});

test("plain and rich caps count code points, preserve rich bytes, and downgrade once", () => {
  expect(checkedAnswerV2(reply("😀".repeat(4000), "plain"), request, caps)?.text.length).toBe(8000);
  expect(checkedAnswerV2(reply("x".repeat(4001), "plain"), request, caps)).toBeNull();
  expect(checkedAnswerV2(reply("😀".repeat(32000)), request, caps)?.text.length).toBe(64000);
  expect(checkedAnswerV2(reply("x".repeat(32001)), request, caps)).toBeNull();
  const drops: import("./answerV2").AnswerDrop[] = [];
  expect(checkedAnswerV2(reply("<b>hi</b>"), request, caps, undefined, drops)).toMatchObject({ format: "plain", text: "<b>hi</b>", reply_to: null });
  expect(drops).toHaveLength(1);
  expect(checkedAnswerV2(reply("<b>" + "x".repeat(4001)), request, caps)).toBeNull();
});
test("rich validation checks syntax, code exceptions, blocks, depth and columns", () => {
  for (const text of ["<b>x</b>", "<https://example.com>", "![x](https://example.com/x)", "[a](http://example.com)", "[a](tg://user?id=1)", "[a]: https://example.com", "[^a]", "[a](https://127.0.0.1)"])
    expect(richTextRefusal(text, caps)).not.toBeNull();
  for (const text of ["\\<b>literal", "`<b>x</b>`", "```html\n<b>x</b>\n```", "[a](https://example.com)"])
    expect(richTextRefusal(text, caps)).toBeNull();
  for (const text of ["[a [b]](tg://user?id=1)", "[a [b]](https://127.0.0.1)"])
    expect(richTextRefusal(text, caps)).toBe("link");
  expect(richTextRefusal("[a [b]](https://example.com)", caps)).toBeNull();
  expect(richTextRefusal("[a \\[b\\]](https://example.com)", caps)).toBeNull();
  expect(richTextRefusal(Array(500).fill("# x").join("\n"), caps)).toBeNull();
  expect(richTextRefusal(Array(501).fill("# x").join("\n"), caps)).toBe("blocks");
  const table=(rows:number)=>`| A | B |\n| --- | --- |\n${Array(rows).fill("| x | y |").join("\n")}`;
  expect(richTextRefusal(table(499),caps)).toBeNull();
  expect(richTextRefusal(table(500),caps)).toBe("blocks");
  expect(richTextRefusal(Array.from({length:200},(_,i)=>`> Quote ${i}\n\nParagraph ${i}`).join("\n\n"),caps)).toBe("blocks");
  expect(richTextRefusal([...Array.from({length:166},(_,i)=>`> Quote ${i}\n\nParagraph ${i}`),"# one","# two"].join("\n\n"),caps)).toBeNull();
  expect(richTextRefusal([...Array.from({length:167},(_,i)=>`> Quote ${i}\n\nParagraph ${i}`)].join("\n\n"),caps)).toBe("blocks");
  expect(richTextRefusal(Array(500).fill("# a|b").join("\n"), caps)).toBeNull();
  expect(richTextRefusal(Array(501).fill("# a|b").join("\n"), caps)).toBe("blocks");
  expect(richTextRefusal("| a | b |\n| --- | --- |\n| x | y |", caps)).toBeNull();
  expect(richTextRefusal(">".repeat(16) + " x", caps)).toBeNull();
  expect(richTextRefusal(">".repeat(17) + " x", caps)).toBe("depth");
  expect(richTextRefusal(">".repeat(17) + " ```", caps)).toBe("depth");
  expect(richTextRefusal("\\`<b>raw</b>`", caps)).toBe("raw_html");
  expect(richTextRefusal("|" + Array(20).fill("x").join("|") + "|\n|" + Array(20).fill("---").join("|") + "|", caps)).toBeNull();
  expect(richTextRefusal("|" + Array(21).fill("x").join("|") + "|\n|" + Array(21).fill("---").join("|") + "|", caps)).toBe("table_columns");
});
test("nested link labels are scanned in linear time at the rich source limit",()=>{
  const text="[".repeat(16000)+"]".repeat(16000);
  const start=performance.now();
  expect(richTextRefusal(text,caps)).toBeNull();
  expect(performance.now()-start).toBeLessThan(100);
});
test("buttons and captions enforce every wire bound", () => {
  const good = { text: "x".repeat(64), url: "https://example.com/" };
  expect(checkedButtons([Array(3).fill(good), Array(3).fill(good), [good]], caps)).toHaveLength(2);
  const bad = ["http://example.com", "tg://user?id=1", "https://" + ["a", "b"].join(":") + "@example.com", "https://127.0.0.1", "https://" + [10,1,2,3].join("."), "https://[::1]", "https://[::ffff:127.0.0.1]", "https://localhost", "https://a.localhost"];
  for (const url of bad) expect(checkedButtons([[{ ...good, url }]], caps)).toEqual([]);
  for (const text of [" ", "x".repeat(65), "a\nb"]) expect(checkedButtons([[{ ...good, text }]], caps)).toEqual([]);
  const prefix = "https://example.com/";
  expect(checkedButtons([[{ ...good, url: prefix + "x".repeat(2048 - prefix.length) }]], caps)[0]).toHaveLength(1);
  expect(checkedButtons([[{ ...good, url: prefix + "x".repeat(2049 - prefix.length) }]], caps)).toEqual([]);
  expect(checkedCaption("😀".repeat(512))).toBe("😀".repeat(512));
  expect(checkedCaption("😀".repeat(513))).toBe("😀".repeat(512));
});
test("ignore strips parts; a media-only reply keeps its local references for staging", () => {
  expect(checkedAnswerV2({ ...reply(""), action: "ignore", buttons: [[{text:"x",url:"https://example.com"}]] }, request, caps)).toEqual({ action: "ignore", text: "", reply_to: null, format: "plain", buttons: [] });
  expect(checkedAnswerV2(reply("", "plain", { attachments: [{path:"exec-1.png",kind:"photo",caption:"x"}] }), request, caps)).not.toBeNull();
});

test("a plain reply carrying Markdown is sent formatted so its links stay clickable", () => {
  const linked = "[a](https://example.com/a) and [b](https://example.com/b)";
  const drops: import("./answerV2").AnswerDrop[] = [];
  expect(checkedAnswerV2(reply(linked, "plain"), request, caps, undefined, drops)).toMatchObject({ format: "rich_markdown", text: linked });
  expect(checkedAnswerV2(reply("**Done** with `fix`", "plain"), request, caps)).toMatchObject({ format: "rich_markdown", text: "**Done** with `fix`" });
  expect(drops).toEqual([]);
  // Text without Markdown keeps the plain choice, including bare links and list markers.
  // A link written in brackets is formatting even when its label is the address.
  const explicit = "Prices: [https://example.com/a](https://example.com/a)";
  expect(checkedAnswerV2(reply(explicit, "plain"), request, caps)).toMatchObject({ format: "rich_markdown", text: explicit });
  const url = "https://example.com/a";
  for (const text of [`${url} [${url}](${url})`, `[${url}](${url}) ${url}`])
    expect(checkedAnswerV2(reply(text, "plain"), request, caps)).toMatchObject({ format: "rich_markdown", text });
  for (const text of [url, `${url} ${url}`])
    expect(checkedAnswerV2(reply(text, "plain"), request, caps)).toMatchObject({ format: "plain", text });
  expect(checkedAnswerV2(reply("*Note:* see [b](https://example.com/b)", "plain"), request, caps)).toMatchObject({ format: "rich_markdown" });
  for (const text of ["see https://example.com/a for details", "- one\n- two", "5 * 3 * 2 = 30", "snake_case_name",
    "edit __init__ in the package", "rename _private_ helpers"])
    expect(checkedAnswerV2(reply(text, "plain"), request, caps)).toMatchObject({ format: "plain", text });
  // The receiving service admits only public https links in rich text. Outside that
  // subset the reply degrades as a refused rich reply always has, never as raw syntax.
  expect(checkedAnswerV2(reply("Read [the notes](http://example.com/notes) first", "plain"), request, caps))
    .toMatchObject({ format: "plain", text: "Read the notes http://example.com/notes first" });
  // An image by address cannot post in rich text; plain text keeps its words and address.
  expect(checkedAnswerV2(reply("Chart: ![chart](https://example.com/a.png)", "plain"), request, caps))
    .toMatchObject({ format: "plain", text: "Chart: chart https://example.com/a.png" });
  expect(checkedAnswerV2(reply("Chart: ![](https://example.com/a.png)", "plain"), request, caps))
    .toMatchObject({ format: "plain", text: "Chart: https://example.com/a.png" });
  // Underscore emphasis over words, emphasis around escaped or nested content,
  // and links whose label is the address written another way are formatting.
  for (const text of ["Please read _this warning_.", "Please read __this warning__.", "**price\\_per\\_hour**", "**see __init__**", "*a _b_ c*",
    "[https://example.com/a\\_b](https://example.com/a_b)"])
    expect(checkedAnswerV2(reply(text, "plain"), request, caps)).toMatchObject({ format: "rich_markdown", text });
  // The rich subset refuses reference links; the plain fallback keeps the address without the syntax.
  expect(checkedAnswerV2(reply("See [https://example.com/][ref]\n\n[ref]: https://example.com/", "plain"), request, caps))
    .toMatchObject({ format: "plain", text: "See https://example.com/" });
  for (const text of ["see <https://example.com/a> for details", "www.example.com is up"])
    expect(checkedAnswerV2(reply(text, "plain"), request, caps)).toMatchObject({ format: "plain", text });
});

test("rich replies keep formatting around mention labels and still refuse unsafe targets", () => {
  const mention = "[Person](tg://user?id=7)";
  const literal = "`" + mention + "`";
  const rest = `**update** [source](https://example.org) ${literal}`;
  expect(checkedAnswerV2(reply(`${mention}, ${rest}`), request, caps))
    .toMatchObject({ format: "rich_markdown", text: `Person, ${rest}` });
  for (const unsafe of ["[bad](https://localhost)", "[bad](tg://user?id=invalid)", "[bad](http://example.org)"]) {
    const drops: import("./answerV2").AnswerDrop[] = [];
    expect(checkedAnswerV2(reply(`${mention} **update** ${unsafe}`), request, caps, undefined, drops))
      .toMatchObject({ format: "plain" });
    expect(drops).toEqual([{ part: "text", reason: "link" }]);
  }
});

test("an indented Telegram mention keeps the surrounding relay answer rich", () => {
  const drops: import("./answerV2").AnswerDrop[] = [];
  expect(checkedAnswerV2(reply("**Intro**\n    [x](tg://user?id=5)"), request, caps, undefined, drops))
    .toMatchObject({ format: "rich_markdown", text: "**Intro**\n    x" });
  expect(drops).toEqual([]);
});

test("removing a Telegram link keeps typed relay mentions on their original person", () => {
  const prefix = "😀 [𐐷](tg://user?id=7) ";
  const mention = { author_key: "u1", offset: [...prefix].length, length: 6 };
  expect(checkedAnswerV2(reply(prefix + "Person", "rich_markdown", { mentions: [mention] }), request, caps))
    .toMatchObject({ format: "rich_markdown", text: "😀 𐐷 Person", mentions: [{ ...mention, offset: 4 }] });
});
