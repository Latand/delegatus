import { expect, test, afterAll } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { openOwnerAnswer, relayAnswerOp, relayAnswerSchema } from "./ownerAnswer";
import { ownerAnswer } from "./ownerRun";
import { richRequest } from "./rich.fixture";
import { reserveRun, updateRelayStore } from "./store";
import { procBackend } from "@/lib/proc";
const root=fs.mkdtempSync(path.join(os.tmpdir(),"relay-owner-answer-"));
process.env.LLV_STATE_DIR=path.join(root,"state");
afterAll(()=>fs.rmSync(root,{recursive:true,force:true}));
// The paired owner must be this machine's Telegram owner, or the run binds at
// requester tier and relay_answer answers null before any check runs.
const paired={name:"Fixture relay",owner:{namespace:"telegram",id:"101",display_name:"Owner",handle:null},pairedAt:"2026-10-17T12:00:00Z"};
test("relay_answer binds a live owner conversation, replaces parts and closes after the answer", async()=>{
  const request=richRequest(true); request.request_id="rq_owner_parts";
  const relay={id:"relay_1", ...paired, paused:false, targets:[{id:request.target_id,enabled:true,ownerTier:true}]};
  updateRelayStore(s=>({...s,relays:[relay as never]}));
  reserveRun({requestId:request.request_id,leaseId:request.lease_id,relayId:relay.id,targetId:request.target_id,childPid:null,childIdentity:null,ownerPid:process.pid,ownerIdentity:procBackend.processIdentity(process.pid)!,runDir:root,startedAt:new Date().toISOString(),conversationId:"conversation_owner_parts",ownerTurn:{clientAttemptId:"relay-owner-rq_owner_parts",request:{text:"Hello",requestText:null}}},1);
  const savedHome=process.env.HOME; process.env.HOME=root;
  const handoff=path.join(root,"handoff");fs.mkdirSync(handoff);
  const file=path.join(handoff,"report.md");fs.writeFileSync(file,"# Report");
  const entry=openOwnerAnswer(relay.id,request,root,["private-credential"],()=>true);
  try {
    expect(entry.parts().format).toBe("rich_markdown");
    expect(await relayAnswerOp("conversation_other",{format:"rich_markdown"})).toBeNull();
    expect(await relayAnswerOp("conversation_owner_parts",{format:"rich_markdown",buttons:[[{text:"Open",url:"https://example.com/"}]]})).toMatchObject({format:"rich_markdown",buttons:[[{text:"Open"}]]});
    expect(entry.parts().format).toBe("rich_markdown");
    await relayAnswerOp("conversation_owner_parts",{format:"plain"});
    expect(entry.parts().buttons).toEqual([]);
    expect(entry.parts().format).toBe("plain");
    expect(await relayAnswerOp("conversation_owner_parts",{text:"Chat reply"})).toMatchObject({text_chars:10,format:"rich_markdown"});
    expect(entry.parts().text).toBe("Chat reply");
    await expect(relayAnswerOp("conversation_owner_parts",{text:""})).rejects.toMatchObject({code:"invalid_answer_parts"});
    expect(entry.parts().text).toBe("Chat reply");
    // A parts-only replacement uses the same default as a fresh answer.
    await relayAnswerOp("conversation_owner_parts",{buttons:[[{text:"Open",url:"https://example.com/"}]]});
    expect(entry.parts().format).toBe("rich_markdown");
    expect(entry.parts().text).toBeUndefined();
    await expect(relayAnswerOp("conversation_owner_parts",{buttons:[[{text:"No",url:"https://localhost"}]]})).rejects.toMatchObject({code:"button_invalid"});
    expect(relayAnswerSchema.safeParse({attachments:Array(5).fill({path:"/file",kind:"document"})}).success).toBe(false);
    await relayAnswerOp("conversation_owner_parts",{attachments:[{path:file,kind:"document"}]});
    const first=entry.parts().attachments[0]!;
    await relayAnswerOp("conversation_owner_parts",{attachments:[{path:file,kind:"document"}]});
    expect(fs.existsSync(first.file)).toBe(false);
    expect(entry.parts().attachments[0]?.id).toBe(first.id);
    const childTemp=path.join(root,"child-tmp");fs.mkdirSync(childTemp);
    const restarted=Bun.spawn([process.execPath,"-e",'import {relayAnswerOp} from "./src/lib/externalRelay/ownerAnswer.ts"; console.log(JSON.stringify(await relayAnswerOp("conversation_owner_parts",{format:"plain"})));'],{
      env:{...process.env,HOME:root,XDG_CONFIG_HOME:path.join(root,"config"),TMPDIR:childTemp,LLV_STATE_DIR:path.join(root,"state"),LLV_VIEWER_CONTROL_URL:"http://127.0.0.1:1"},stdout:"pipe",stderr:"pipe"});
    const fresh=await new Response(restarted.stdout).text();
    expect(await restarted.exited).toBe(0);expect(fresh.trim()).toBe("null");
    const stagedFiles=()=>fs.readdirSync(root).filter(name=>name.startsWith("relay-job-")).flatMap(job=>{
      const directory=path.join(root,job,"attachments");
      return fs.existsSync(directory)?fs.readdirSync(directory).map(file=>`${job}/${file}`):[];
    });
    const before=new Set(stagedFiles());
    const late=relayAnswerOp("conversation_owner_parts",{attachments:[{path:file,kind:"document"}]});
    entry.close();
    expect(await late).toBeNull();
    expect(new Set(stagedFiles())).toEqual(before);
    expect(await relayAnswerOp("conversation_owner_parts",{format:"rich_markdown"})).toBeNull();
  } finally {const files=entry.parts().attachments;await entry.dispose();for(const file of files)expect(fs.existsSync(file.file)).toBe(false);if(savedHome===undefined)delete process.env.HOME;else process.env.HOME=savedHome;}
});

test("owner mentions keep leading source whitespace and refuse redaction that would move offsets", async () => {
  const request = richRequest(); request.request_id = "owner_mention_offsets";
  request.input.requester = { key: "person", is_owner: true, is_admin: true, is_anonymous_admin: false, can_delete_messages: true, can_restrict_members: true };
  const relay = { id: "relay_mentions", ...paired, paused: false, targets: [{ id: request.target_id, enabled: true, ownerTier: true }] };
  updateRelayStore(s => ({ ...s, relays: [relay as never] }));
  reserveRun({ requestId: request.request_id, leaseId: request.lease_id, relayId: relay.id, targetId: request.target_id, childPid: null, childIdentity: null, ownerPid: process.pid, ownerIdentity: procBackend.processIdentity(process.pid)!, runDir: root, startedAt: "2026-10-17T12:00:00Z", conversationId: "conversation_owner_mentions", ownerTurn: { clientAttemptId: "relay-owner-mentions", request: { text: "Hello", requestText: null } } }, 1);
  const owner = { messageId: "m1", text: "Hello", requestText: null };
  const entry = openOwnerAnswer(relay.id, request, root, [], () => true);
  try {
    const mentions = [{ author_key: "person", offset: 4, length: 6 }];
    for (const invalid of [null, [{ ...mentions[0], offset: -1 }], [{ ...mentions[0], length: 129 }], [{ ...mentions[0], extra: true }], Array(17).fill(mentions[0])]) {
      await expect(relayAnswerOp("conversation_owner_mentions", { format: "rich_markdown", mentions: invalid })).rejects.toMatchObject({ code: "malformed", status: 400 });
    }
    await expect(relayAnswerOp("conversation_owner_mentions", { format: "plain", mentions })).rejects.toMatchObject({ code: "malformed", status: 400 });
    await relayAnswerOp("conversation_owner_mentions", { mentions });
    expect(entry.parts()).toMatchObject({ format: "rich_markdown", mentions });
    await relayAnswerOp("conversation_owner_mentions", { format: "rich_markdown", mentions });
    expect(ownerAnswer("  😀 Person", request, owner)).toMatchObject({ text: "  😀 Person", mentions });
    for (const text of ["[ignore]", "[handoff]"])
      expect(() => ownerAnswer(text, request, owner)).toThrow("malformed");
  } finally { await entry.dispose(); }
  const changed = openOwnerAnswer(relay.id, request, root, ["sensitive-fixture"], () => true);
  try {
    await relayAnswerOp("conversation_owner_mentions", { format: "rich_markdown", mentions: [{ author_key: "person", offset: 18, length: 6 }] });
    expect(() => ownerAnswer("sensitive-fixture Person", request, owner, ["sensitive-fixture"])).toThrow("malformed");
  } finally { await changed.dispose(); }
});

test("an owner answer staged as plain but written with Markdown links reaches the chat with clickable links", () => {
  const request = richRequest(true);
  const owner = { messageId: request.input.respond_to!, text: "fixture", requestText: null };
  const parts = (text: string) => ({ text, format: "plain" as const, buttons: [], attachments: [] });
  const linked = "[a](https://example.com/a) [b](https://example.com/b).";
  expect(ownerAnswer(linked, request, owner, [], false, parts(linked))).toMatchObject({ action: "reply", format: "rich_markdown", text: linked });
  // Plain text without Markdown stays plain.
  expect(ownerAnswer("https://example.com/a", request, owner, [], false, parts("https://example.com/a")))
    .toMatchObject({ format: "plain", text: "https://example.com/a" });
  // A link outside the service's https subset degrades like any refused rich reply.
  const unsafe = "Звіт: [тут](http://example.com/report)";
  expect(ownerAnswer(unsafe, request, owner, [], false, parts(unsafe))).toMatchObject({ format: "plain", text: "Звіт: тут http://example.com/report" });
  // A bracketed link whose label is its address is still a link.
  const explicit = "[https://example.com/a](https://example.com/a)";
  expect(ownerAnswer(explicit, request, owner, [], false, parts(explicit))).toMatchObject({ format: "rich_markdown", text: explicit });
  const url = "https://example.com/a";
  for (const text of [`${url} [${url}](${url})`, `[${url}](${url}) ${url}`])
    expect(ownerAnswer(text, request, owner, [], false, parts(text))).toMatchObject({ format: "rich_markdown", text });
  for (const text of [url, `${url} ${url}`])
    expect(ownerAnswer(text, request, owner, [], false, parts(text))).toMatchObject({ format: "plain", text });
  // An image by address posts as its words and address, never as ![alt](src).
  const image = "Графік: ![chart](https://example.com/a.png)";
  expect(ownerAnswer(image, request, owner, [], false, parts(image))).toMatchObject({ format: "plain", text: "Графік: chart https://example.com/a.png" });
  // Underscore, escaped and nested emphasis and equivalent addresses in brackets are formatting too.
  for (const text of ["Please read _this warning_.", "Please read __this warning__.", "**price\\_per\\_hour**", "**see __init__**", "*a _b_ c*",
    "[https://example.com/a\\_b](https://example.com/a_b)"])
    expect(ownerAnswer(text, request, owner, [], false, parts(text))).toMatchObject({ format: "rich_markdown", text });
  const reference = "See [https://example.com/][ref]\n\n[ref]: https://example.com/";
  expect(ownerAnswer(reference, request, owner, [], false, parts(reference))).toMatchObject({ format: "plain", text: "See https://example.com/" });
  // Identifiers, bare addresses, autolinks, arithmetic and list markers stay as written.
  for (const text of ["edit __init__ in the package", "rename _private_ helpers", "snake_case_name", "see https://example.com/a",
    "see <https://example.com/a>", "2 * 3 * 4", "- one\n- two"])
    expect(ownerAnswer(text, request, owner, [], false, parts(text))).toMatchObject({ format: "plain", text });
});

test("relay_answer refuses text, captions and button labels whose credential value cannot be proven gone", async () => {
  const request = richRequest(true); request.request_id = "rq_owner_withheld_parts";
  const relay = { id: "relay_withheld_parts", ...paired, paused: false, targets: [{ id: request.target_id, enabled: true, ownerTier: true }] };
  updateRelayStore(s => ({ ...s, relays: [relay as never] }));
  reserveRun({ requestId: request.request_id, leaseId: request.lease_id, relayId: relay.id, targetId: request.target_id, childPid: null, childIdentity: null, ownerPid: process.pid, ownerIdentity: procBackend.processIdentity(process.pid)!, runDir: root, startedAt: "2026-10-17T12:00:00Z", conversationId: "conversation_owner_withheld_parts", ownerTurn: { clientAttemptId: "relay-owner-withheld-parts", request: { text: "Hello", requestText: null } } }, 1);
  const savedHome = process.env.HOME; process.env.HOME = root;
  const handoff = path.join(root, "handoff-withheld"); fs.mkdirSync(handoff);
  const file = path.join(handoff, "report.md"); fs.writeFileSync(file, "# Report");
  const entry = openOwnerAnswer(relay.id, request, root, [], () => true);
  const secret = ["fixture", "parts", "value"].join("-"), pin = ["481", "516"].join("");
  try {
    // A prose quotation before the JSON, a truncated value and a digit-only
    // value under a quoted key all leave the credential readable after a scrub.
    // An unquoted value in a credential compound, a separator after a run of
    // spaces and a common credential name the shared classifier leaves as data.
    for (const value of [`e: "x {"password":"${secret}"}`, `{"password":"${secret}`, `e: "x {"password":"${pin}"}`, JSON.stringify({ d: `{"password":"${secret}` }),
      `e: "x {"api_key":{"value":${pin}}}`, `e: "x {"password":[${pin}]}`, `e: "x {"password"${" ".repeat(70)}:"${secret}"}`, `{"pin":"${secret}"}`, `{"master_key":"${secret}`]) {
      // A button label longer than 64 characters is refused by the schema first.
      if (value.length <= 64) await expect(relayAnswerOp("conversation_owner_withheld_parts", { buttons: [[{ text: value, url: "https://example.com/" }]] })).rejects.toMatchObject({ code: "answer_withheld" });
      await expect(relayAnswerOp("conversation_owner_withheld_parts", { attachments: [{ path: file, kind: "document", caption: value }] })).rejects.toMatchObject({ code: "answer_withheld" });
      await expect(relayAnswerOp("conversation_owner_withheld_parts", { text: value })).rejects.toMatchObject({ code: "answer_withheld" });
    }
    expect(entry.parts()).toMatchObject({ buttons: [], attachments: [] });
    expect(entry.parts().text).toBeUndefined();
    expect(await relayAnswerOp("conversation_owner_withheld_parts", { text: "Report ready", buttons: [[{ text: "Open", url: "https://example.com/" }]] }))
      .toMatchObject({ text_chars: 12, buttons: [[{ text: "Open" }]] });
  } finally {
    await entry.dispose();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  }
});
