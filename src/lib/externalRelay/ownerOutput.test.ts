import { expect, test } from "bun:test";
import { OwnerAnswerWithheld, scrubOwnerAnswerText, scrubOwnerOutput, scrubOwnerReply } from "./ownerOutput";
import { ownerTurnDiagnostic } from "./diagnostic";

test("owner diagnostics scrub complete hostile input before clipping and fail closed", () => {
  const secret = ["fixture", "diagnostic", "credential"].join("-");
  const encoded = Array.from(secret, c => `%${c.charCodeAt(0).toString(16)}`).join("");
  for (const input of [new Error(`launch refused ${secret} /srv/fixture/private.txt`),
    `launch refused ${encoded}`, JSON.stringify({ password: secret }),
    `launch refused -----BEGIN PRIVATE KEY-----\nfixture-material`,
    "🙂".repeat(1030) + secret]) {
    for (const source of ["exception", "launch", "observation"] as const) {
      const diagnostic = ownerTurnDiagnostic(source, input, [secret]);
      expect(diagnostic.source).toBe(source);
      expect(Array.from(diagnostic.message).length).toBeLessThanOrEqual(1024);
      for (const sensitive of [secret, encoded, "/srv/fixture/private.txt", "fixture-material"])
        expect(diagnostic.message).not.toContain(sensitive);
    }
  }
  expect(ownerTurnDiagnostic("exception", null).message).toContain("without further details");
});

test.each([
  ["reported message", "/ai а так працюєш?"],
  ["short commands", "/ai /q /help /start"],
  ["bot command", "/manipulator@SomeBot"],
  ["bot mentions", "@SomeBot @AnotherBot"],
  ["quoted command", "Received «/ai а так працюєш?»"],
  ["code command", "Try `/q` or \"/ai\"."],
  ["root prefixes", "/tmpbot /etcetera /homework /UsersBot /private_chat /home_password /rootSecret"],
  ["known roots with suffix-like names", "/etcetera /tmpcache /privateer"],
  ["fractions and ratios", "1/2 3/4 16:9 1 / 2 /3"],
  ["ordinary prose", "Hello! Так, працюю. input/output and/or"],
  ["web links", "https://example.test/docs/work http://example.test/help"],
  ["query links", "[Post](https://example.blog/?p=12345), [Index](https://example.test/?id=a%20b&page=2#results)."],
  ["balanced link parentheses", "[Read](https://example.test/(appendix)?page=2)."],
  ["link in structured text", JSON.stringify({ detail: "[Post](https://example.blog/?p=12345)" })],
  ["URL root names", "https://example.test/tmp/file https://example.test/home/file"],
  ["command beside a URL", "/ai https://example.test/docs/work @SomeBot"],
  ["marker-like prose", "\uE000relay0\uE000relay /homework /ai"],
  ["structured commands", JSON.stringify({ command: "/homework", detail: "/ai @SomeBot" })],
])("owner output preserves %s", (_name, text) => {
  expect(scrubOwnerOutput(text)).toBe(text);
});

const posix = (...segments: string[]) => ["", ...segments].join("/");

test.each([
  ["home relative", "~/relay-fixture/note.txt"],
  ["named home relative", "~fixture/relay-fixture/note.txt"],
  ["two POSIX segments", posix("workspace", "note.txt")],
  ["deep POSIX path", posix("workspace", "relay-fixture", "note.txt")],
  ["escaped space", String.raw`~/relay\ fixture/note.txt`],
  ["POSIX escaped space", String.raw`/workspace/relay\ fixture/note.txt`],
  ...[2, 3, 4].flatMap(count => {
    const path = `${"/".repeat(count)}workspace/private-note.txt`;
    return [
      [`${count} leading slashes`, path],
      [`${count} leading slashes in code`, `Use \`${path}\` here.`],
    ];
  }),
  ["known root before comma", "Path: /tmp, done."],
  ["known root before semicolon", "Path: /etc; done."],
  ["known root before closing parenthesis", "Path: (/var) done."],
  ["known root in shell command", "cat /etc; printf done"],
  ["file URI", "file:///workspace/relay-fixture/note.txt"],
  ["remote file URI", "file://fixture-host/share/note.txt"],
  ["drive path", String.raw`C:\relay-fixture\note.txt`],
  ["drive with forward slashes", "D:/relay-fixture/note.txt"],
  ["UNC path", String.raw`\\fixture-host\share\note.txt`],
  ...["home", "Users", "root", "tmp", "var", "etc", "opt", "private", "mnt", "srv", "proc"]
    .flatMap(root => [[`${root} root`, posix(root)], [`${root} descendant`, posix(root, "relay-fixture", "note.txt")]]),
])("owner output redacts %s", (_name, text) => {
  const output = scrubOwnerOutput(`Location: ${text}`);
  expect(output).not.toContain(text);
  expect(output).toMatch(/\[path\]|~|…/);
  expect(output).toStartWith("Location: ");
});

test.each([
  ["comma prose", "Path: /tmp, done.", "Path: [path], done."],
  ["semicolon prose", "Path: /etc; done.", "Path: [path]; done."],
  ["closing parenthesis", "Path: (/var) done.", "Path: ([path]) done."],
  ["shell separator", "cat /etc; printf done", "cat [path]; printf done"],
])("owner output redacts a punctuated root in %s", (_name, input, expected) => {
  expect(scrubOwnerOutput(input)).toBe(expected);
});

test.each([
  ["known credential", ["fixture", "relay", "access", "value"].join("-"), true],
  ["opaque capability", "q".repeat(43), false],
  ["hex credential", "a".repeat(64), false],
  ["provider credential", "sk-" + "a".repeat(48), false],
  ["private armor", ["-----BEGIN PRIVATE KEY-----", "fixture-private-material", "-----END PRIVATE KEY-----"].join("\n"), false],
] as const)("owner output redacts %s beside commands", (_name, secret, known) => {
  const output = scrubOwnerOutput(`/ai @SomeBot ${secret}`, known ? [secret] : []);
  expect(output).toBe("/ai @SomeBot [redacted]");
});

test("owner output still scrubs structured and encoded credentials", () => {
  const secret = ["fixture", "relay", "access", "value"].join("-");
  expect(scrubOwnerOutput(JSON.stringify({ command: "/ai", password: secret })))
    .toBe(JSON.stringify({ command: "/ai", password: "[redacted]" }));
  expect(scrubOwnerOutput(JSON.stringify({ command: "/homework", credentials: { value: "/homework" } })))
    .toBe(JSON.stringify({ command: "/homework", credentials: "[redacted]" }));
  const encoded = Array.from(secret, char => `%${char.charCodeAt(0).toString(16)}`).join("");
  expect(scrubOwnerOutput(`/ai ${encoded}`, [secret])).toBe("[redacted]");
  expect(scrubOwnerOutput("Command /homework", ["/homework"])).toBe("Command [redacted]");
});

test("owner output withholds URL credentials while keeping an adjacent public link intact", () => {
  const value = ["fixture", "url", "credential", "value"].join("-");
  const providerKey = "sk-" + "z".repeat(48);
  const publicLink = "[Post](https://example.blog/?p=12345)";
  const userInfo = new URL("https://example.test/?id=4");
  userInfo.username = "fixture";
  userInfo.password = value;
  for (const [url, credentials, secret] of [
    [`https://example.test/?id=${value}`, [value], value],
    [`https://example.test/?id=${providerKey}`, [], providerKey],
    [`https://example.test/?password=${value}`, [], value],
    [`https://example.test/?x-amz-signature=${value}`, [], value],
    [`https://example.test/#access_token=${value}`, [], value],
    [userInfo.href, [], value],
    [`https://example.test/?details=${encodeURIComponent(JSON.stringify({ password: value }))}`, [], value],
  ] as const) {
    const output = scrubOwnerOutput(`[Fixture](${url}) · ${publicLink}`, credentials);
    expect(output).not.toContain(secret);
    expect(output).toContain("[redacted");
    expect(output).toEndWith(publicLink);
  }
  // Raw and decoded credential passes disagree on these encodings, so the
  // egress boundary withholds the entire answer.
  for (const url of [`https://example.test/?api%5Fkey=${value}`,
    `https://example.test/?next=${encodeURIComponent(`https://example.test/?password=${value}`)}`]) {
    expect(scrubOwnerOutput(`[Fixture](${url}) · ${publicLink}`)).toBe("[redacted]");
  }
});

test("plain owner projection scrubs a credential formed when Markdown emphasis is removed", () => {
  const credential = ["fixture", "joined", "value"].join("-");
  const answer = { action: "reply", text: "fixture-**joined**-value", reply_to: null };
  expect(scrubOwnerReply(answer, [credential], true)).toMatchObject({ text: "[redacted]" });
});

test.each(["/home_password", "/UsersSecret", "/rootAccessToken", String.raw`/home_\u0070assword`])(
  "owner output still recognizes sensitive command-shaped field %s", key => {
    const secret = ["fixture", "field", "value"].join("-");
    const text = `{"${key}":"${secret}"}`;
    const output = scrubOwnerOutput(text);
    expect(output).not.toContain(secret);
    expect(output).toContain("[redacted]");
  },
);

test("owner output withholds base64 and escaped base64 copies of known credentials", () => {
  const credential = ["synthetic", "owner", "credential"].join("-");
  for (const encoding of ["base64", "base64url"] as const) {
    const value = Buffer.from(credential).toString(encoding);
    const escaped = Array.from(value, c => `%${c.charCodeAt(0).toString(16)}`).join("");
    for (const text of [value, escaped]) {
      expect(scrubOwnerOutput(`Value: ${text}`, [credential])).not.toContain(value);
      expect(scrubOwnerOutput(`Value: ${text}`, [credential])).not.toContain(text);
    }
  }
});

test("configured Cloud credentials are withheld by plain and structured owner egress", () => {
  const previous = process.env.LLV_CODEX_CLOUD_TOKEN;
  const credential = ["synthetic", "cloud", "transport", "credential"].join("-");
  process.env.LLV_CODEX_CLOUD_TOKEN = credential;
  try {
    const percent = (text: string) => Array.from(text, c => `%${c.charCodeAt(0).toString(16)}`).join("");
    for (const value of [credential, percent(credential), Buffer.from(credential).toString("base64"), Buffer.from(credential).toString("base64url"),
      percent(Buffer.from(credential).toString("base64")), Array.from(credential, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")]) {
      const plain = scrubOwnerOutput(`Value: ${value}`);
      const reply = scrubOwnerReply({ action: "reply", text: value, buttons: [[{ text: value, url: `https://example.test/?value=${value}` }]] });
      for (const clean of [plain, JSON.stringify(reply)]) {
        expect(clean).not.toContain(credential); expect(clean).not.toContain(value);
      }
    }
    const decision = { action: "call", calls: [{ tool: "lookup_notes", arguments: JSON.stringify({ query: credential }) }] };
    expect(scrubOwnerReply(decision)).toBe(decision);
    expect(scrubOwnerReply({ action: "reply", text: "Ready" })).toEqual({ action: "reply", text: "Ready" });
  } finally { if (previous === undefined) delete process.env.LLV_CODEX_CLOUD_TOKEN; else process.env.LLV_CODEX_CLOUD_TOKEN = previous; }
});

test("structured owner replies refuse every string whose credential the scrub cannot prove gone", () => {
  const secret = ["fixture", "structured", "reply", "value"].join("-"), pin = ["481", "516"].join("");
  const leaky = [`error: "request failed {"password":"${secret}"}`, `{"password":"${secret}`, `error: "request failed {"password":"${pin}"}`];
  for (const value of leaky) {
    expect(() => scrubOwnerAnswerText(value)).toThrow(OwnerAnswerWithheld);
    for (const reply of [{ action: "reply", text: value }, { action: "reply", text: "Ready", buttons: [[{ text: value, url: "https://example.test/" }]] }]) {
      expect(() => scrubOwnerReply(reply, [], false, true)).toThrow(OwnerAnswerWithheld);
      // Diagnostics and other egress keep the redacting contract.
      expect(() => scrubOwnerReply(reply)).not.toThrow();
    }
  }
  expect(scrubOwnerReply({ action: "reply", text: "Ready" }, [], false, true)).toEqual({ action: "reply", text: "Ready" });
});
