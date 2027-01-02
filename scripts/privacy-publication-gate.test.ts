import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { deflateSync } from "node:zlib";
import { pathToFileURL } from "node:url";

import { auditGithubPublication, shouldFailGithubAudit } from "./privacy-github-audit";
import { knownValueFingerprint } from "./generate-privacy-known-value-fingerprints";
import {
  commitMessageAddressReview,
  commitMessageFindings,
  formatPrivacyReport,
  mergeBoundaryReview,
  sensitiveClasses,
  TRUSTED_TELEGRAM_VENDOR_EXEMPT_FINDING_CLASSES,
  TRUSTED_TELEGRAM_VENDOR_ROOT_DIGEST,
  trustedVendorRootDigest,
  trustedVendorRootMatches,
} from "./privacy-publication-gate";

import { runPrivacyTestProcess } from "./privacy-test-process";
import { PRIVACY_GENERATOR_BUN_VERSION, privacyGeneratorRuntime } from "./privacy-generator-runtime";
import { assertPrivacyWorkBound } from "./privacy-work-bound";

const gate = join(import.meta.dir, "privacy-publication-gate.ts");
const temporaryDirectories: string[] = [];
const escapedVersionSourceLines = [
  String.raw`  expect(pinnedBunVersion("RUN npm install -g bun@1.4.0\nRUN npm install -g bun@1.4.0")).toBe("1.4.0");`,
  String.raw`  expect(() => pinnedBunVersion("npm install -g bun@1.4.0\nnpm install -g bun@1.3.3")).toThrow();`,
];
const packageVersionSamples = [
  ["pkg", "1.2.3"].join("@"),
  ["@scope/pkg", "1.2.3"].join("@"),
  ["delegatus", "1.9.0"].join("@"),
  ["fixture-package", "1.2.3"].join("@"),
  ["pkg", "1.2.3-beta.1"].join("@"),
  ["pkg", "1.2.3+sha"].join("@"),
  ["pkg", "1.2.3+sha.abc"].join("@"),
  ["pkg", "1.2"].join("@"),
  ["pkg", "1.2.3.4"].join("@"),
  ["pkg", "1.2.3-beta"].join("@"),
  ["pkg", "1.2.3-beta.rc"].join("@"),
  ["pkg", "1.2.3-beta.com"].join("@"),
  ...[
    String.raw`\n`, String.raw`\t`, String.raw`\r`, String.raw`\x0a`, String.raw`\x0A`,
    String.raw`\u000a`, String.raw`\u000A`, String.raw`\u{000a}`, String.raw`\u{000A}`, String.raw`\tail`,
  ]
    .map((escape) => ["pkg", "1.2.3"].join("@") + escape),
  `Inspect \`${["pkg", "1.2.3"].join("@")}\`.`,
  `Inspect [${["pkg", "1.2.3+sha.abc"].join("@")}](https://fixture.invalid).`,
  `Encoded preface %41: \`${["pkg", "1.2.3"].join("@")}\`.`,
  ...[" ", "\t", "\r", "\n", "\v", "\f", '"', "'", "`", ")", "]", ",", ";", ":"]
    .map((boundary) => ["pkg", "1.2.3+sha.abc"].join("@") + boundary),
];
const versionLookingRealAddresses = [
  [["pkg", "1.2.3"].join("@"), String.raw`\x0a`, ["probe", "b.io"].join("@")].join(""),
  [["probe", "1.2.3"].join("@"), String.raw`\x61.com`].join(""),
  ...[
    String.raw`1.2.3\u0061.com`,
    String.raw`1.2.3\u002ecom`,
    String.raw`1.2.3\uFF0Ecom`,
    String.raw`1.2.3\u{61}.com`,
    String.raw`1.2.3\u{2e}com`,
  ].map((domain) => ["probe", domain].join("@")),
  ...[".com", ".\u{1F130}.com", ".%F0%9F%84%B0.com", ".&#x1F130;.com"]
    .flatMap((suffix) => [
      `\`${["probe", "1.2.3"].join("@")}\`${suffix}`,
      `[${["probe", "1.2.3"].join("@")}](https://fixture.invalid)${suffix}`,
    ]),
  `\`${["pkg", "1.2.3"].join("@")}\` and ${["pkg", "1.2.3"].join("@")} . ${["probe", "1.2.3"].join("@")}\`.com`,
  `\`${["probe", "1.2.3+sha.abc"].join("@")}\`.com`,
  ...[".", "/", "!", "?", ">tail", "}", "=", "%20", "&#32;", "\u00A0", "\u200B", "💡"]
    .map((suffix) => ["probe", "1.2.3"].join("@") + suffix),
  ...["1.2.3.4.5", "1.2.3-beta.", "1.2.3+sha.", "1.2.3-beta%2E1", "1.2.3+sha&#46;abc", "1.2.3-beta.1+sha", "1.2.3-beta.rc.1+sha.2"]
    .map((domain) => ["probe", domain].join("@")),
  ["probe", "1.2.3"].join("%40"),
  ["probe", "1.2.3"].join("&#64;"),
  ["a", "1.2.3.com"].join("@"),
  ["probe", "1.2.3\u{1F130}.com"].join("@"),
  ["probe", "1.2.3%F0%9F%84%B0.com"].join("@"),
  ["probe", "1.2.3&#x1F130;.com"].join("@"),
  ["probe", "1.2.3.\u{1F130}.com"].join("@"),
  ["probe", "1.2.3.%F0%9F%84%B0.com"].join("@"),
  ["probe", "1.2.3.&#x1F130;.com"].join("@"),
  ["probe", "1.2.3.\u0F0B\u0F40.com"].join("@"),
  ["probe", "1.2.3.%E0%BC%8B%E0%BD%80.com"].join("@"),
  ["probe", "1.2.3.&#xF0B;&#xF40;.com"].join("@"),
  ["someone", "b.io"].join("@"),
  ...["com", "target", "укр", "xn--j1amh"].map((tld) => ["a", `1.2.3.${tld}`].join("@")),
  ...["1.2.3example", "1.2.3.example", "1.2.3.example.com", "1.2.3.target", "1.2.3.com", "1.2.3.укр", "1.2.3.xn--j1amh", "1.2.3.\u{1F130}.com"]
    .map((domain) => ["probe", domain].join("@") + String.raw`\n`),
  ["a", "1.2.3-beta.укр"].join("@"),
  [JSON.stringify(["someone", "b.io"].join("@")), "1.2.3"].join("@"),
  ...["\u200B", "\u0375α", "・カ", "१२३"].map((label) => ["a", `1.2.3.${label}.com`].join("@")),
];
const uppercaseControlEscapes = [
  String.raw`\N`,
  String.raw`\T`,
  String.raw`\B`,
  String.raw`\R`,
  String.raw`\F`,
  String.raw`\V`,
  String.raw`\X0a`,
  String.raw`\U000a`,
];
const systemdUnitSamples = [
  ["user", "1000.service"].join("@"),
  ["delegatus", "review.service"].join("@"),
  `0::/user.slice/user-1000.slice/${["user", "1000.service"].join("@")}/app.slice/delegatus.service`,
  ["delegatus", String.raw`review\x2dworker.service`].join("@"),
  [String.raw`delegatus\x2dworker`, "review.service"].join("@"),
  ...["service", "socket", "scope", "slice", "timer", "mount", "automount", "path", "device", "swap"]
    .map((type) => ["delegatus", `review.${type}`].join("@")),
  ["delegatus", "review.SERVICE"].join("@"),
  `Inspect \`${["delegatus", "review.service"].join("@")}\`.`,
  `Inspect [${["delegatus", "review.service"].join("@")}](https://fixture.invalid).`,
  ...[" ", "\t", "\r", "\n", "\v", "\f", "/", '"', "'", "`", ")", "]", ",", ";", ":"]
    .map((boundary) => ["delegatus", "review.service"].join("@") + boundary),
];
const unitLookingRealAddresses = [
  ["probe", "b.service", "1.2.3"].join("@"),
  ["probe", "b.service", "1.2.3+sha.abc"].join("@"),
  [JSON.stringify(["probe", "personal.dev"].join("@")), "review.service"].join("@"),
  [JSON.stringify(["probe", "personal.dev"].join("@")), "review.service/"].join("@"),
  ["probe", "b**.service**%E2%80%8B"].join("%40"),
  ["probe", "b**.service**\u200B"].join("@"),
  ["probe", "b**.service**%00"].join("%40"),
  ["probe", "b.service&#x200B;"].join("&#64;"),
  ["probe", "b.service%E2%80%8B"].join("%40"),
  ["probe", "b&#46;service\u200B"].join("@"),
  ["probe", "b.service%25E2%2580%258B"].join("%2540"),
  ["probe", "b.service%00"].join("%40"),
  ["probe", "b\u200B.service"].join("@"),
  ["probe", "b.service\u200C"].join("@"),
  ["probe", "b.service\u04C0"].join("@"),
  `\`${["probe", "b.service"].join("@")}\`.com`,
  `\`${["probe", "b.service"].join("@")}\`.\u0375α.com`,
  `\`${["probe", "b.service"].join("@")}\`.💡.com`,
  "`" + ["probe", "b.service"].join("@") + "` and " + ["probe", "b.service"].join("@") + ".",
  ...["FEFF", "AD", "2060"].map((code) => ["probe", `b.service&#x${code};`].join("&#64;")),
  ["probe", "͵α.com"].join("@"),
  ["probe", "・カ.com"].join("@"),
  ...[".", "-", "+", "!", "?", ">tail", "}", "=", "\\tail", "α", "\u0301", "\u0375", "\u30FB", "\u200B", "\u00A0", "）", "／", "💡"]
    .map((suffix) => ["probe", `b.service${suffix}`].join("@")),
  ["probe", "a.b.service"].join("@"),
  ["probe", "b。service"].join("@"),
  ["probe", "b.ｓｅｒｖｉｃｅ"].join("@"),
  ["probe", String.raw`b\x2dworker.service+`].join("@"),
  ["someone", "company.services"].join("@"),
  ["probe", "b.target"].join("@"),
  ["a", "b.com"].join("@"),
  ["delegatus", "review.service.com"].join("@"),
  ["delegatus", "review.service.dev"].join("@"),
  ["delegatus", "review.services"].join("@"),
  ["delegatus", "review.serviceevil"].join("@"),
  ["someone", "b.service.TaRgEt"].join("@"),
  ["probe", "b.service.१२३.com"].join("@"),
  ["probe", "b.service.๐๑๒.com"].join("@"),
  ["probe", "b.service.１２３.com"].join("@"),
  ["probe", "b.service.xn--e4bcd.com"].join("@"),
  ["probe", "b.service.xn--b5ccd.com"].join("@"),
  ["probe", "b.service。com"].join("@"),
  ["probe", "b.service．com"].join("@"),
  ["probe", "b.service｡com"].join("@"),
  ["probe", "b.service.͵α.com"].join("@"),
  ["probe", "b.service.・カ.com"].join("@"),
  ["probe", "b.service.xn--wva4j.com"].join("@"),
  ["probe", "b.service.xn--lckxi.com"].join("@"),
  ["someone", "b.SeRvIcE.укр"].join("@"),
  ["probe", "b.service.xn--j1amh"].join("@"),
  ["probe", "b.SeRvIcE.XN--J1aMh"].join("@"),
  ["probe", "b.service.xn--p1ai"].join("@"),
  ["probe", "b.service.xn--j1amh.com"].join("@"),
];

function crc32(input: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of input) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])));
  return Buffer.concat([length, typeBytes, data, checksum]);
}

function syntheticFineGrainedPat(): string {
  return [["git", "hub"].join(""), "pat", "A".repeat(22), "B".repeat(59)].join("_");
}

function syntheticShortGithubToken(kind: string, body = "aZ9".repeat(12)): string {
  return [String.fromCharCode(103, 104) + kind, body].join("_");
}

function liveCapturePng(): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("tEXt", Buffer.from("capture-source\0live-runtime", "latin1")),
    pngChunk("IDAT", deflateSync(Buffer.from([0, 255, 255, 255]))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function compressedLiveCapturePng(type: "iTXt" | "zTXt"): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk(type, Buffer.concat([
      Buffer.from(type === "zTXt" ? "capture-source\0\0" : "capture-source\0\x01\x00\0\0", "latin1"),
      deflateSync(Buffer.from("live-runtime", "latin1")),
    ])),
    pngChunk("IDAT", deflateSync(Buffer.from([0, 255, 255, 255]))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function animatedPng(): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 2;
  const animation = Buffer.alloc(8);
  animation.writeUInt32BE(2, 0);
  const frameControl = (sequence: number) => {
    const control = Buffer.alloc(26);
    control.writeUInt32BE(sequence, 0);
    control.writeUInt32BE(1, 4);
    control.writeUInt32BE(1, 8);
    control.writeUInt16BE(1, 20);
    control.writeUInt16BE(10, 22);
    return control;
  };
  const secondFrame = Buffer.alloc(4);
  secondFrame.writeUInt32BE(2);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("acTL", animation),
    pngChunk("fcTL", frameControl(0)),
    pngChunk("IDAT", deflateSync(Buffer.from([0, 245, 247, 250]))),
    pngChunk("fcTL", frameControl(1)),
    pngChunk("fdAT", Buffer.concat([secondFrame, deflateSync(Buffer.from([0, 255, 255, 255]))])),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function redactedPlaceholderPng(): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("tEXt", Buffer.from("capture-source\0redacted-placeholder", "latin1")),
    pngChunk("IDAT", deflateSync(Buffer.from([0, 245, 247, 250]))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function pngWithMetadata(value: string): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("tEXt", Buffer.from(`comment\0${value}`, "latin1")),
    pngChunk("IDAT", deflateSync(Buffer.from([0, 245, 247, 250]))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function pngWithCustomMetadata(type: "eXIf" | "iCCP" | "iTXt" | "zTXt", value: string): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 2;
  let metadata: Buffer;
  if (type === "zTXt") {
    metadata = Buffer.concat([Buffer.from("comment\0\0", "latin1"), deflateSync(Buffer.from(value, "utf8"))]);
  } else if (type === "iCCP") {
    metadata = Buffer.concat([Buffer.from("synthetic-profile\0\0", "latin1"), deflateSync(Buffer.from(value, "utf8"))]);
  } else if (type === "iTXt") {
    metadata = Buffer.concat([
      Buffer.from("comment\0\x01\x00\0\0", "latin1"),
      deflateSync(Buffer.from(value, "utf8")),
    ]);
  } else {
    metadata = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), Buffer.from(value, "utf8")]);
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk(type, metadata),
    pngChunk("IDAT", deflateSync(Buffer.from([0, 245, 247, 250]))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function pngWithTrailingPayload(value: string): Buffer {
  return Buffer.concat([redactedPlaceholderPng(), Buffer.from(value, "utf8")]);
}

function oddAlignedUtf16(value: string, byteOrder: "be" | "le"): Buffer {
  const encoded = Buffer.from(value, "utf16le");
  if (byteOrder === "be") encoded.swap16();
  return Buffer.concat([Buffer.from([0x7f]), encoded]);
}

function pngWithExifBytes(data: Buffer): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("eXIf", data),
    pngChunk("IDAT", deflateSync(Buffer.from([0, 245, 247, 250]))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function writeValidProvenance(directory: string, name: string, contents: Buffer): void {
  const generator = Buffer.from([
    'export const PRIVACY_GENERATOR_RUNTIME = "1.3.3";',
    'export const PRIVACY_GENERATOR_VERSION = "fixture-generator-v2";',
    "",
  ].join("\n"));
  writeFileSync(join(directory, "generate-placeholder.mjs"), generator);
  writeFileSync(join(directory, "privacy-manifest.json"), JSON.stringify({
    schemaVersion: 2,
    assets: [{
      path: name,
      classification: "redacted-placeholder",
      source: "redacted-live-capture",
      generator: "generate-placeholder.mjs",
      generatorRuntime: "bun-1.3.3",
      generatorVersion: "fixture-generator-v2",
      generatorSha256: createHash("sha256").update(generator).digest("hex"),
      sourceDigests: [createHash("sha256").update(`fixture-source:${name}`).digest("hex")],
      description: "Synthetic redacted placeholder used by the privacy gate test.",
      sha256: createHash("sha256").update(contents).digest("hex"),
    }],
  }));
}

function installTool(directory: string, name: string, body = "exit 0"): Record<string, string> {
  const executable = join(directory, name);
  writeFileSync(executable, `#!/bin/sh\n${body}\n`);
  chmodSync(executable, 0o755);
  return { PATH: `${directory}:${process.env.PATH ?? ""}` };
}

// Concurrent commit scans should exercise the local lock without competing
// with other fixtures or a real publication. Keep stderr assertions strict.
function fixtureSlot(): string {
  const directory = mkdtempSync(join(tmpdir(), "llv-privacy-slot-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function runGateArguments(arguments_: string[], environment: Record<string, string> = {}, cwd = join(import.meta.dir, "..")) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...environment, NO_COLOR: "1" };
  if (arguments_.includes("--check-commits")) env.LLV_GATE_LOCK_DIR = fixtureSlot();
  return runPrivacyTestProcess({
    cmd: [process.execPath, gate, ...arguments_],
    cwd,
    env,
    stderr: "pipe",
    stdout: "pipe",
  });
}


async function runGate(paths: string[], environment: Record<string, string> = {}) {
  return runGateArguments(["--paths", ...paths], environment);
}

test.serial("the configured generator runtime must match the provenance pin", () => {
  const saved = process.env.LLV_PRIVACY_GENERATOR_BUN;
  const directory = mkdtempSync(join(tmpdir(), "privacy-generator-runtime-"));
  temporaryDirectories.push(directory);
  const selected = join(directory, "pinned-bun");
  installTool(directory, "pinned-bun", `printf '%s\\n' '${PRIVACY_GENERATOR_BUN_VERSION}'`);
  installTool(directory, "wrong-bun", "printf '%s\\n' '0.0.0'");
  try {
    process.env.LLV_PRIVACY_GENERATOR_BUN = process.execPath;
    if (Bun.version === PRIVACY_GENERATOR_BUN_VERSION) {
      expect(privacyGeneratorRuntime()).toBe(process.execPath);
    } else {
      expect(() => privacyGeneratorRuntime()).toThrow(`requires Bun ${PRIVACY_GENERATOR_BUN_VERSION}`);
    }
    process.env.LLV_PRIVACY_GENERATOR_BUN = join(directory, "wrong-bun");
    expect(() => privacyGeneratorRuntime()).toThrow(`requires Bun ${PRIVACY_GENERATOR_BUN_VERSION}`);
    process.env.LLV_PRIVACY_GENERATOR_BUN = join(directory, "missing-bun");
    expect(() => privacyGeneratorRuntime()).toThrow(`requires Bun ${PRIVACY_GENERATOR_BUN_VERSION}`);
    process.env.LLV_PRIVACY_GENERATOR_BUN = selected;
    expect(privacyGeneratorRuntime()).toBe(selected);
    process.env.LLV_PRIVACY_GENERATOR_BUN = relative(process.cwd(), selected);
    expect(privacyGeneratorRuntime()).toBe(selected);
  } finally {
    if (saved === undefined) delete process.env.LLV_PRIVACY_GENERATOR_BUN;
    else process.env.LLV_PRIVACY_GENERATOR_BUN = saved;
  }
});

test("prepared text keeps known-value configurations independent", async () => {
  const environment = {
    LLV_PRIVACY_KNOWN_VALUES: "", LLV_PRIVACY_KNOWN_VALUES_FILE: "",
    LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: "", LLV_PRIVACY_KNOWN_VALUES_FORMAT: "plain",
  };
  const saved = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  const texts = ["freshwater", "x".repeat(100_000) + " freshwater"];
  const staticFindingText = ["pass", "word"].join("") + '="shared classifier cache credential"';
  try {
    for (const [index, value] of ["freshwater", "saltwater", "freshwater"].entries()) {
      Object.assign(process.env, environment, { LLV_PRIVACY_KNOWN_VALUES: value });
      const modulePath = `${gate}?independent-preparation=${index}`;
      const scanner: typeof import("./privacy-publication-gate") = await import(modulePath);
      for (const text of texts) expect(scanner.sensitiveClasses(text).has("known_value")).toBe(value === "freshwater");
      expect(scanner.sensitiveClasses(staticFindingText).has("credential")).toBe(true);
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

async function runGit(directory: string, arguments_: string[]): Promise<void> {
  const result = await runPrivacyTestProcess({ cmd: ["git", ...arguments_], cwd: directory,
    env: { ...process.env }, stderr: "pipe", stdout: "pipe" });
  expect(result.exitCode).toBe(0);
}


function generatePrivacyPlaceholders(repositoryRoot: string) {
  const scriptsDirectory = join(repositoryRoot, "scripts");
  mkdirSync(scriptsDirectory, { recursive: true });
  writeFileSync(
    join(scriptsDirectory, "generate-privacy-placeholders.ts"),
    readFileSync(join(import.meta.dir, "generate-privacy-placeholders.ts")),
  );
  return Bun.spawnSync({
    cmd: [privacyGeneratorRuntime(), join(scriptsDirectory, "generate-privacy-placeholders.ts")],
    cwd: repositoryRoot,
    stderr: "pipe",
    stdout: "pipe",
  });
}

function writeFingerprintCatalog(path: string, value: string): void {
  const compact = value.normalize("NFKC").toLocaleLowerCase("en-US").replaceAll(/[^\p{L}\p{N}]/gu, "");
  writeFileSync(path, JSON.stringify({
    schemaVersion: 1,
    normalization: "nfkc-lower-alnum-v1",
    fingerprints: [{
      length: compact.length,
      sha256: createHash("sha256").update(compact).digest("hex"),
    }],
  }));
}

const FIXED_VENDOR_FIXTURE_DIGEST = "6f86679e7321bb68b4a370cc5c419e0a593568c45982e63887ef82232cc70342";
const FIXED_EXECUTABLE_VENDOR_FIXTURE_DIGEST = "e4a542b697441803c4bc2f48f02158758fd7d853345474e6d7d2babd561fc051";

function fileNotice(path: string, finding: string, line?: number): string {
  const digest = createHash("sha256").update(path).digest("hex");
  return `file-sha256:${digest}${line === undefined ? "" : `:${line}`} ${finding}`;
}

function createVendorDigestFixture(): { manifest: string; readme: string; root: string; runtime: string } {
  const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-vendor-root-"));
  temporaryDirectories.push(directory);
  const root = join(directory, "vendor", "fixture-connector");
  const runtime = join(root, "nested", "runtime.py");
  const readme = join(root, "README.md");
  const manifest = join(root, "SHA256SUMS");
  mkdirSync(join(root, "nested"), { recursive: true });
  writeFileSync(readme, "alpha\n");
  writeFileSync(manifest, "fixture manifest\n");
  writeFileSync(runtime, "bravo\n");
  return { manifest, readme, root, runtime };
}

describe("privacy publication gate", () => {
  test.concurrent("the real gate reports fingerprint-only file findings with safe file and line attribution", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-attribution-"));
    temporaryDirectories.push(directory);
    const findingValue = "known-test-fingerprint-private-value";
    const file = "src/shared-fixture.ts";
    mkdirSync(join(directory, "src"), { recursive: true });
    writeFileSync(join(directory, file), `export const sample = "${findingValue}";\n`);
    const catalog = join(directory, "fingerprints.json");
    writeFingerprintCatalog(catalog, findingValue);
    const result = await runGateArguments(["--repository", directory, "--paths", file], {
      LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: catalog,
      LLV_PRIVACY_KNOWN_VALUES: "",
    }, directory);
    const output = result.stdout.toString();
    expect(result.exitCode).toBe(1);
    expect(output).toContain("PRIVACY GATE: FAIL\nknown_value: 1\n");
    expect(output).toContain(fileNotice(file, "known_value", 1));
    expect(output).not.toContain(findingValue);
  }, 15000);

  test.concurrent("file attribution withholds fingerprint, email, and credential values embedded in filenames", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-filename-"));
    temporaryDirectories.push(directory);
    const email = [["fixture", "person"].join("-"), ["internal", "local"].join(".")].join("@");
    const credential = `${String.fromCharCode(33, 35, 36, 64)}syntheticfixture123456`;
    const credentialKey = ["pass", "word"].join("");
    const cases = [
      { finding: "known_value", value: "filename-fingerprint-private-value", path: "known-filename-fingerprint-private-value.ts" },
      { finding: "email_address", value: email, path: `email-${email}.txt` },
      { finding: "credential", value: credential, path: `password-${credential}.md` },
    ];
    const catalog = join(directory, "fingerprints.json");
    writeFingerprintCatalog(catalog, cases[0]!.value);

    for (const item of cases) {
      const body = item.finding === "credential" ? `${credentialKey}=${JSON.stringify(item.value)}\n` : `${item.value}\n`;
      writeFileSync(join(directory, item.path), body);
      const result = await runGateArguments(["--repository", directory, "--paths", item.path], {
        LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: catalog,
        LLV_PRIVACY_KNOWN_VALUES: "",
      }, directory);
      const output = result.stdout.toString();

      expect(result.exitCode).toBe(1);
      expect(output).toContain(`${item.finding}: 1\n`);
      expect(output).toContain(fileNotice(item.path, item.finding, 1));
      expect(output).not.toContain(item.value);
      expect(result.stderr.toString()).not.toContain(item.value);
    }
  }, 15000);

  test.concurrent("publication children exclude unapproved ambient API keys", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-ambient-"));
    temporaryDirectories.push(directory);
    await runGit(directory, ["init", "--quiet"]);
    await runGit(directory, ["config", "user.email", "fixture.invalid"]);
    await runGit(directory, ["config", "user.name", "Fixture"]);
    writeFileSync(join(directory, "README.md"), "synthetic public fixture\n");
    await runGit(directory, ["add", "README.md"]);
    await runGit(directory, ["commit", "--quiet", "-m", "fixture"]);

    const credentialName = "EXAMPLE_PLUGIN_API_KEY";
    const credentialPlaceholder = ["ambient", "public", "fixture"].join("-");
    const bin = join(directory, "bin");
    mkdirSync(bin);
    const realGit = Bun.which("git");
    if (!realGit) throw new Error("Git fixture executable is unavailable");
    const git = join(bin, "git");
    writeFileSync(git, `#!/bin/sh
credential_name=EXAMPLE_PLUGIN_API_KEY
if env | grep -q "^\${credential_name}="; then exit 97; fi
exec "$LLV_TEST_REAL_GIT" "$@"
`);
    chmodSync(git, 0o755);

    const result = await runGateArguments(["--base", "HEAD"], {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      LLV_TEST_REAL_GIT: realGit,
      [credentialName]: credentialPlaceholder,
    }, directory);
    const publicEvidence = `${result.stdout.toString()}${result.stderr.toString()}`;

    expect(publicEvidence).not.toContain(credentialName);
    expect(publicEvidence).not.toContain(credentialPlaceholder);
    expect(result.exitCode).toBe(0);
  }, 15000);

  // Plain verdict cases retain the four-child pool and a 15 s case deadline
  // (including queue wait); CPU-heavy cases run serially with an 18 s deadline.
  test.serial("blocks an unsafe live raster without provenance using redacted diagnostics", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const image = join(directory, "capture.png");
    writeFileSync(image, liveCapturePng());

    const result = await runGate([image]);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe([
      "PRIVACY GATE: FAIL",
      "media_live_source: 1",
      "provenance_missing: 1",
      "",
    ].join("\n"));
    expect(output).not.toContain("live-runtime");
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 18000);

  for (const metadataType of ["zTXt", "iTXt"] as const) {
    test.serial(`detects live-source metadata inside compressed PNG ${metadataType}`, async () => {
      const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
      temporaryDirectories.push(directory);
      const image = join(directory, "capture.png");
      writeFileSync(image, compressedLiveCapturePng(metadataType));

      const result = await runGate([image]);
      const output = result.stdout.toString();

      expect(result.exitCode).toBe(1);
      expect(output).toBe([
        "PRIVACY GATE: FAIL",
        "media_live_source: 1",
        "provenance_missing: 1",
        "",
      ].join("\n"));
      expect(output).not.toContain("live-runtime");
      expect(output).not.toContain(directory);
      expect(result.stderr.toString()).toBe("");
    }, 18000);
  }

  test.serial("fails closed for animated PNG publication input", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const image = join(directory, "capture.png");
    const contents = animatedPng();
    writeFileSync(image, contents);
    writeValidProvenance(directory, "capture.png", contents);

    const result = await runGate([image]);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe("PRIVACY GATE: FAIL\ninspection_error: 1\nprovenance_invalid: 1\n");
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 18000);

  test.serial("rejects provenance that does not declare the published raster", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const image = join(directory, "capture.png");
    writeFileSync(image, redactedPlaceholderPng());
    writeFileSync(join(directory, "privacy-manifest.json"), JSON.stringify({ schemaVersion: 1, assets: [] }));

    const result = await runGate([image]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\nprovenance_invalid: 1\n");
    expect(result.stderr.toString()).toBe("");
  }, 18000);

  test.serial("rejects output-only provenance without source and generator bindings", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const image = join(directory, "capture.png");
    const contents = redactedPlaceholderPng();
    writeFileSync(image, contents);
    writeFileSync(join(directory, "generate-placeholder.mjs"), "// Legacy generator without a version binding.\n");
    writeFileSync(join(directory, "privacy-manifest.json"), JSON.stringify({
      schemaVersion: 1,
      assets: [{
        path: "capture.png",
        classification: "redacted-placeholder",
        source: "redacted-live-capture",
        generator: "generate-placeholder.mjs",
        description: "Legacy output-only provenance fixture for the privacy gate test.",
        sha256: createHash("sha256").update(contents).digest("hex"),
      }],
    }));

    const result = await runGate([image]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\nprovenance_invalid: 1\n");
    expect(result.stderr.toString()).toBe("");
  }, 18000);

  test.serial("regenerates source-bound placeholders deterministically", () => {
    const repositoryRoot = mkdtempSync(join(tmpdir(), "llv-privacy-generator-"));
    temporaryDirectories.push(repositoryRoot);
    const image = join(repositoryRoot, "docs", "acceptance", "issue-290", "readiness-kanban.png");
    const manifestPath = join(repositoryRoot, "docs", "acceptance", "issue-290", "privacy-manifest.json");

    const first = generatePrivacyPlaceholders(repositoryRoot);
    const firstImageDigest = createHash("sha256").update(readFileSync(image)).digest("hex");
    const firstManifestDigest = createHash("sha256").update(readFileSync(manifestPath)).digest("hex");
    const second = generatePrivacyPlaceholders(repositoryRoot);
    const secondImageDigest = createHash("sha256").update(readFileSync(image)).digest("hex");
    const secondManifestDigest = createHash("sha256").update(readFileSync(manifestPath)).digest("hex");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      assets?: Array<Record<string, unknown>>;
      schemaVersion?: unknown;
    };

    expect(first.exitCode).toBe(0);
    expect(second.exitCode).toBe(0);
    expect(first.stderr.toString()).toBe("");
    expect(second.stderr.toString()).toBe("");
    expect(firstImageDigest).toBe(secondImageDigest);
    expect(firstManifestDigest).toBe(secondManifestDigest);
    expect(manifest.schemaVersion).toBe(2);
    expect(manifest.assets?.[0]?.generatorRuntime).toBe("bun-1.3.3");
    expect(manifest.assets?.[0]?.generatorVersion).toBe("privacy-placeholders-v2");
    expect(manifest.assets?.[0]?.generatorSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.assets?.[0]?.sourceDigests).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/)]);
  }, 18000);

  test.serial("accepts media reproduced by the trusted source-bound generator", async () => {
    const repositoryRoot = mkdtempSync(join(tmpdir(), "llv-privacy-candidate-"));
    temporaryDirectories.push(repositoryRoot);
    const image = join(repositoryRoot, "docs", "acceptance", "issue-290", "readiness-kanban.png");
    const generation = generatePrivacyPlaceholders(repositoryRoot);

    const result = await runGateArguments(
      ["--repository", repositoryRoot, "--paths", image],
    );

    expect(generation.exitCode).toBe(0);
    expect(generation.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: PASS\n");
    expect(result.stderr.toString()).toBe("");
  }, 18000);

  test.concurrent("scans changed text for private paths, addresses, and credential shapes", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const text = join(directory, "release-notes.md");
    const syntheticHome = ["", "home", "fixture-person", "records"].join("/");
    const syntheticAddress = ["fixture-person", "internal.local"].join("@");
    const syntheticCredential = ["api", "token"].join("_") + "=synthetic-test-value-1234567890";
    writeFileSync(text, [syntheticHome, syntheticAddress, syntheticCredential].join("\n"));

    const result = await runGate([text]);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe([
      "PRIVACY GATE: FAIL",
      "credential: 1",
      "email_address: 1",
      "home_path: 1",
      "",
    ].join("\n"));
    expect(output).not.toContain(syntheticHome);
    expect(output).not.toContain(syntheticAddress);
    expect(output).not.toContain(syntheticCredential);
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent("scans changed text for a quoted mailbox", async () => {
    /* `"fixture person"@host` is a mailbox RFC 5322 spells with quotes around
       the local part, and it reaches whoever the plain form would. */
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-quoted-"));
    temporaryDirectories.push(directory);
    const text = join(directory, "release-notes.md");
    const quotedAddress = ['"fixture person"', "internal.local"].join("@");
    writeFileSync(text, `Reported by ${quotedAddress}.\n`);

    const result = await runGate([text]);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe("PRIVACY GATE: FAIL\nemail_address: 1\n");
    expect(output).not.toContain(quotedAddress);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent("systemd unit names pass text publication inspection", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-systemd-"));
    temporaryDirectories.push(directory);
    const text = join(directory, "units.md");
    writeFileSync(text, systemdUnitSamples.join("\n"));

    const result = await runGate([text]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: PASS\n");
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test("systemd boundaries reject every unlisted ASCII character and representative Unicode characters", () => {
    const permitted = new Set([" ", "\t", "\r", "\n", "\v", "\f", "/", '"', "'", "`", ")", "]", ",", ";", ":"]);
    const boundaries = Array.from({ length: 128 }, (_, code) => String.fromCharCode(code));
    boundaries.push("α", "\u0301", "\u0375", "\u30FB", "\u200B", "\u00A0", "）", "／", "💡");
    for (const boundary of boundaries) {
      const unit = ["probe", "b.service"].join("@") + boundary;
      expect(sensitiveClasses(unit).has("email_address"), `boundary ${boundary.codePointAt(0)}`).toBe(!permitted.has(boundary));
      expect(commitMessageAddressReview(unit).attributable.length, `boundary ${boundary.codePointAt(0)}`).toBe(permitted.has(boundary) ? 0 : 1);
    }
  });

  test("RAW version tokens follow the positive grammar across ASCII and Unicode", () => {
    const permitted = new Set([" ", "\t", "\r", "\n", "\v", "\f", '"', "'", "`", ")", "]", ",", ";", ":", "\\"]);
    const boundaries = Array.from({ length: 128 }, (_, code) => String.fromCharCode(code));
    boundaries.push("α", "\u0301", "\u0375", "\u30FB", "\u200B", "\u00A0", "）", "／", "💡");
    for (const boundary of boundaries) {
      const token = ["pkg", "1.2.3"].join("@") + boundary;
      // Another digit extends the numeric version before its end-of-text boundary.
      const accepted = permitted.has(boundary) || /^[0-9]$/.test(boundary);
      expect(sensitiveClasses(token).has("email_address"), `boundary ${boundary.codePointAt(0)}`).toBe(!accepted);
      expect(commitMessageAddressReview(token).attributable.length > 0, `boundary ${boundary.codePointAt(0)}`).toBe(!accepted);
    }
  });

  test.concurrent.each(unitLookingRealAddresses)("systemd suffix rule keeps real-TLD text blocked (%#)", async (address) => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-systemd-address-"));
    temporaryDirectories.push(directory);
    const text = join(directory, "units.md");
    writeFileSync(text, address);

    const result = await runGate([text]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\nemail_address: 1\n");
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.serial("scans several text files after one large source file", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-multi-text-"));
    temporaryDirectories.push(directory);
    const paths = ["large.ts", "second.ts", "third.ts", "fourth.ts"].map((name) => join(directory, name));
    writeFileSync(paths[0]!, "export const fixture = true;\n".repeat(12_000));
    for (const path of paths.slice(1)) writeFileSync(path, "export const fixture = true;\n");

    const result = await runGate(paths);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: PASS\n");
    expect(result.stderr.toString()).toBe("");
  }, 18000);

  test.concurrent("detects quoted credential assignments containing punctuation", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const text = join(directory, "publication.md");
    const punctuation = String.fromCharCode(33, 35, 36, 64);
    const credentialKey = ["pass", "word"].join("");
    const credential = `${credentialKey}="${punctuation}syntheticfixture123456"`;
    writeFileSync(text, credential);

    const result = await runGate([text]);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe("PRIVACY GATE: FAIL\ncredential: 1\n");
    expect(output).not.toContain(credential);
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test("matches a fixed independently derived vendor digest vector", () => {
    const fixture = createVendorDigestFixture();
    expect(trustedVendorRootDigest(fixture.root)).toBe(FIXED_VENDOR_FIXTURE_DIGEST);
    expect(trustedVendorRootMatches(fixture.root, FIXED_VENDOR_FIXTURE_DIGEST)).toBe(true);
    expect(TRUSTED_TELEGRAM_VENDOR_ROOT_DIGEST).toBe("8f3238a84139bff7ef88f522c60affc5880183f9f23048a39e124191c5e6619d");
    expect([...TRUSTED_TELEGRAM_VENDOR_EXEMPT_FINDING_CLASSES]).toEqual(["credential", "home_path"]);
    expect(TRUSTED_TELEGRAM_VENDOR_EXEMPT_FINDING_CLASSES.has("known_value")).toBe(false);
  });

  test("rejects vendor content and length changes", () => {
    const sameLength = createVendorDigestFixture();
    writeFileSync(sameLength.runtime, "bravx\n");
    expect(trustedVendorRootMatches(sameLength.root, FIXED_VENDOR_FIXTURE_DIGEST)).toBe(false);

    const changedLength = createVendorDigestFixture();
    writeFileSync(changedLength.runtime, "bravo extended\n");
    expect(trustedVendorRootMatches(changedLength.root, FIXED_VENDOR_FIXTURE_DIGEST)).toBe(false);
  });

  test("authenticates both executable-bit transitions", () => {
    const fixture = createVendorDigestFixture();
    expect(trustedVendorRootDigest(fixture.root)).toBe(FIXED_VENDOR_FIXTURE_DIGEST);

    chmodSync(fixture.runtime, 0o755);
    expect(trustedVendorRootDigest(fixture.root)).toBe(FIXED_EXECUTABLE_VENDOR_FIXTURE_DIGEST);
    expect(trustedVendorRootMatches(fixture.root, FIXED_VENDOR_FIXTURE_DIGEST)).toBe(false);

    chmodSync(fixture.runtime, 0o644);
    expect(trustedVendorRootDigest(fixture.root)).toBe(FIXED_VENDOR_FIXTURE_DIGEST);
    expect(trustedVendorRootMatches(fixture.root, FIXED_EXECUTABLE_VENDOR_FIXTURE_DIGEST)).toBe(false);
  });

  test("rejects vendor root path, addition, deletion, and rename changes", () => {
    const changedPath = createVendorDigestFixture();
    expect(trustedVendorRootMatches(join(changedPath.root, "nested"), FIXED_VENDOR_FIXTURE_DIGEST)).toBe(false);

    const addition = createVendorDigestFixture();
    writeFileSync(join(addition.root, "added.py"), "added\n");
    expect(trustedVendorRootMatches(addition.root, FIXED_VENDOR_FIXTURE_DIGEST)).toBe(false);

    const deletion = createVendorDigestFixture();
    unlinkSync(deletion.runtime);
    expect(trustedVendorRootMatches(deletion.root, FIXED_VENDOR_FIXTURE_DIGEST)).toBe(false);

    const rename = createVendorDigestFixture();
    renameSync(rename.runtime, join(rename.root, "nested", "renamed.py"));
    expect(trustedVendorRootMatches(rename.root, FIXED_VENDOR_FIXTURE_DIGEST)).toBe(false);
  });

  test("rejects simultaneous vendor file and manifest updates", () => {
    const fixture = createVendorDigestFixture();
    writeFileSync(fixture.runtime, "changed runtime\n");
    writeFileSync(fixture.manifest, "candidate-updated manifest\n");
    expect(trustedVendorRootMatches(fixture.root, FIXED_VENDOR_FIXTURE_DIGEST)).toBe(false);
  });

  test("rejects symlink, special-node, and unreadable vendor trees", () => {
    const symlink = createVendorDigestFixture();
    symlinkSync(symlink.readme, join(symlink.root, "linked-readme"));
    expect(trustedVendorRootDigest(symlink.root)).toBeNull();

    const special = createVendorDigestFixture();
    const fifo = join(special.root, "special-node");
    const mkfifo = Bun.spawnSync({ cmd: ["mkfifo", fifo], stderr: "pipe", stdout: "pipe" });
    expect(mkfifo.exitCode).toBe(0);
    expect(trustedVendorRootDigest(special.root)).toBeNull();

    const unreadable = createVendorDigestFixture();
    chmodSync(unreadable.runtime, 0o000);
    try {
      expect(trustedVendorRootDigest(unreadable.root)).toBeNull();
    } finally {
      chmodSync(unreadable.runtime, 0o600);
    }
  });

  test.concurrent("detects UUIDv7 session identifiers with class-only diagnostics", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const text = join(directory, "publication.md");
    const sessionIdentifier = ["0190f47d", "1a2b", "7c3d", "8def", "123456789abc"].join("-");
    writeFileSync(text, `Synthetic session: ${sessionIdentifier}\n`);

    const result = await runGate([text]);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe("PRIVACY GATE: FAIL\nresource_identifier: 1\n");
    expect(output).not.toContain(sessionIdentifier);
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent("detects resource identifiers split across visible Markdown link text", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const text = join(directory, "publication.md");
    const identifier = ["12345678", "1234", "4abc", "8def", "123456789abc"].join("-");
    const publication = `${identifier.slice(0, 4)}[${identifier.slice(4, 8)}](https://example.invalid)${identifier.slice(8)}`;
    writeFileSync(text, `${publication}\n`);

    const result = await runGate([text]);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe("PRIVACY GATE: FAIL\nresource_identifier: 1\n");
    expect(output).not.toContain(publication);
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent("keeps the all-zero UUID placeholder exempt", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const text = join(directory, "publication.md");
    const placeholder = ["00000000", "0000", "0000", "0000", "000000000000"].join("-");
    writeFileSync(text, `Synthetic placeholder: ${placeholder}\n`);

    const result = await runGate([text]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: PASS\n");
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent("detects a plain fine-grained GitHub PAT without exposing it", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const text = join(directory, "publication.md");
    const token = syntheticFineGrainedPat();
    writeFileSync(text, token);

    const result = await runGate([text]);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe("PRIVACY GATE: FAIL\ncredential: 1\n");
    expect(output).not.toContain(token);
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent("detects a percent-encoded fine-grained GitHub PAT without exposing it", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const text = join(directory, "publication.md");
    const token = syntheticFineGrainedPat();
    const encodedToken = [...token]
      .map((character) => `%${character.charCodeAt(0).toString(16).padStart(2, "0")}`)
      .join("");
    writeFileSync(text, encodedToken);

    const result = await runGate([text]);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe("PRIVACY GATE: FAIL\ncredential: 1\n");
    expect(output).not.toContain(token);
    expect(output).not.toContain(encodedToken);
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent("detects a separator-split fine-grained GitHub PAT without exposing it", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const text = join(directory, "publication.md");
    const token = syntheticFineGrainedPat();
    const splitToken = [...token].join(" ");
    writeFileSync(text, splitToken);

    const result = await runGate([text]);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe("PRIVACY GATE: FAIL\ncredential: 1\n");
    expect(output).not.toContain(token);
    expect(output).not.toContain(splitToken);
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test("template markup does not form a split GitHub token", () => {
    const markup = [
      '<span class="badge ${h.runtime === "live" ? "b-success" : "b-warning"}">',
      '${h.runtime}</span>',
    ].join("");
    expect(sensitiveClasses(markup)).toEqual(new Set());
    expect(sensitiveClasses(markup.repeat(2))).toEqual(new Set());
  });

  test("layout arithmetic does not form a split GitHub token", () => {
    const arithmetic = [
      'const width = Math.max(widest, owned.length ? Math.max(aspect * ring.h - ',
      'ring.w - 2 * YX, Math.sqrt(area)) : widest);',
    ].join("");
    expect(sensitiveClasses(arithmetic)).toEqual(new Set());
  });

  test("split GitHub prefixes require a boundary, a delimiter and a complete base62 body", () => {
    const token = syntheticShortGithubToken("p");
    const split = [...token].join(" ");
    const nonTokens = [
      ...["ring", "_", "$", "α"].map((prefix) => prefix + split),
      [...token.replace("_", " ")].join(" "),
      [...syntheticShortGithubToken("p", "A".repeat(35))].join(" "),
      [...syntheticShortGithubToken("r", "A".repeat(75))].join(" "),
      [...syntheticFineGrainedPat().slice(0, -1)].join(" "),
      [...syntheticShortGithubToken("p", "A".repeat(18) + "é" + "A".repeat(18))].join(" "),
    ];
    for (const text of nonTokens) expect(sensitiveClasses(text).has("credential")).toBe(false);
  });

  test.each(["p", "o", "u", "s", "r"])("detects synthetic GitHub %s tokens through splitting and obfuscation", (kind) => {
    const body = kind === "r" ? "aZ9".repeat(25) + "a" : "aZ9".repeat(12);
    const token = syntheticShortGithubToken(kind, body);
    const split = [...token].join(" ");
    const publications = [
      token,
      split,
      token.replace(String.fromCharCode(103, 104), String.fromCharCode(103) + " " + String.fromCharCode(104)),
      [...token].join("\u200B"),
      [...split].map((character) => `%${character.charCodeAt(0).toString(16).padStart(2, "0")}`).join(""),
      [...token].map((character) => JSON.stringify(character)).join(" + "),
      `_${split}_`,
      `__${split}__`,
      `___${split}___`,
      `___${split}__ tail_`,
      `___${split}_ tail__`,
      `____${split}____`,
      `${"_".repeat(32)}${split}${"_".repeat(32)}`,
      `_${split}\ncontinued_`,
      `_${token.replace(String.fromCharCode(103, 104), String.fromCharCode(103) + " " + String.fromCharCode(104))}_`,
      `${token[0]} <b>${token[1]}</b> ${kind} _ ${body}`,
    ];
    for (const text of publications) expect(sensitiveClasses(text).has("credential")).toBe(true);
  });

  test("detects synthetic split GitHub installation tokens with a longer structured body", () => {
    const body = ["0", ["A".repeat(24), "B".repeat(24), "C".repeat(24)].join(".")].join("_");
    const token = syntheticShortGithubToken("s", body);
    expect(sensitiveClasses([...token].join(" ")).has("credential")).toBe(true);
  });

  test("detects synthetic fine-grained tokens under multiline and nested emphasis", () => {
    const split = [...syntheticFineGrainedPat()].join(" ");
    for (const text of [`_${split}\ncontinued_`, `____${split}____`, `___${split}__ tail_`, `___${split}_ tail__`]) {
      expect(sensitiveClasses(text).has("credential")).toBe(true);
    }
  });

  test.each(["__ tail_", "_ tail__"])("the CLI blocks nested split closures %s", async (closing) => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const publication = join(directory, "publication.md");
    const split = [...syntheticShortGithubToken("p", "aZ9".repeat(12))].join(" ");
    writeFileSync(publication, "___" + split + closing);

    const result = await runGate([publication]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\ncredential: 1\n");
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test("nested emphasis cannot complete a short token with text outside its inner closure", () => {
    const split = [...syntheticShortGithubToken("p", "aZ9".repeat(11) + "aZ")].join(" ");
    for (const closing of ["__ a_", "_ a__"]) {
      expect(sensitiveClasses("___" + split + closing).has("credential")).toBe(false);
    }
  });

  test.each([1, 2, 3])("the CLI blocks split tokens with an escaped delimiter under emphasis width %s", async (width) => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const publication = join(directory, "publication.md");
    const marker = "_".repeat(width);
    const split = syntheticShortGithubToken("p", "aZ9".repeat(12))
      .replace(String.fromCharCode(103, 104, 112, 95), String.fromCharCode(103, 32, 104, 32, 112, 32, 92, 95));
    writeFileSync(publication, marker + split + marker);

    const result = await runGate([publication]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\ncredential: 1\n");
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.each([1, 2, 3])("the CLI blocks entity delimiters under emphasis width %d", async (width) => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const publication = join(directory, "publication.md");
    const marker = "_".repeat(width);
    const prefix = String.fromCharCode(103, 32, 104, 32, 112, 32);
    for (const delimiter of ["&#95;", "&#x5f;", "&lowbar;", "&UnderBar;"]) {
      writeFileSync(publication, marker + prefix + delimiter + "aZ9".repeat(12) + marker);
      const result = await runGate([publication]);
      expect(result.exitCode).toBe(1);
      expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\ncredential: 1\n");
      expect(result.stderr.toString()).toBe("");
    }
  }, 15000);

  test("escaped delimiters survive encoding without completing short bodies across emphasis", () => {
    const prefix = String.fromCharCode(103, 32, 104, 32, 112, 32);
    const literal = String.fromCharCode(92, 95);
    const encode = (text: string) => Array.from(new TextEncoder().encode(text), (byte) => `%${byte.toString(16).padStart(2, "0")}`).join("");
    const compatibilityUnderscores = [0xfe33, 0xfe34, 0xfe4d, 0xfe4e, 0xfe4f, 0xff3f];
    const literals = compatibilityUnderscores.flatMap((code) => [String.fromCharCode(code), `&#${code};`]);
    for (const delimiter of [literal, "&#95;", "&#x5f;", "&lowbar;", "&UnderBar;", "&#92;&#95;", "&#92;&#92;&#95;", ...literals]) {
      for (const width of [1, 2, 3]) {
        const marker = "_".repeat(width);
        const full = marker + prefix + delimiter + "aZ9".repeat(12) + marker;
        for (const text of [full, encode(full), JSON.stringify(full), [...full].join("\u200B")]) {
          expect(sensitiveClasses(text).has("credential")).toBe(true);
        }
        expect(sensitiveClasses(marker + prefix.trimEnd() + ":".repeat(8) + delimiter + "aZ9".repeat(12) + marker).has("credential")).toBe(true);
        const short = marker + prefix + delimiter + "a Z 9 ".repeat(11) + "a Z" + marker + " a";
        for (const text of [short, encode(short), JSON.stringify(short)]) {
          expect(sensitiveClasses(text).has("credential")).toBe(false);
        }
      }
    }
  });

  test("emphasis closing inside a split prefix keeps its complete token detectable", () => {
    const split = [...syntheticShortGithubToken("p")].join(" ");
    expect(sensitiveClasses("_" + split[0] + "_" + split.slice(1) + "_").has("credential")).toBe(true);
  });

  test("unclosed emphasis candidates stay bounded across many marker widths", () => {
    const split = [...syntheticShortGithubToken("p")].join(" ");
    const text = Array.from({ length: 512 }, (_, index) => "_".repeat(index + 1) + split).join("\n");
    expect(sensitiveClasses(text).has("credential")).toBe(false);
  });

  test("an incomplete refresh prefix leaves a following formatted token detectable", () => {
    const incomplete = [...syntheticShortGithubToken("r", "")].join(" ");
    const split = [...syntheticShortGithubToken("p")].join(" ");
    for (const prefix of [incomplete, incomplete.slice(0, -2)]) {
      expect(sensitiveClasses(`${prefix} _${split}_`).has("credential")).toBe(true);
    }
  });

  test.concurrent("the manual gate defaults to its committed catalog from another working directory", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-default-"));
    temporaryDirectories.push(directory);
    const text = join(directory, "release-notes.md");
    writeFileSync(text, "Synthetic release evidence.\n");
    const env = { ...process.env };
    delete env.LLV_PRIVACY_KNOWN_VALUES;
    delete env.LLV_PRIVACY_KNOWN_VALUES_FILE;
    delete env.LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE;
    const args = [process.execPath, gate, "--require-known-values", "--paths", text];
    const green = await runPrivacyTestProcess({ cmd: args, cwd: directory, env, stdout: "pipe", stderr: "pipe" });
    expect(green.exitCode, green.stdout.toString() + green.stderr.toString()).toBe(0);
    expect(green.stdout.toString()).toBe("PRIVACY GATE: PASS\n");
    // A configured catalog stays authoritative, including an unreadable one.
    const red = await runPrivacyTestProcess({ cmd: args, cwd: directory,
      env: { ...env, LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: join(directory, "missing.json") }, stdout: "pipe", stderr: "pipe" });
    expect(red.exitCode).toBe(1);
    expect(red.stdout.toString()).toContain("configuration_error: 1");
    // A standalone copy without the committed catalog must explain the setup.
    const scripts = join(directory, "scripts");
    cpSync(import.meta.dir, scripts, { recursive: true,
      filter: source => !source.endsWith("privacy-known-value-fingerprints.json") });
    symlinkSync(join(import.meta.dir, "../src"), join(directory, "src"));
    symlinkSync(join(import.meta.dir, "../node_modules"), join(directory, "node_modules"));
    const absent = await runPrivacyTestProcess({
      cmd: [process.execPath, join(scripts, "privacy-publication-gate.ts"), ...args.slice(2)],
      cwd: directory, env, stdout: "pipe", stderr: "pipe" });
    expect(absent.exitCode).toBe(1);
    expect(absent.stdout.toString()).toContain("configuration_error: 1");
    expect(absent.stderr.toString()).toContain("Set LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE");
  }, 15000);

  test.concurrent("fails closed when required known-value fingerprints are unavailable", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const text = join(directory, "release-notes.md");
    writeFileSync(text, "Synthetic release evidence.\n");

    const result = await runGateArguments(["--require-known-values", "--paths", text], {
      LLV_PRIVACY_KNOWN_VALUES: "",
      LLV_PRIVACY_KNOWN_VALUES_FILE: "",
      LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: "",
    });

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\nconfiguration_error: 1\n");
    expect(result.stderr.toString()).toContain("Set LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE");
  }, 15000);

  test.concurrent("normalizes links, HTML forms, percent encoding, and split tokens", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const text = join(directory, "publication.md");
    const fingerprints = join(directory, "known-values.json");
    const knownLabel = "fixture-private-project-label";
    const compactKnownLabel = knownLabel.replaceAll(/[^a-z0-9]/g, "");
    writeFileSync(fingerprints, JSON.stringify({
      schemaVersion: 1,
      normalization: "nfkc-lower-alnum-v1",
      fingerprints: [{
        length: compactKnownLabel.length,
        sha256: createHash("sha256").update(compactKnownLabel).digest("hex"),
      }],
    }));
    const splitKnownLabel = "fixture-<span>private</span>-project-**label**";
    const percentSlash = String.fromCharCode(37, 50, 70);
    const encodedHome = ["", "home", "fixture-person", "records"].join("/").replaceAll("/", encodeURIComponent(percentSlash));
    const splitToken = [...syntheticShortGithubToken("p")].join(" ");
    const passwordInput = ['<form><in', 'put type="password" value="synthetic-form-credential-123456"></form>'].join("");
    const encodedPasswordInput = passwordInput.replace("<", "&lt;");
    const authorizationHeader = ["Author", "ization: Bear", "er syntheticfixturecredential123456"].join("");
    const authenticatedUrl = ["https://fixture-user:", "synthetic-password-123456", "@example.invalid"].join("");
    writeFileSync(text, [
      `[evidence](https://example.invalid/${encodedHome})`,
      splitKnownLabel,
      encodedPasswordInput,
      splitToken,
      authorizationHeader,
      authenticatedUrl,
    ].join("\n"));

    const result = await runGate([text], {
      LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: fingerprints,
    });
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe([
      "PRIVACY GATE: FAIL",
      "credential: 1",
      "home_path: 1",
      "known_value: 1",
      "",
    ].join("\n"));
    expect(output).not.toContain(knownLabel);
    expect(output).not.toContain(encodedHome);
    expect(output).not.toContain(splitToken);
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  const canonicalizationFixtures = [
    {
      expected: "home_path",
      name: "mixed entity and percent encoding",
      publication: () => `${"&#37;26&#37;23x2f&#37;3B"}home&#37;26&#37;23x2f&#37;3Bfixture-person&#37;26&#37;23x2f&#37;3Brecords`,
    },
    {
      expected: "home_path",
      name: "entity-encoded zero-width separators",
      publication: () => ["", "ho&#8203;me", "fixture-person", "records"].join("/"),
    },
    {
      expected: "home_path",
      name: "percent-encoded zero-width separators",
      publication: () => {
        const encodedSeparator = encodeURIComponent(String.fromCodePoint(0x200b));
        return ["", `ho${encodedSeparator}me`, "fixture-person", "records"].join("/");
      },
    },
    {
      expected: "resource_identifier",
      name: "U+2063 default-ignorable separators",
      publication: () => `1234${String.fromCodePoint(0x2063)}5678-1234-4abc-8def-123456789abc`,
    },
    {
      expected: "resource_identifier",
      name: "U+2061 function-application separators",
      publication: () => `1234${String.fromCodePoint(0x2061)}5678-1234-4abc-8def-123456789abc`,
    },
    {
      expected: "resource_identifier",
      name: "U+2062 invisible-times separators",
      publication: () => `1234${String.fromCodePoint(0x2062)}5678-1234-4abc-8def-123456789abc`,
    },
    {
      expected: "resource_identifier",
      name: "U+2064 invisible-plus separators",
      publication: () => `1234${String.fromCodePoint(0x2064)}5678-1234-4abc-8def-123456789abc`,
    },
    {
      expected: "resource_identifier",
      name: "soft-hyphen default-ignorables",
      publication: () => `1234${String.fromCodePoint(0x00ad)}5678-1234-4abc-8def-123456789abc`,
    },
    {
      expected: "resource_identifier",
      name: "supplementary tag default-ignorables",
      publication: () => `1234${String.fromCodePoint(0xe007f)}5678-1234-4abc-8def-123456789abc`,
    },
    {
      expected: "home_path",
      name: "four-layer percent encoding",
      publication: () => {
        let encoded = ["", "home", "fixture-person", "records"].join("/");
        for (let pass = 0; pass < 4; pass += 1) encoded = encodeURIComponent(encoded);
        return encoded;
      },
    },
    {
      expected: "home_path",
      name: "CommonMark escaped slashes",
      publication: () => ["", "home", "fixture-person", "records"].join("\\/"),
    },
    {
      expected: "known_value",
      name: "newline-split known values",
      publication: () => ["fixture", process.pid, "newline", "known", "label"].join("\n"),
      value: () => ["fixture", process.pid, "newline", "known", "label"].join("-"),
    },
    {
      expected: "home_path",
      name: "lowercase Windows home paths",
      publication: () => ["c:", "users", "fixture-person", "records"].join("\\"),
    },
    {
      expected: "private_network",
      name: "GFM HTML5 named entities",
      publication: () => ["192", "168", "12", "34"].join("&period;"),
    },
    {
      expected: "private_network",
      name: "GFM underscore emphasis",
      publication: () => ["192", "_168_", "12", "34"].join("."),
    },
  ];

  for (const fixture of canonicalizationFixtures) {
    test.concurrent(`canonicalizes ${fixture.name} with class-only diagnostics`, async () => {
      const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
      temporaryDirectories.push(directory);
      const publication = fixture.publication();
      const text = join(directory, "publication.md");
      writeFileSync(text, `${publication}\n`);
      const environment: Record<string, string> = {};
      if (fixture.value) {
        const fingerprints = join(directory, "known-values.json");
        writeFingerprintCatalog(fingerprints, fixture.value());
        environment.LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE = fingerprints;
      }

      const result = await runGate([text], environment);
      const output = result.stdout.toString();

      expect(result.exitCode).toBe(1);
      expect(output).toBe(`PRIVACY GATE: FAIL\n${fixture.expected}: 1\n`);
      expect(output).not.toContain(publication);
      expect(output).not.toContain(directory);
      expect(result.stderr.toString()).toBe("");
    }, 15000);
  }

  test.concurrent("matches fingerprinted labels inside HTML attributes", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const text = join(directory, "publication.html");
    const fingerprints = join(directory, "known-values.json");
    const knownLabel = ["fixture", "private", "attribute", "label"].join("-");
    const compactKnownLabel = knownLabel.replaceAll("-", "");
    writeFileSync(fingerprints, JSON.stringify({
      schemaVersion: 1,
      normalization: "nfkc-lower-alnum-v1",
      fingerprints: [{
        length: compactKnownLabel.length,
        sha256: createHash("sha256").update(compactKnownLabel).digest("hex"),
      }],
    }));
    writeFileSync(text, `<div data-project="${knownLabel}">Synthetic evidence</div>\n`);

    const result = await runGate([text], {
      LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: fingerprints,
    });
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe("PRIVACY GATE: FAIL\nknown_value: 1\n");
    expect(output).not.toContain(knownLabel);
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent("keeps malformed HTML entities inside class-only inspection", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const text = join(directory, "publication.html");
    writeFileSync(text, "Synthetic entity &#99999999; remains inert.\n");

    const result = await runGate([text]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: PASS\n");
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  const encodedTextFixtures = [
    {
      expected: "home_path",
      name: "NUL-prefixed text",
      value: () => Buffer.concat([
        Buffer.from([0]),
        Buffer.from(["", "home", "fixture-person", "records"].join("/")),
      ]),
    },
    {
      expected: "home_path",
      name: "embedded-NUL text",
      value: () => Buffer.concat([
        Buffer.from("Synthetic prefix"),
        Buffer.from([0]),
        Buffer.from(["", "home", "fixture-person", "records"].join("/")),
      ]),
    },
    {
      expected: "home_path",
      name: "UTF-16 text",
      value: () => Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from(["", "home", "fixture-person", "records"].join("/"), "utf16le"),
      ]),
    },
  ];

  for (const fixture of encodedTextFixtures) {
    test.concurrent(`inspects ${fixture.name} with class-only diagnostics`, async () => {
      const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
      temporaryDirectories.push(directory);
      const text = join(directory, "publication.md");
      const contents = fixture.value();
      writeFileSync(text, contents);

      const result = await runGate([text]);
      const output = result.stdout.toString();

      expect(result.exitCode).toBe(1);
      expect(output).toBe(`PRIVACY GATE: FAIL\n${fixture.expected}: 1\n`);
      expect(output).not.toContain(directory);
      expect(result.stderr.toString()).toBe("");
    }, 15000);
  }

  test.concurrent("fails closed for unsupported binary publication input", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const binary = join(directory, "publication.bin");
    writeFileSync(binary, Buffer.from([0x00, 0xff, 0x00, 0xfe, 0x01, 0x02]));

    const result = await runGate([binary]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\ninspection_error: 1\n");
    expect(result.stdout.toString()).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent("skips text inspection for signature-verified MP3 and WAV assets", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const mp3 = join(directory, "cue.mp3");
    const wav = join(directory, "ambient.wav");
    writeFileSync(mp3, Buffer.concat([
      Buffer.from("ID3"),
      Buffer.from([0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
      Buffer.from([0xff, 0xfb, 0x90, 0x64]),
    ]));
    writeFileSync(wav, Buffer.concat([
      Buffer.from("RIFF"),
      Buffer.from([0x24, 0x00, 0x00, 0x00]),
      Buffer.from("WAVEfmt "),
      Buffer.from([0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x02, 0x00]),
    ]));

    const result = await runGate([mp3, wav]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: PASS\n");
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent("does not trust an audio extension without an audio signature", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const fakeAudio = join(directory, "cue.mp3");
    const credentialKey = ["pass", "word"].join("");
    writeFileSync(fakeAudio, `${credentialKey}="synthetic-fixture-value-123456"\n`);

    const result = await runGate([fakeAudio]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\ncredential: 1\n");
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent("fails closed for binary content renamed with a text extension", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const binary = join(directory, "publication.md");
    writeFileSync(binary, Buffer.from([0x00, 0xff, 0x00, 0xfe, 0x01, 0x02]));

    const result = await runGate([binary]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\ninspection_error: 1\n");
    expect(result.stdout.toString()).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent("fails closed for UTF-32LE text under a Markdown extension", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const text = join(directory, "publication.md");
    const syntheticHome = ["", "home", "fixture-person", "utf32-records"].join("/");
    const codePoints = [...syntheticHome].map((character) => character.codePointAt(0) ?? 0);
    const contents = Buffer.alloc(4 + codePoints.length * 4);
    contents.set([0xff, 0xfe, 0x00, 0x00]);
    codePoints.forEach((codePoint, index) => contents.writeUInt32LE(codePoint, 4 + index * 4));
    writeFileSync(text, contents);

    const result = await runGate([text]);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe("PRIVACY GATE: FAIL\ninspection_error: 1\n");
    expect(output).not.toContain(syntheticHome);
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  // Each configured source inspects the complete matrix in one file batch and
  // uses one synthetic git repository per commit channel.
  describe("operator-approved public relay values", () => {
    // Keep sanctioned strings out of publication input for the trusted gate.
    const relayLabel = "chatmoderator";
    const relayZone = "botfather";
    const host = [relayLabel, relayZone, "dev"].join(".");
    const origin = `https://${host}`;
    const discovery = `${origin}/.well-known/delegatus-relay.json`;
    const domain = host.split(".").slice(1).join(".");
    const percent = (text: string) => [...text].map((c) => `%${c.charCodeAt(0).toString(16)}`).join("");
    const unicode = (text: string) => [...text].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    const entities = (text: string) => [...text].map((c) => `&#${c.charCodeAt(0)};`).join("");
    const fullWidth = (text: string) => [...text].map((c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join("");
    const tick = String.fromCharCode(96);
    const interpolation = (value: string) => "${" + JSON.stringify(value) + "}";
    const cases = [
      { name: "host", text: host, pass: true },
      { name: "origin", text: origin, pass: true },
      { name: "discovery", text: discovery, pass: true },
      // The ruling allows ASCII whitespace only, on raw text. Every other
      // code point and encoded neighbour withholds the exemption.
      ...[host, origin, discovery].flatMap((value, form) => [
        ...[0, 0x85, 0xa0, 0xad, 0x1680, 0x180e, 0x200b, 0x200c, 0x200d,
          0x2028, 0x2029, 0x202f, 0x2060, 0x3000, 0xfeff,
          ...Array.from({ length: 11 }, (_, index) => 0x2000 + index)]
          .flatMap((code) => [
            { name: `raw boundary before ${form} ${code}`, text: String.fromCharCode(code) + value, pass: false },
            { name: `raw boundary after ${form} ${code}`, text: value + String.fromCharCode(code), pass: false },
          ]),
        ...[".", "-", "x", "%20", "&#32;", "<", "{", ","].map((before) => ({
          name: `raw boundary prefix ${form} ${before}`, text: before + value, pass: false,
        })),
        ...[".", "-", "x", "%20", "&#32;", ":", ">", "}", "/"].map((after) => ({
          name: `raw boundary suffix ${form} ${after}`, text: value + after, pass: false,
        })),
        ...[" ", "\t", "\n", "\r", "\v", "\f"].map((space, index) => ({
          name: `raw ASCII whitespace ${form} ${index}`, text: space + value + space, pass: true,
        })),
        ...["=", ":", "(", "["].map((before) => ({
          name: `raw ASCII prefix ${form} ${before}`, text: before + value, pass: true,
        })),
        ...[")", "]", ",", ";"].map((after) => ({
          name: `raw ASCII suffix ${form} ${after}`, text: value + after, pass: true,
        })),
        ...["\u200b", "\u00a0", "%C2%A0", "&#160;"].map((separator, index) => ({
          name: `raw quoted wrapper suffix ${form} ${index}`,
          text: `relay=( "${value}" )${separator}/private;`, pass: false,
        })),
      ]),
      ...[host, origin, discovery].flatMap((value, form) => [
        ...["\u00a0", "\u200b", "\ufeff", "\u3000", "%C2%A0", "&#160;"].flatMap((separator, index) => [
          { name: `raw call suffix ${form} ${index}`, text: `String("${value}")${separator}/private`, pass: false },
          { name: `raw index suffix ${form} ${index}`, text: `x["${value}"]${separator}`, pass: false },
          { name: `raw nested call suffix ${form} ${index}`, text: `((String("${value}")))${separator}/private`, pass: false },
          { name: `raw multi argument call suffix ${form} ${index}`, text: `String("${value}", 1)${separator}`, pass: false },
          { name: `raw nested call prefix ${form} ${index}`, text: `${separator}((String("${value}")))`, pass: false },
          { name: `raw bare wrapper suffix ${form} ${index}`, text: `(${value})${separator}`, pass: false },
          { name: `raw bare index suffix ${form} ${index}`, text: `[${value}]${separator}`, pass: false },
          { name: `raw bare nested suffix ${form} ${index}`, text: `((${value}))${separator}`, pass: false },
          { name: `raw bare multi argument suffix ${form} ${index}`, text: `f(${value}, 1)${separator}`, pass: false },
          { name: `raw bare comment wrapper suffix ${form} ${index}`, text: `// (${value})${separator}`, pass: false },
          { name: `raw bare prose comment wrapper suffix ${form} ${index}`, text: `// It's (${value})${separator}`, pass: false },
          { name: `raw call chained prefix ${form} ${index}`, text: `${separator}(x)("${value}")`, pass: false },
          { name: `raw index chained prefix ${form} ${index}`, text: `${separator}[x]["${value}"]`, pass: false },
        ]),
        { name: `raw standalone call ${form}`, text: `String("${value}")`, pass: true },
        { name: `raw standalone index ${form}`, text: `x["${value}"]`, pass: true },
      ]),
      ...[host, origin, discovery].flatMap((value, form) =>
        [" ", " /*comment*/ ", " //comment\n "].flatMap((trivia, gap) => [
          ...["\u00a0", "\u200b"].flatMap((separator, code) => [
            { name: `raw trivia call prefix ${form} ${gap} ${code}`, text: `${separator}String${trivia}("${value}")`, pass: false },
            { name: `raw trivia chained call prefix ${form} ${gap} ${code}`, text: `${separator}(x)${trivia}("${value}")`, pass: false },
            { name: `raw trivia chained index prefix ${form} ${gap} ${code}`, text: `${separator}[x]${trivia}["${value}"]`, pass: false },
          ]),
          { name: `raw trivia standalone call ${form} ${gap}`, text: `String${trivia}("${value}")`, pass: true },
        ])),
      ...[host, origin, discovery].flatMap((value, form) =>
        ['/* " */ ', `/* ${tick} */ `, `// ${tick}\n`, '/* ) */ ', '/* ] */ '].flatMap((comment, kind) => [
          { name: `raw comment call prefix ${form} ${kind}`, text: `${comment}\u200bString("${value}")`, pass: false },
          { name: `raw comment index prefix ${form} ${kind}`, text: `${comment}\u00a0x["${value}"]`, pass: false },
          { name: `raw comment group prefix ${form} ${kind}`, text: `${comment}\u200b("${value}")`, pass: false },
          { name: `raw comment standalone call ${form} ${kind}`, text: `${comment}String("${value}")`, pass: true },
          { name: `raw comment internal close ${form} ${kind}`, text: `\u200bf(${comment}"${value}")`, pass: false },
        ])),
      ...[host, origin, discovery].flatMap((value, form) => [
        { name: `raw entity comment call prefix ${form}`, text: `&#160;String /*comment*/ ("${value}")`, pass: false },
        { name: `raw entity comment continued call prefix ${form}`, text: `&#160;String /*comment*/\n ("${value}")`, pass: false },
        { name: `raw entity comment index prefix ${form}`, text: `&#x200b;x /*comment*/ ["${value}"]`, pass: false },
        { name: `raw entity comment chained call prefix ${form}`, text: `&#160;(x) /*comment*/ ("${value}")`, pass: false },
      ]),
      ...[host, origin, discovery].flatMap((value, form) =>
        ["\u00a0", "\ufeff", "\u3000", "\u200b"].flatMap((gap, space) =>
          ["\u00a0", "&#160;"].flatMap((prefix, boundary) => [
            { name: `raw Unicode trivia call prefix ${form} ${space} ${boundary}`, text: `${prefix}f${gap} ("${value}")`, pass: false },
            { name: `raw Unicode trivia index prefix ${form} ${space} ${boundary}`, text: `${prefix}x${gap} ["${value}"]`, pass: false },
            { name: `raw Unicode trivia chained prefix ${form} ${space} ${boundary}`, text: `${prefix}(x)${gap} ("${value}")`, pass: false },
          ]))),
      ...[host, origin, discovery].flatMap((value, form) =>
        ['/* " */', `/* ${tick} */`].flatMap((comment, quote) => [
          { name: `raw entity quoted comment call ${form} ${quote}`, text: `&#160;f ${comment} ("${value}", 1)`, pass: false },
          { name: `raw entity quoted comment index ${form} ${quote}`, text: `&#160;x ${comment} ["${value}"]`, pass: false },
          { name: `raw entity quoted comment chained ${form} ${quote}`, text: `&#160;(x) ${comment} ("${value}", 1)`, pass: false },
        ])),
      ...[host, origin, discovery].flatMap((value, form) =>
        ["//", "/*"].flatMap((comment, kind) =>
          ["", tick].flatMap((close, ending) =>
            ["\u00a0", "\u200b"].map((prefix, boundary) => ({
              name: `raw comment template callee ${form} ${kind} ${ending} ${boundary}`,
              text: `${comment} ${tick} text ${prefix}f("${value}")${close}${kind === 1 ? " */" : ""}`,
              pass: false,
            }))))),
      ...[host, origin, discovery].flatMap((value, form) =>
        ["\u00a0", "\u200b", "\ufeff", "\u3000"].flatMap((space, boundary) => [
          { name: `raw template group prefix ${form} ${boundary}`, text: `${tick}\u0024{${space} ("${value}")}${tick}`, pass: false },
          { name: `raw template group suffix ${form} ${boundary}`, text: `${tick}\u0024{("${value}") ${space}}${tick}`, pass: false },
        ])),
      ...[host, origin, discovery].flatMap((value, form) =>
        ["\u2028", "\u2029"].flatMap((line, boundary) => [
          { name: `raw template group comment prefix ${form} ${boundary}`, text: `${tick}\u0024{//comment${line}("${value}")}${tick}`, pass: false },
          { name: `raw template group comment suffix ${form} ${boundary}`, text: `${tick}\u0024{("${value}")//comment${line}}${tick}`, pass: false },
        ])),
      ...[host, origin, discovery].flatMap((value, form) => [
        ...["&#160;", "&#x200b;", "&nbsp;", "&amp;#160;", "%26#160;", "&#38;nbsp;"].flatMap((gap, encoding) => [
          { name: `raw encoded trivia call ${form} ${encoding}`, text: `f${gap} /*comment*/ ("${value}")`, pass: false },
          { name: `raw encoded trivia index ${form} ${encoding}`, text: `x${gap} ["${value}"]`, pass: false },
        ]),
        ...["&amp;#160;", "%26#160;", String.raw`\u0026#160;`].flatMap((prefix, encoding) => [
          { name: `raw encoded hash call ${form} ${encoding}`, text: `${prefix}f /* " */ ("${value}")`, pass: false },
          { name: `raw encoded hash index ${form} ${encoding}`, text: `${prefix}x /* ${tick} */ ["${value}"]`, pass: false },
        ]),
      ]),
      ...[host, origin, discovery].flatMap((value, form) => [
        ...["%20", "%09", "&#32;", "&#x09;", String.raw`\u0020`, String.raw`\u0009`, "&amp;#32;"].flatMap((gap, encoding) => [
          { name: `raw encoded call trivia regression ${form} ${encoding}`, text: `\u200bf${gap} /* " */ ("${value}")`, pass: false },
          { name: `raw encoded index trivia regression ${form} ${encoding}`, text: `\u200bx${gap} /* ${tick} */ ["${value}"]`, pass: false },
        ]),
        ...["f", "helpers.tag", "(f)", "x[0]"].map((tag, kind) => ({
          name: `review tagged template regression ${form} ${kind}`, text: `${tag}${tick}${value}${tick}`, pass: false,
        })),
        ...["π", String.raw`\u03c0`, "new f"].map((tag, kind) => ({
          name: `review tagged template identifier regression ${form} ${kind}`,
          text: `${tag}${tick}${value}${tick}`, pass: false,
        })),
        ...["new f", "export default f", "return f", "if(x) f", "typeof f", "void f", "delete f", "x in f", "x instanceof f"]
          .flatMap((tag, context) => ["", " ", " /*c*/ ", " //c\n ", "\n", " /*c*/\n //c\n ", "\r\n"].map((gap, trivia) => ({
            name: `review tagged template context regression ${form} ${context} ${trivia}`,
            text: `${tag}${gap}${tick}${value}${tick}`, pass: false,
          }))),
        ...["new /*c*/ f", "export /*c*/ default /*c*/ f", "return /*c*/ f", "if(x) /*c*/ f",
          "typeof /*c*/ f", "void /*c*/ f", "delete /*c*/ f", "x in /*c*/ f", "x instanceof /*c*/ f"]
          .map((tag, context) => ({
            name: `review tagged template keyword trivia regression ${form} ${context}`,
            text: `${tag} ${tick}${value}${tick}`, pass: false,
          })),
        ...["if(x) {} else f", "while(x) f", "for(;;) f", "with(x) f", "do f", "await /*c*/ f", "yield /*c*/ f", "throw /*c*/ f"]
          .flatMap((tag, context) => [" ", " /*c*/ ", " //c\n "].map((gap, trivia) => ({
            name: `review tagged template additional context regression ${form} ${context} ${trivia}`,
            text: `${tag}${gap}${tick}${value}${tick}`, pass: false,
          }))),
        ...["helpers.tag", "(f)", "x[0]", "get()", `${tick}unused${tick}`, "function(){}", "class {}",
          "π", "𐐀", String.raw`\u{10400}`, "f<T>", "f!", "/x/", "/x/g", '"unused"', "42"]
          .flatMap((tag, expression) => [" ", " /*c*/ ", " //c\n "].map((gap, trivia) => ({
            name: `review tagged template expression regression ${form} ${expression} ${trivia}`,
            text: `export default ${tag}${gap}${tick}${value}${tick}`, pass: false,
          }))),
        ...["π", "𐐀", String.raw`\u0074`, String.raw`\u{10400}`].map((member, expression) => ({
          name: `review tagged template receiver ownership regression ${form} ${expression}`,
          text: `get("${value}").${member} /*c*/ ${tick}unused${tick}`, pass: false,
        })),
        { name: `review tagged template plain prose ${form}`, text: `Relay: ${tick}${value}${tick}`, pass: true },
        { name: `review tagged template Markdown prose ${form}`, text: `[Relay](https://example.invalid) and ${tick}${value}${tick}`, pass: true },
        { name: `review tagged template Markdown next line ${form}`, text: `[Relay](https://example.invalid)\nf ${tick}${value}${tick}`, pass: false },
        { name: `review tagged template Markdown comment end ${form}`, text: `/* [Relay](https://example.invalid) */ f ${tick}${value}${tick}`, pass: false },
        ...["", " /*tag trivia*/ ", "\n"].flatMap((gap, trivia) => [
          {
            name: `review returned call tagged suffix regression ${form} ${trivia}`,
            text: `f("${value}")${gap}${tick}unused${tick} + "/private"`, pass: false,
          },
          ...["f", "(f)", "x[0]"].map((tag, kind) => ({
            name: `review tagged template operand suffix regression ${form} ${trivia} ${kind}`,
            text: `"other." + ${tag}${gap}${tick}${value}${tick} + "/private"`, pass: false,
          })),
        ]),
        ...["/[)]/", "/[}]/", '/"/', "/`/", "/\\)/"].flatMap((regex, kind) => [
          { name: `review regex delimiter prefix regression ${form} ${kind}`, text: `"other." + f(${regex}, "${value}")`, pass: false },
          { name: `review regex delimiter suffix regression ${form} ${kind}`, text: `f("${value}", ${regex}) + "/private"`, pass: false },
        ]),
        ...["1 + /[)]/", "() => /[)]/", "function(){return /[)]/}", "typeof /[)]/", "/*c*/ /[)]/", "/*c*/ /)/", String.raw`/*c*/ /\)/`, String.raw`()=>{return /*c*/ /\)/}`, "()=>{return /*c*/ /[)]/}", "(()=>{if(x) /[)]/; return 0;})()", "(()=>{if(x){} /[)]/; return 0;})()"].map((operand, kind) => ({
          name: `review expression regex ownership regression ${form} ${kind}`, text: `"other." + f(${operand}, "${value}")`, pass: false,
        })),
        ...["{/[)]/", "{x:/[)]/", "switch(x){default: /[)]/"].map((operand, kind) => ({
          name: `raw call suffix unfinished regex wrapper regression ${form} ${kind}`, text: `f("${value}", ${operand}) + "/private"`, pass: false,
        })),
        ...["[/*)]", "[//)]", "[()]*", String.raw`[\"()]`].flatMap((pattern, kind) => [
          { name: `review control regex suffix regression ${form} ${kind}`, text: `f("${value}", (()=>{if(x) /${pattern}/; return 0;})()) + "/private"`, pass: false },
          { name: `review control block regex suffix regression ${form} ${kind}`, text: `f("${value}", (()=>{if(x){} /${pattern}/; return 0;})()) + "/private"`, pass: false },
        ]),
        ...["/*c*/ /x)/", "/*c*/ /)/"].map((operand, kind) => ({
          name: `review malformed regex suffix regression ${form} ${kind}`, text: `f("${value}", ${operand}) + "/private"`, pass: false,
        })),
        ...["return", "typeof", "await", "throw", "in", "instanceof"].flatMap((property, kind) => ["x . ", "x./*c*/", "x.//c\n", "x.\u00a0"].flatMap((prefix, trivia) => [
          { name: `review property division suffix regression ${form} ${kind} ${trivia}`, text: `f("${value}", ${prefix}${property} / 2) + "/private"`, pass: false },
          { name: `review standalone property division regression ${form} ${kind} ${trivia}`, text: `f("${value}", ${prefix}${property} / 2);`, pass: true },
        ])),
        ...["1 / 2", "x / y", "x /*c*/ / y", "x++ / 2", "x-- / 2", "({x:1}) / 2", "x.return / 2"].map((operand, kind) => ({
          name: `review standalone division regression ${form} ${kind}`, text: `f("${value}", ${operand});`, pass: true,
        })),
        { name: `review unrelated division regression ${form}`, text: `function relay(){const endpoint="${value}"; return 1 / 2;}`, pass: true },
        ...["1 / 2", "x / y", "x /*c*/ / y", "x++ / 2", "x-- / 2", "({x:1}) / 2", "{x:1} / 2", "x.return / 2"].map((operand, kind) => ({
          name: `review division ownership regression ${form} ${kind}`, text: `f("${value}", ${operand}) + "/private"`, pass: false,
        })),
        ...[")", "]", "}"].flatMap((close, kind) => [
          { name: `review unmatched close prefix regression ${form} ${kind}`, text: `"other." + ${close}("${value}")`, pass: false },
          { name: `review unmatched close suffix regression ${form} ${kind}`, text: `("${value}")${close}/private`, pass: false },
        ]),
      ]),
      { name: "quoted code", text: `export const relay = "${origin}";`, pass: true },
      { name: "repeated host", text: `${host}\n`.repeat(1000), pass: true },
      { name: "NUL metadata boundaries", text: `comment\0${host}\0`, pass: false },
      { name: "test code", text: `expect(relay).toBe('${discovery}');`, pass: true },
      { name: "JSON", text: JSON.stringify({ relay: host }), pass: true },
      { name: "Markdown", text: `[Relay](${discovery}) and \`${host}\``, pass: true },
      { name: "Markdown link label", text: `[${host}](https://example.invalid)`, pass: false },
      { name: "Markdown origin label", text: `[${origin}](https://example.invalid)`, pass: false },
      { name: "Markdown discovery label", text: `[${discovery}](https://example.invalid)`, pass: false },
      { name: "HTML attribute", text: `<a href="${origin}">Relay</a>`, pass: true },
      ...[host, origin, discovery].flatMap((value, index) => [";private", ",private", ")private"].map((suffix) => ({
        name: `review JSON URI punctuation ${index} ${suffix[0]}`,
        text: JSON.stringify({ relay: value + suffix }), pass: false,
      }))),
      ...[origin, discovery].flatMap((value, index) => [";?private=1", ";.example.invalid", ",:443", ";%70rivate", ";&#112;rivate"].map((suffix) => ({
        name: `review URI continuation ${index} ${suffix}`, text: value + suffix, pass: false,
      }))),
      ...["https://prefix=", "https://example.invalid/path=", "https://example.invalid/path(", "https://example.invalid/?target="].flatMap((prefix, index) => [
        { name: `review enclosing URI literal ${index}`, text: `const relay = "${prefix}${host}";`, pass: false },
        { name: `review bare URI prefix ${index}`, text: `${prefix}${host}`, pass: false },
      ]),
      { name: "review discovery apostrophe tail", text: `${discovery}'/private`, pass: false },
      { name: "review Markdown apostrophe tail", text: `[Relay](${discovery}'/private)`, pass: false },
      { name: "review discovery unmatched close", text: `${discovery}}/private`, pass: false },
      { name: "review Markdown unmatched close", text: `[Relay](${discovery}}/private)`, pass: false },
      { name: "review opposite quote URI", text: `const relay = "https://example.invalid/'${host}'";`, pass: false },
      { name: "review opposite quote prefix", text: `const relay = "other.'${host}'";`, pass: false },
      { name: "review opposite quote suffix", text: `const relay = "'${origin}'/private";`, pass: false },
      { name: "review bare quoted URI", text: `https://example.invalid/'${host}'`, pass: false },
      ...["HTTPS", "ftp", "wss"].map((scheme) => ({
        name: `review URI scheme ${scheme}`, text: `${scheme}://example.invalid/path=${host}`, pass: false,
      })),
      ...[
        ["extra closing delimiter", `(${origin}))private`],
        ["parenthesis semicolon", `(${origin});private`],
        ["angle semicolon", `<${origin}>;private`],
        ["angle entity semicolon", `<${origin}>&#59;private`],
        ["parenthesis NFKC semicolon", `(${origin})；private`],
      ].map(([name, text]) => ({ name: `review wrapper tail ${name}`, text, pass: false })),
      { name: "review standalone parenthesis punctuation", text: `(${origin});`, pass: true },
      { name: "review standalone angle punctuation", text: `<${origin}>;`, pass: false },
      { name: "review parenthesis URI suffix", text: `(${origin})/private`, pass: false },
      { name: "review parenthesis host suffix", text: `(${host}).example.invalid`, pass: false },
      { name: "review parenthesis host prefix", text: `other.(${host})`, pass: false },
      ...["}private", "]private", ">private"].map((suffix) => ({
        name: `review closing delimiter tail ${suffix[0]}`, text: origin + suffix, pass: false,
      })),
      { name: "review enclosing origin literal", text: JSON.stringify({ relay: `https://example.invalid/?target=${origin}` }), pass: false },
      { name: "review quoted angle prefix", text: `other.<${tick}${host}${tick}>`, pass: false },
      { name: "review quoted angle suffix", text: `<${tick}${origin}${tick}>/private`, pass: false },
      { name: "review interpolated angle prefix", text: `const relay = ${tick}other.<${interpolation(host)}>${tick};`, pass: false },
      { name: "review nested angle prefix", text: `other.<${tick}<${host}>${tick}>`, pass: false },
      { name: "review angle prefix", text: `other.<${host}>`, pass: false },
      { name: "review angle suffix", text: `<${host}>.example.invalid`, pass: false },
      { name: "review angle origin suffix", text: `<${origin}>/private`, pass: false },
      { name: "review angle scheme prefix", text: `https://<${host}>`, pass: false },
      { name: "review template prefix", text: `const relay = ${tick}other.${interpolation(host)}${tick};`, pass: false },
      { name: "review template suffix", text: `const relay = ${tick}${interpolation(origin)}:443${tick};`, pass: false },
      { name: "review template email", text: `const relay = ${tick}fixture@${interpolation(host)}${tick};`, pass: false },
      ...[10, 13, 0x2028, 0x2029].flatMap((code) => {
        const line = String.fromCharCode(code);
        const commented = "${" + JSON.stringify(host) + " // comment" + line + "}";
        const leading = "${// comment" + line + JSON.stringify(host) + "}";
        return [
          { name: `review interpolation line-comment prefix ${code}`, text: `const relay = ${tick}other.${commented}${tick};`, pass: false },
          { name: `review interpolation line-comment suffix ${code}`, text: `const relay = ${tick}${commented}.example.invalid${tick};`, pass: false },
          { name: `review interpolation leading line-comment ${code}`, text: `const relay = ${tick}fixture@${leading}${tick};`, pass: false },
          { name: `review standalone commented interpolation ${code}`, text: `const relay = ${tick}${commented}${tick};`, pass: true },
        ];
      }),
      { name: "review shell bare prefix", text: `relay=other"${host}"`, pass: false },
      ...[0x200b, 0x200c, 0x200d, 0x2060, 0xfeff, 0xad].flatMap((code) => {
        const invisible = String.fromCharCode(code);
        return [
          { name: `review Unicode zero-width shell prefix ${code}`, text: `relay=other.${invisible}"${host}";`, pass: false },
          { name: `review Unicode zero-width shell suffix ${code}`, text: `relay="${origin}"${invisible}/private;`, pass: false },
          { name: `review Unicode zero-width quoted prefix ${code}`, text: `relay="other."${invisible}"${host}";`, pass: false },
          { name: `review Unicode zero-width quoted suffix ${code}`, text: `relay="${origin}"${invisible}"/private";`, pass: false },
        ];
      }),
      ...[0xa0, ...Array.from({ length: 11 }, (_, index) => 0x2000 + index), 0x202f, 0x205f, 0x3000].flatMap((code) => {
        const whitespace = String.fromCharCode(code);
        return [
          { name: `review Unicode NFKC shell prefix ${code}`, text: `relay=other.${whitespace}"${host}";`, pass: false },
          { name: `review Unicode NFKC shell suffix ${code}`, text: `relay="${origin}"${whitespace}/private;`, pass: false },
          { name: `review Unicode NFKC source whitespace ${code}`, text: [host, origin, discovery]
            .map((value) => `const relay =${whitespace}"${value}";${whitespace}`).join("\n"), pass: false },
        ];
      }),
      ...["\u200b", "\u00a0"].flatMap((separator, index) => [
        { name: `review Unicode wrapper prefix ${index}`, text: `relay=other.${separator}("${host}");`, pass: false },
        { name: `review Unicode wrapper suffix ${index}`, text: `relay=("${origin}")${separator}/private;`, pass: false },
        { name: `review Unicode percent suffix ${index}`, text: `relay="${origin}"${encodeURIComponent(separator)}/private;`, pass: false },
        { name: `review Unicode entity suffix ${index}`, text: `relay="${origin}"${entities(separator)}/private;`, pass: false },
        { name: `review Unicode JSON suffix ${index}`, text: `relay="${origin}"${unicode(separator)}/private;`, pass: false },
      ]),
      ...[0xa0, 0x2009].flatMap((code) => {
        const whitespace = String.fromCharCode(code);
        return [
          { name: `review Unicode standalone optional call ${code}`, text: `const relay = String?.${whitespace}("${host}");`, pass: false },
          { name: `review Unicode standalone optional index ${code}`, text: `const relay = ["${host}"]${whitespace}?.[0];`, pass: false },
        ];
      }),
      { name: "review shell continued bare prefix", text: `relay=other${String.fromCharCode(92)}
"${host}"`, pass: false },
      { name: "review shell escaped opening quote", text: `relay=${String.fromCharCode(92)}"${host}"`, pass: false },
      { name: "review quoted comment cast prefix", text: `const relay = "other." + (<string> /* "fake" */ "${host}");`, pass: false },
      { name: "review single quoted comment cast prefix", text: `const relay = "other." + (<string> /* 'fake' */ "${host}");`, pass: false },
      { name: "review quoted approved comment cast prefix", text: `const relay = "other." + (<string> /* "${host}" */ "${host}");`, pass: false },
      { name: "review PHP quoted comment prefix", text: `$relay = "other." . /* "fake" */ "${host}";`, pass: false },
      { name: "review standalone quoted comment", text: `// Public relay: "${origin}"`, pass: true },
      ...[host, origin, discovery].map((value, index) => ({
        name: `review standalone multiline comment ${index}`, text: `/**\n * Public relay: ${value}\n */`, pass: true,
      })),
      ...[host, origin, discovery].map((value, index) => ({
        name: `review standalone bare multiline comment ${index}`, text: `/**\n * ${value}\n */`, pass: true,
      })),
      ...[host, origin, discovery].map((value, index) => ({
        name: `review standalone bare quoted multiline comment ${index}`, text: `/**\n * "${value}"\n */`, pass: true,
      })),
      { name: "review standalone repeated bare comments", text: `/**\n * ${host}\n */\n/**\n * "${origin}"\n */`, pass: true },
      ...[host, origin, discovery].map((value, index) => ({
        name: `review standalone quoted multiline comment ${index}`, text: `/**\n * Public relay: "${value}"\n */`, pass: true,
      })),
      { name: "review multiline comment email continuation", text: `/**\n * fixture@\n${host}\n */`, pass: false },
      { name: "review multiline comment URI continuation", text: `/**\n * ${origin}\n!private\n */`, pass: false },
      ...[host, origin, discovery].flatMap((value, index) => [
        { name: `review URI opaque comma ${index}`, text: `data:,${value}`, pass: false },
        { name: `review URI opaque payload ${index}`, text: `data:text,${value}`, pass: false },
        { name: `review URI assigned opaque payload ${index}`, text: `relay=data:text,${value}`, pass: false },
        { name: `review URI opaque URN ${index}`, text: `urn:fixture,${value}`, pass: false },
        { name: `review URI opaque equals ${index}`, text: `urn:fixture=${value}`, pass: false },
        { name: `review URI opaque quoted equals ${index}`, text: `urn:fixture='${value}'`, pass: false },
        { name: `review URI opaque wrapped equals ${index}`, text: `<urn:fixture='${value}'>`, pass: false },
        { name: `review URI opaque parenthesized payload ${index}`, text: `urn:fixture(${value})`, pass: false },
        { name: `review URI opaque bracketed payload ${index}`, text: `urn:fixture[${value}]`, pass: false },
        { name: `review URI opaque quoted payload ${index}`, text: `<urn:'${value}'>`, pass: false },
        { name: `review URI opaque source-shaped payload ${index}`, text: `urn:fixture,key:'${value}'`, pass: false },
        { name: `review URI opaque nested source-shaped payload ${index}`, text: `<urn:{key:'${value}'}>`, pass: false },
        { name: `review URI opaque object payload ${index}`, text: `data:,{origin:"${value}"}`, pass: false },
        { name: `review URI opaque JSON payload ${index}`, text: `data:application/json,{"origin":"${value}"}`, pass: false },
        { name: `review URI opaque repeated quoted payload ${index}`, text: `urn:"fixture","${value}"`, pass: false },
        { name: `review URI wrapped opaque autolink ${index}`, text: `<data:text,'${value}'>`, pass: false },
        { name: `review URI wrapped opaque quoted ${index}`, text: `(data:text,"${value}")`, pass: false },
        { name: `review URI wrapped opaque bare ${index}`, text: `(data:text,${value} )`, pass: false },
        { name: `review URI opaque content type ${index}`, text: `data:text/plain,${value}`, pass: false },
      ]),
      ...["\t", "\n", "\r", "%09 ", "&#9; "].map((separator, index) => ({
        name: `review URI split scheme ${index}`, text: `http:${separator}${host}`, pass: false,
      })),
      ...[["(", " )"], ["<", ">"], ["[", " ]"]].map(([open, close], index) => ({
        name: `review URI wrapped split scheme ${index}`, text: `${open}http:\t${host}${close}`, pass: false,
      })),
      { name: "review URI minified object boundary", text: `const relay={origin:"${origin}"};`, pass: true },
      { name: "review URI spaced object key boundary", text: `const relay={ origin:"${origin}"};`, pass: true },
      { name: "review URI multiline object key boundary", text: `const relay={ origin:\n"${origin}"};`, pass: true },
      { name: "review URI interface key boundary", text: `interface Relay { origin:"${origin}"; }`, pass: true },
      { name: "review URI type key boundary", text: `type Relay = { origin:"${origin}" };`, pass: true },
      // The existing narrow policy treats an adjacent '=' as a continuation.
      { name: "review URI compact literal type continuation", text: `const relay:"${host}"="${host}";`, pass: false },
      { name: "review URI spaced literal type boundary", text: `const relay: "${host}" = "${host}";`, pass: true },
      { name: "review URI generic type boundary", text: `const relay:Record<string,string>="${host}";`, pass: true },
      { name: "review URI nested object boundary", text: `const relay={outer:{origin:"${origin}"}};`, pass: true },
      { name: "review URI sibling URL boundary", text: `const relay={other:"https://example.invalid",origin:"${origin}"};`, pass: true },
      ...["ur%6e:", "ur&#110;:", "ｕｒｎ:", "ur\u200bn:", "urn%3a", "urn&#58;", "urn\\u003a"].map((scheme, index) => ({
        name: `review URI decoded opaque scheme ${index}`, text: `${scheme}fixture="${host}"`, pass: false,
      })),
      ...["\t ", "\u2028 ", "%09 ", "&#9; "].flatMap((separator, index) => [
        { name: `review whitespace quoted URI ownership ${index}`, text: `urn:${separator}"${host}"`, pass: false },
        { name: `review whitespace quoted email ownership ${index}`, text: `fixture@${separator}"${host}"`, pass: false },
        { name: `review whitespace JSON URI ownership ${index}`, text: `data:application/json,${separator}{"origin":"${host}"}`, pass: false },
      ]),
      { name: "review whitespace standalone quoted prose", text: `Relay: "${host}"`, pass: true },
      ...["%09 ", "&#9; ", "\t "].flatMap((separator, index) => [
        { name: `review quoted continuation host prefix ${index}`, text: `"other."${separator}"${host}"`, pass: false },
        { name: `review quoted continuation host suffix ${index}`, text: `${host}${separator}".example.invalid"`, pass: false },
        { name: `review quoted continuation path suffix ${index}`, text: `${origin} ${separator}"/private"`, pass: false },
        { name: `review quoted continuation URI prefix ${index}`, text: `"ur%6e:"${separator}"${host}"`, pass: false },
      ]),
      { name: "review quoted continuation decoded mailbox", text: `%22fixture@%22\t"${host}"`, pass: false },
      { name: "review quoted continuation single-quoted host", text: `other.\t '${host}'`, pass: false },
      { name: "review quoted continuation standalone newline terminator", text: `const relay = "${host}"\n;`, pass: true },
      { name: "review quoted continuation standalone newline object", text: `const relay = {\n"origin":\n"${origin}"\n};`, pass: true },
      { name: "review wrapped continuation opaque prefix", text: `("urn:")\t"${host}"`, pass: false },
      { name: "review wrapped continuation host prefix", text: `("other.")%09 "${host}"`, pass: false },
      { name: "review wrapped continuation quoted origin suffix", text: `("${origin}")\t"/private"`, pass: false },
      { name: "review wrapped continuation quoted path suffix", text: `"${origin}"\t("/private")`, pass: false },
      { name: "review wrapped continuation nested prefix", text: `(("ur%6e:"))&#9; (("${host}"))`, pass: false },
      { name: "review wrapped continuation nested suffix", text: `(("${origin}"))\t(("/private"))`, pass: false },
      { name: "review wrapped continuation standalone origin", text: `const relay = (("${origin}"));`, pass: true },
      { name: "review wrapped continuation standalone multiline origin", text: `const relay = (\n"${origin}"\n);`, pass: true },
      ...["/private", ":443", "?private=1", ".example.invalid"].map((suffix, index) => ({
        name: `review unquoted wrapped continuation suffix ${index}`, text: `("${origin}")\t${suffix}`, pass: false,
      })),
      { name: "review unquoted wrapped continuation bare quoted port", text: `"${origin}"\t:443`, pass: false },
      { name: "review unquoted wrapped continuation JSON tab suffix", text: `("${host}")\\t.example.invalid`, pass: false },
      { name: "review unquoted wrapped continuation JSON Unicode tab suffix", text: `("${host}")\\u0009.example.invalid`, pass: false },
      { name: "review unquoted wrapped continuation multiline JSON key", text: `{ "${host}"\n: true }`, pass: true },
      { name: "review unquoted wrapped continuation multiline statement", text: `const relay = ("${origin}")\n;`, pass: true },
      { name: "review unquoted wrapped continuation multiline line comment", text: `const relay = ("${origin}")\n// Public relay`, pass: true },
      { name: "review unquoted wrapped continuation multiline block comment", text: `const relay = ("${origin}")\n/* Public relay */`, pass: true },
      { name: "review compound concatenation assignment", text: `let relay = "other."; relay += "${host}";`, pass: false },
      { name: "review compound concatenation call assignment", text: `let relay = "other."; relay += String("${host}");`, pass: false },
      { name: "review compound PHP concatenation assignment", text: `$relay = "other."; $relay .= "${host}";`, pass: false },
      { name: "review standalone logical assignment", text: `let relay; relay ||= "${host}";`, pass: true },
      { name: "review compound format assignment", text: `relay = "other.%s"; relay %= "${host}"`, pass: false },
      { name: "review compound format call assignment", text: `relay = "other.%s"; relay %= str("${host}")`, pass: false },
      { name: "review compound conditional first branch", text: `let relay = "other."; relay += true ? "${host}" : "unused";`, pass: false },
      { name: "review compound conditional second branch", text: `let relay = "other."; relay += false ? "unused" : "${host}";`, pass: false },
      { name: "review compound conditional call branch", text: `let relay = "other."; relay += true ? String("${host}") : "unused";`, pass: false },
      { name: "review compound conditional multiline branch", text: `let relay = "other."; relay += true ?\nString("${host}")\n: "unused";`, pass: false },
      { name: "review standalone logical conditional assignment", text: `let relay; relay ||= true ? "${host}" : "unused";`, pass: true },
      { name: "review standalone assignment after compound comma", text: `let other, relay = ""; relay += "unused", other = "${host}";`, pass: true },
      { name: "review standalone declaration after compound newline", text: `let relay = ""; relay += "unused"\nconst other = "${host}";`, pass: true },
      { name: "review standalone assignment after compound newline", text: `let relay = ""; relay += "unused"\nrelay = "${host}";`, pass: true },
      ...[host, origin, discovery].flatMap((value, index) => [
        { name: `review source array value ${index}`, text: `const relays = {origin:["${value}"]};`, pass: true },
        { name: `review source nested array value ${index}`, text: `const relays = {origin:[["${value}"]]};`, pass: true },
        { name: `review source multiline array value ${index}`, text: `const relays = {origin:\n["${value}"]};`, pass: true },
        { name: `review URI array-shaped payload ${index}`, text: `data:,{origin:["${value}"]}`, pass: false },
      ]),
      { name: "review standalone unbalanced comment", text: `const relay = /* " */ "${origin}";`, pass: true },
      { name: "review commented prefix type assertion", text: `const relay = "other." + (<string> /* comment */ "${host}");`, pass: false },
      { name: "review spaced prefix type assertion", text: `const relay = "other." + (<string> "${host}");`, pass: false },
      { name: "review Lua commented operator prefix", text: `local relay = "other." .. -- comment
 "${host}"`, pass: false },
      { name: "review Lua commented operator suffix", text: `local relay = "${host}" -- comment
 .. ".example.invalid"`, pass: false },
      { name: "review SQL commented operator prefix", text: `SELECT 'other.' || -- comment
 '${host}'`, pass: false },
      { name: "review Python commented operator prefix", text: `relay = ("other." + # comment
 "${host}")`, pass: false },
      { name: "review Python commented operator suffix", text: `relay = ("${host}" # comment
 + ".example.invalid")`, pass: false },
      { name: "review Python Unicode concat", text: `relay = "other." + u"${host}"`, pass: false },
      { name: "review shell brace expansion suffix", text: `relay="${origin}"{,/private}`, pass: false },
      { name: "review prefix type assertion", text: `const relay = "other." + (<string>"${host}");`, pass: false },
      ...[["PHP", ".", "$relay = ", '"'], ["Lua", "..", "local relay = ", '"'], ["SQL", "||", "SELECT ", "'"]].flatMap(([language, operator, prefix, quote]) => [
        { name: `review ${language} operator prefix`, text: `${prefix}${quote}other.${quote} ${operator} ${quote}${host}${quote}`, pass: false },
        { name: `review ${language} operator suffix`, text: `${prefix}${quote}${origin}${quote} ${operator} ${quote}/private${quote}`, pass: false },
      ]),
      { name: "review Python percent interpolation prefix", text: `relay = "other.%s" % "${host}"`, pass: false },
      { name: "review Python percent interpolation suffix", text: `relay = "%s/private" % "${origin}"`, pass: false },
      { name: "review union assertion host suffix", text: `const relay = ("${host}" as string | null) + ".example.invalid";`, pass: false },
      { name: "review union assertion origin suffix", text: `const relay = ("${origin}" as string | null) + "/private";`, pass: false },
      { name: "review intersection assertion suffix", text: `const relay = ("${host}" as string & {}) + ".example.invalid";`, pass: false },
      { name: "review standalone const assertion", text: `const relay = "${origin}" as const;`, pass: true },
      { name: "review standalone satisfies", text: `const relay = "${host}" satisfies string;`, pass: true },
      { name: "review standalone string assertion", text: `const relay = ("${host}" as string);`, pass: true },
      { name: "review Python f-string port", text: `relay = f'{"${origin}"}:443'`, pass: false },
      { name: "review Python f-string prefix", text: `relay = f'other.{"${host}"}'`, pass: false },
      { name: "review Python f-string suffix", text: `relay = f'{"${host}"}.example.invalid'`, pass: false },
      { name: "review Python raw f-string email", text: `relay = rf'fixture@{"${host}"}'`, pass: false },
      { name: "review Python single quoted Unicode", text: `relay = u'${host}'`, pass: false },
      { name: "review Python single quoted raw", text: `relay = r'${host}'`, pass: false },
      { name: "review Python single quoted f-string literal", text: `relay = f'${host}'`, pass: false },
      { name: "review Python Unicode prefix adjacency", text: `relay = "other." u"${host}"`, pass: false },
      { name: "review Python raw suffix adjacency", text: `relay = "${origin}" r"/private"`, pass: false },
      { name: "review Python Unicode standalone", text: `relay = u"${host}"`, pass: false },
      { name: "review Python raw standalone", text: `relay = r"${host}"`, pass: false },
      { name: "review shell escaped punctuation", text: `relay="${origin}"${String.fromCharCode(92)};private`, pass: false },
      { name: "review shell ANSI literal suffix", text: `relay="${origin}"$'/private'`, pass: false },
      { name: "review Python commented adjacency", text: `relay = ("other." # comment
 "${host}")`, pass: false },
      { name: "review C commented adjacency", text: `const char* relay = "other." /* comment */ "${host}";`, pass: false },
      { name: "review JSON approved property key", text: JSON.stringify({ [host]: "public" }), pass: true },
      { name: "review shell port suffix", text: `relay="${origin}":443`, pass: false },
      { name: "review shell NFKC suffix", text: `relay="${host}"．example.invalid`, pass: false },
      { name: "review shell line continuation suffix", text: `relay="${origin}"${String.fromCharCode(92)}
:443`, pass: false },
      { name: "review Python adjacent prefix", text: `relay = "other." "${host}"`, pass: false },
      { name: "review Python adjacent suffix", text: `relay = "${origin}" "/private"`, pass: false },
      { name: "review Python multiline adjacency", text: `relay = ("other."
 "${host}")`, pass: false },
      { name: "review Python standalone literal", text: `relay = "${host}"`, pass: true },
      { name: "review shell adjacent prefix", text: `relay="other.""${host}"`, pass: false },
      { name: "review shell adjacent suffix", text: `relay="${origin}""/private"`, pass: false },
      { name: "review shell bare suffix", text: `relay="${origin}"/private`, pass: false },
      { name: "review shell bare host suffix", text: `relay="${host}".example.invalid`, pass: false },
      { name: "review shell email prefix", text: `relay="fixture@"'${host}'`, pass: false },
      { name: "review shell standalone literal", text: `relay="${origin}"`, pass: true },
      { name: "review non-null concat suffix", text: `const relay = "${host}"! + ".example.invalid";`, pass: false },
      { name: "review parenthesized non-null concat", text: `const relay = ("${host}"!) + ".example.invalid";`, pass: false },
      { name: "review non-null interpolation", text: `const relay = ${tick}other.\${"${host}"!}${tick};`, pass: false },
      { name: "review asserted concat prefix", text: `const relay = ("other." as string) + "${host}";`, pass: false },
      { name: "review asserted concat suffix", text: `const relay = ("${host}" as string) + ".example.invalid";`, pass: false },
      { name: "review satisfies concat prefix", text: `const relay = ("fixture@" satisfies string) + "${host}";`, pass: false },
      { name: "review asserted interpolation prefix", text: `const relay = ${tick}other.\${"${host}" as string}${tick};`, pass: false },
      { name: "review asserted interpolation suffix", text: `const relay = ${tick}\${"${host}" as string}.example.invalid${tick};`, pass: false },
      { name: "review satisfies interpolation", text: `const relay = ${tick}fixture@\${"${host}" satisfies string}${tick};`, pass: false },
      { name: "review template literal", text: `const relay = ${tick}${origin}${tick};`, pass: true },
      { name: "review standalone interpolation", text: `const relay = ${tick}${interpolation(host)}${tick};`, pass: true },
      { name: "review bare URI punctuation", text: `${discovery};private`, pass: false },
      { name: "review prose apostrophes", text: `It's "${host}" and it's live.`, pass: true },
      { name: "review prose apostrophes single quote", text: `It's '${host}' and it's live.`, pass: true },
      { name: "review prose boundary", text: `Ready. ${host}`, pass: true },
      { name: "review metadata boundary", text: `Ready.\0${host}\0`, pass: false },
      { name: "review shell attached brace prefix", text: `relay={other.,}"${host}"`, pass: false },
      { name: "review shell quoted brace prefix", text: `relay={"other.",}"${host}"`, pass: false },
      { name: "review shell standalone brace argument", text: `printf %s {other.,} "${host}"`, pass: true },
      { name: "review newline URI subdelimiter suffix", text: `${origin}\n!private`, pass: false },
      { name: "review newline encoded URI suffix", text: `${origin}\n%21private`, pass: false },
      { name: "review standalone arrow callback container", text: `const relays = values.map(() => ({relay: "${host}"}));`, pass: true },
      { name: "review standalone arrow literal", text: `const relay = () => "${host}";`, pass: true },
      { name: "review Python repetition prefix", text: `relay = 2 * "${host}"`, pass: false },
      { name: "review Python repetition suffix", text: `relay = "${host}" * 2`, pass: false },
      { name: "review Python parenthesized repetition", text: `relay = ("${host}") * 2`, pass: false },
      { name: "review Python conditional repetition", text: `relay = ("${host}" if True else "unused") * 2`, pass: false },
      ...["&", "~", "^", "<>"].flatMap((operator) => [
        { name: `review literal operator prefix ${operator}`, text: `relay = "other." ${operator} "${host}"`, pass: false },
        { name: `review literal operator suffix ${operator}`, text: `relay = "${host}" ${operator} ".example.invalid"`, pass: false },
      ]),
      { name: "review Ruby literal prefix", text: `relay = "other." << "${host}"`, pass: false },
      { name: "review Ruby literal suffix", text: `relay = "${host}" << ".example.invalid"`, pass: false },
      { name: "review Ruby nested operand", text: `relay = "other." << ("unused"; "${host}")`, pass: false },
      { name: "review enclosing first conditional suffix", text: `const relay = (true ? "${host}" : "unused") + ".example.invalid";`, pass: false },
      { name: "review enclosing conditional URI suffix", text: `const relay = (true ? "${origin}" : "unused") + "/private";`, pass: false },
      { name: "review enclosing first comma suffix", text: `const relay = ("${host}", "unused") + ".example.invalid";`, pass: false },
      { name: "review enclosing nested conditional suffix", text: `const relay = ((true ? "${host}" : "unused")) + ".example.invalid";`, pass: false },
      { name: "review newline hyphen suffix", text: `${host}\n-private`, pass: false },
      { name: "review newline underscore suffix", text: `${host}\n_private`, pass: false },
      { name: "review newline underscore prefix", text: `other_\n${host}`, pass: false },
      { name: "review following Markdown list", text: `${host}\n- List item`, pass: true },
      { name: "review enclosing comma operand", text: `const relay = "other." + ("unused", "${host}");`, pass: false },
      { name: "review enclosing ternary operand", text: `const relay = "other." + (true ? "unused" : "${host}");`, pass: false },
      { name: "review enclosing nested operand", text: `const relay = "other." + (("unused", ("${host}")));`, pass: false },
      { name: "review standalone comma operand", text: `const relay = ("unused", "${host}");`, pass: true },
      { name: "review newline URI query prefix", text: `https://example.invalid/?target=\n${host}`, pass: false },
      { name: "review newline URI punctuation suffix", text: `${origin}\n;private`, pass: false },
      { name: "review newline host label prefix", text: `other-\n${host}`, pass: false },
      { name: "review standalone Markdown list", text: `-\n${host}`, pass: true },
      { name: "review newline prefix", text: `other.\n${host}`, pass: false },
      { name: "review newline suffix", text: `${host}\n.example.invalid`, pass: false },
      { name: "review newline email", text: `fixture@\n${host}`, pass: false },
      ...[["tab", "\t"], ["line separator", "\u2028 "], ["paragraph separator", "\u2029 "],
        ["percent tab", "%09 "], ["entity tab", "&#9; "]].flatMap(([name, separator]) => [
        { name: `review whitespace email ${name}`, text: `fixture@${separator}${host}`, pass: false },
        { name: `review whitespace host prefix ${name}`, text: `other.${separator}${host}`, pass: false },
        { name: `review whitespace host suffix ${name}`, text: `${host} ${separator}.example.invalid`, pass: false },
      ]),
      ...["\n", "\t"].flatMap((separator, index) => ["--", "__", "%2d%2d", "&#45;&#45;"].flatMap((run, runIndex) => [
        { name: `review whitespace repeated prefix ${index} ${runIndex}`, text: `private${run}${separator}${host}`, pass: false },
        { name: `review whitespace repeated suffix ${index} ${runIndex}`, text: `${host}${separator}${run}private`, pass: false },
      ])),
      { name: "review whitespace standalone horizontal rule", text: `${host}\n---`, pass: true },
      { name: "review concatenated prefix", text: `const relay = "other." + "${host}";`, pass: false },
      { name: "review call operand String prefix", text: `const relay = "other." + String("${host}");`, pass: false },
      { name: "review call operand arrow prefix", text: `const relay = "other." + ((x)=>x)("${host}");`, pass: false },
      { name: "review call operand nested prefix", text: `const relay = "other." + String(String("${host}"));`, pass: false },
      { name: "review call operand method prefix", text: `const relay = "other." + helpers.identity("${host}");`, pass: false },
      { name: "review call operand comment prefix", text: `const relay = "other." + String /* comment */ ("${host}");`, pass: false },
      { name: "review call operand String suffix", text: `const relay = String("${host}") + ".example.invalid";`, pass: false },
      { name: "review call operand arrow suffix", text: `const relay = ((x)=>x)("${host}") + ".example.invalid";`, pass: false },
      { name: "review call operand concat method", text: `const relay = "other.".concat("${host}");`, pass: false },
      { name: "review call operand returned literal suffix", text: `const relay = (() => "${host}")() + ".example.invalid";`, pass: false },
      { name: "review call operand shell substitution prefix", text: `relay=other.$(printf %s "${host}")`, pass: false },
      { name: "review call operand indexed array suffix", text: `const relay = ["${host}"][0] + ".example.invalid";`, pass: false },
      { name: "review call operand indexed tuple suffix", text: `relay = ("${host}",)[0] + ".example.invalid"`, pass: false },
      { name: "review call operand indexed literal method", text: `const relay = ("${host}")["concat"](".example.invalid");`, pass: false },
      { name: "review call operand standalone typed call", text: `const relay = identity<string>("${host}");`, pass: false },
      { name: "review call operand standalone typed collection", text: `const relays = new Set<string>(["${host}"]);`, pass: false },
      { name: "review call operand attached typed call", text: `const relay = "other." + identity<string>("${host}");`, pass: false },
      { name: "review call operand Ruby prefix", text: `relay = "other." << String("${host}")`, pass: false },
      { name: "review call operand private method prefix", text: `class Relay {\n#identity(x){return x;}\nmake(){return "other." + this.#identity("${host}");}}`, pass: false },
      { name: "review call operand private method body", text: `class Relay {\n#make(){return "other." + String("${host}");}\nmake(){return this.#make();}}`, pass: false },
      { name: "review call operand spaced private method", text: `class Relay {\n#identity(x){return x;}\nmake(){return "other." + this. #identity("${host}");}}`, pass: false },
      { name: "review call operand standalone private method", text: `class Relay {\n#identity(x){return x;}\nmake(){return this.#identity("${host}");}}`, pass: false },
      { name: "review call operand here-doc prefix", text: `relay=other.$(cat <<EOF\n${host}\nEOF\n)`, pass: false },
      { name: "review call operand here-doc suffix", text: `relay=$(cat <<EOF\n${host}\nEOF\n).example.invalid`, pass: false },
      { name: "review call operand optional receiver method", text: `const relay = ("${host}")?.concat(".example.invalid");`, pass: false },
      { name: "review call operand optional indexed suffix", text: `const relay = ["${host}"]?.[0] + ".example.invalid";`, pass: false },
      { name: "review call operand optional literal callee", text: `const relay = "other."?.concat("${host}");`, pass: false },
      { name: "review call operand optional call prefix", text: `const relay = "other." + String?.("${host}");`, pass: false },
      { name: "review call operand optional member prefix", text: `const relay = "other." + helpers?.identity("${host}");`, pass: false },
      { name: "review call operand standalone optional call", text: `const relay = String?.("${host}");`, pass: true },
      { name: "review call operand standalone optional member", text: `const relay = helpers?.identity("${host}");`, pass: true },
      { name: "review call operand standalone optional index", text: `const relay = ["${host}"]?.[0];`, pass: false },
      { name: "review concatenated suffix", text: `const relay = '${host}' + '.example.invalid';`, pass: false },
      { name: "review concatenated email", text: `const relay = "fixture@" +\n "${host}";`, pass: false },
      { name: "review concatenated origin", text: `const relay = "${origin}" + ":443";`, pass: false },
      ...[["FF", 12], ["VT", 11], ["LS", 0x2028], ["PS", 0x2029]].flatMap(([name, code]) => [
        { name: `review concat whitespace prefix ${name}`, text: `const relay = "other." +${String.fromCharCode(Number(code))}"${host}";`, pass: false },
        { name: `review concat whitespace suffix ${name}`, text: `const relay = "${host}"${String.fromCharCode(Number(code))}+ ".example.invalid";`, pass: false },
      ]),
      ...[0x2028, 0x2029].map((code) => ({
        name: `review line comment terminator ${code}`,
        text: `const relay = "other." // comment${String.fromCharCode(code)}+ "${host}";`, pass: false,
      })),
      { name: "review string line continuation", text: `const relay = "other.${String.fromCharCode(92)}\n" + "${host}";`, pass: false },
      { name: "review commented prefix", text: `const relay = "other." /* comment */ + "${host}";`, pass: false },
      { name: "review parenthesized prefix", text: `const relay = ("other.") + ("${host}");`, pass: false },
      { name: "review commented suffix", text: `const relay = "${host}" + /* comment */ ".example.invalid";`, pass: false },
      { name: "review parenthesized suffix", text: `const relay = ("${host}") + (".example.invalid");`, pass: false },
      { name: "review line-commented email", text: `const relay = "fixture@" // comment\n + "${host}";`, pass: false },
      { name: "review JSON unicode email", text: `{"relay":"${unicode(["fixture", domain].join("@"))}"}`, pass: false },
      { name: "review JSON unicode subdomain", text: `{"relay":"${unicode(`other.${domain}`)}"}`, pass: false },
      { name: "review JSON escaped dot", text: JSON.stringify({ relay: domain }).replace(".", "\\u002e"), pass: false },
      { name: "review JSON escaped letter", text: JSON.stringify({ relay: domain }).replace(domain[0], unicode(domain[0])), pass: false },
      { name: "review JSON escaped email", text: JSON.stringify({ relay: unicode(["fixture", domain].join("@")) }), pass: false },
      { name: "review JSON escaped subdomain", text: JSON.stringify({ relay: unicode(`other.${domain}`) }), pass: false },
      { name: "review JSON escaped host", text: `{"relay":"${unicode(host)}"}`, pass: false },
      { name: "review JSON escaped origin", text: `{"relay":"${unicode(origin)}"}`, pass: false },
      { name: "review JSON escaped discovery", text: `{"relay":"${unicode(discovery)}"}`, pass: false },
      { name: "review JSON escaped prefix", text: `{"relay":"other\\u002e${host}"}`, pass: false },
      { name: "review JSON escaped suffix", text: `{"relay":"${host}\\u002eexample.invalid"}`, pass: false },
      { name: "bare domain", text: domain, pass: false },
      { name: "base-domain email", text: ["fixture", domain].join("@"), pass: false },
      { name: "approved-host email", text: ["fixture", host].join("@"), pass: false },
      { name: "other subdomain", text: `other.${domain}`, pass: false },
      { name: "nested subdomain", text: `other.${host}`, pass: false },
      { name: "host prefix", text: `other${host}`, pass: false },
      { name: "host suffix", text: `${host}other`, pass: false },
      { name: "domain suffix", text: `${origin}.example.invalid`, pass: false },
      { name: "userinfo", text: `${origin}@example.invalid`, pass: false },
      { name: "HTTP", text: origin.replace("https:", "http:"), pass: false },
      { name: "port", text: `${origin}:443`, pass: false },
      { name: "other path", text: `${origin}/private`, pass: false },
      { name: "discovery suffix", text: `${discovery}/private`, pass: false },
      { name: "query", text: `${origin}?private=1`, pass: false },
      { name: "fragment", text: `${origin}#private`, pass: false },
      { name: "percent host", text: percent(host), pass: false },
      { name: "entity host", text: entities(host), pass: false },
      { name: "NFKC host", text: fullWidth(host), pass: false },
      { name: "percent domain", text: percent(domain), pass: false },
      { name: "entity domain", text: entities(domain), pass: false },
      { name: "NFKC domain", text: fullWidth(domain), pass: false },
      { name: "encoded email boundary", text: `fixture%40${host}`, pass: false },
      { name: "entity subdomain boundary", text: `other&#46;${host}`, pass: false },
      { name: "NFKC suffix boundary", text: `${origin}．example.invalid`, pass: false },
      { name: "invisible subdomain boundary", text: `other.\u200b${host}`, pass: false },
      { name: "Markdown-split host", text: host.replace(".", "**.**"), pass: false },
      { name: "Markdown prefix boundary", text: `other.\`${host}\``, pass: false },
      { name: "Markdown suffix boundary", text: `\`${host}\`.example.invalid`, pass: false },
      { name: "Markdown scheme boundary", text: `https://\`${host}\``, pass: false },
      { name: "Markdown label boundary", text: `other.[${host}](https://example.invalid)`, pass: false },
      { name: "mixed-case host", text: host.toUpperCase(), pass: false },
      { name: "approved and private together", text: `${origin}\n${domain}`, pass: false },
      { name: "marker collision", text: `${String.fromCharCode(0xe000)}\n${origin}`, pass: false },
      { name: "encoded marker collision", text: `${["EE", "80", "80"].map((byte) => `%${byte}`).join("")}\n${origin}`, pass: false },
      { name: "entity marker collision", text: `${["&#", "57344", ";"].join("")}\n${origin}`, pass: false },
    ];
    const sources = ["committed catalog", "compact fingerprint", "exact fingerprint", "compact env", "exact env", "compact file", "exact file", "plain env", "plain file"];
    function configuration(directory: string, source: string): Record<string, string> {
      const environment: Record<string, string> = {
        LLV_PRIVACY_KNOWN_VALUES: "", LLV_PRIVACY_KNOWN_VALUES_FILE: "",
        LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: "", LLV_PRIVACY_KNOWN_VALUES_FORMAT: "plain",
      };
      if (source === "committed catalog") {
        environment.LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE = join(import.meta.dir, "privacy-known-value-fingerprints.json");
      } else {
        const entry = { value: domain, exactOnly: source.startsWith("exact") };
        const path = join(directory, ".git", "known.json");
        if (source.endsWith("fingerprint")) {
          writeFileSync(path, JSON.stringify({ schemaVersion: 1, normalization: "nfkc-lower-alnum-v1",
            fingerprints: [knownValueFingerprint(entry)] }));
          environment.LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE = path;
        } else {
          const serialized = source.startsWith("plain") ? domain : JSON.stringify(entry);
          environment.LLV_PRIVACY_KNOWN_VALUES_FORMAT = source.startsWith("plain") ? "plain" : "jsonl";
          if (source.endsWith("file")) {
            writeFileSync(path, serialized);
            environment.LLV_PRIVACY_KNOWN_VALUES_FILE = path;
          } else environment.LLV_PRIVACY_KNOWN_VALUES = serialized;
        }
      }
      return environment;
    }
    test.concurrent("tagged constructors and default exports fail the real CLI with the committed catalog", async () => {
      const directory = mkdtempSync(join(tmpdir(), "llv-privacy-public-"));
      temporaryDirectories.push(directory);
      const paths = [host, origin, discovery].flatMap((value, form) => [
        `function f(parts) { return class { endpoint = parts[0] + "/private"; }; }\nnew /*c*/ f /*c*/ ${tick}${value}${tick};`,
        `function f(parts) { return parts[0] + "/private"; }\nexport default f /*c*/ ${tick}${value}${tick};`,
      ].map((contents, kind) => {
        const path = join(directory, `endpoint-${form}-${kind}.js`);
        // Parse the actual JavaScript; the regression must represent a valid
        // executable transformation rather than an arbitrary malformed token.
        expect(new Bun.Transpiler({ loader: "js" }).transformSync(contents).length).toBeGreaterThan(0);
        writeFileSync(path, contents);
        return path;
      }));
      const result = await runGateArguments(["--require-known-values", "--paths", ...paths], {
        LLV_PRIVACY_KNOWN_VALUES: "", LLV_PRIVACY_KNOWN_VALUES_FILE: "",
        LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: join(import.meta.dir, "privacy-known-value-fingerprints.json"),
      });
      expect(result.exitCode).toBe(1);
      expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\nknown_value: 6\n");
      expect(result.stderr.toString()).toBe("");
    }, 15000);
    // Keep the 8x growth probe and every adversarial shape/source. Repeating
    // the former stress-size inputs at every sample dominated the trusted
    // 130-second suite budget. The CPU growth limit and sample count stay fixed.
    const boundedCases = [
      { name: "unclosed block comments", text: (n: number) => `${"/* ".repeat(n * 3_200)} ${host}`, pass: false },
      ...[["templates", 96], ["double quotes", 34], ["single quotes", 39]].map(([name, quote]) => ({
        name: `unclosed ${name}`, text: (n: number) => String.fromCharCode(Number(quote))
          + String.fromCharCode(92, Number(quote)).repeat(n * 3_200) + ` ${host}`, pass: false,
      })),
      ...["/private", "", ";"].map((suffix, index) => ({ name: `nested closing delimiters ${index}`,
        text: (n: number) => "(".repeat(n * 3_200) + `"${host}"` + ")".repeat(n * 3_200) + suffix, pass: false })),
      { name: "unclosed regex classes", text: (n: number) => `${"/[".repeat(n * 1_600)} "${host}"`, pass: false },
      { name: "long identifiers", text: (n: number) => `${"a".repeat(n * 3_200)},"${host}"`, pass: true },
      { name: "repeated declarations", text: (n: number) => `${"const a: ".repeat(n * 480)}"${host}"`, pass: true },
      { name: "long template identifiers", text: (n: number) => `export default ${"a".repeat(n * 3_200)} /*c*/ ${tick}${host}${tick}`, pass: false },
      { name: "long prose whitespace", text: (n: number) => " ".repeat(n * 3_200) + host, pass: true },
      { name: "large unquoted tokens", text: (n: number) => `(${host})`.repeat(n * 64), pass: false },
      { name: "large chained calls", text: (n: number) => `relay${`("${host}")`.repeat(n * 1_600)};`, pass: false },
      { name: "large quoted JSON", text: (n: number) => JSON.stringify(Array(n * 160).fill(host)), pass: true },
    ];
    for (const specimen of boundedCases) test.concurrent(`${specimen.name}: all sources stay bounded`, async () => {
      // Every case owns its result and child. The shared child cap permits
      // independent CPU probes to overlap without charging peer CPU time.
      // Cancellation cannot cache a failed batch for the remaining specimens.
      const directory = mkdtempSync(join(tmpdir(), "llv-privacy-public-"));
      temporaryDirectories.push(directory);
      const batches = sources.map((source, index) => {
        const root = join(directory, `source-${index}`);
        mkdirSync(join(root, ".git"), { recursive: true });
        return { source, environment: configuration(root, source) };
      });
      const result = await runPrivacyTestProcess({
        cmd: [process.execPath, "--eval", `
          const { measurePrivacyWork } = await import(${JSON.stringify(join(import.meta.dir, "privacy-work-bound.ts"))});
          const request = JSON.parse(await Bun.stdin.text());
          if (request.stall) { setInterval(() => {}, 1000); await new Promise(() => {}); }
          const scanners = [];
          const results = request.batches.map(batch => ({ source: batch.source, small: [], large: [] }));
          for (const [index, batch] of request.batches.entries()) {
            Object.assign(process.env, batch.environment);
            scanners.push(await import(request.gate + "?bounded=" + index));
          }
          const publication = request.directory + "/bounded.ts";
          for (let sample = 0; sample < 4; sample++) {
            for (const [size, text] of request.texts.entries()) {
              if (sample === 0 && size === 1) continue;
              // Fresh bytes per pair keep preparation cold for the first
              // source and shared for the following sources, at both sizes.
              // A small warm-up primes runtime code; retain three CPU pairs.
              const contents = text + "\\n" + " ".repeat(sample + 1);
              require("node:fs").writeFileSync(publication, contents);
              for (const [index, batch] of request.batches.entries()) {
                Object.assign(process.env, batch.environment);
                const scanner = scanners[index];
                const measurement = measurePrivacyWork(() => {
                  let findings;
                  const scans = request.quadratic ? (size === 0 ? 1 : 8) : 1;
                  for (let i = 0; i < scans; i++) {
                    // Disjoint suffix ranges across samples keep all induced scans
                    // fresh. Overlapping ranges would turn later pairs into cache hits.
                    if (request.quadratic) require("node:fs").writeFileSync(publication, contents + " ".repeat(sample * 8 + i + 1));
                    findings = scanner.inspectPaths([publication], false, true);
                  }
                  return { findings: [...findings.keys()], report: scanner.formatPrivacyReport(findings) };
                });
                if (sample > 0) results[index][size === 0 ? "small" : "large"].push(measurement);
              }
            }
          }
          process.stdout.write(JSON.stringify(results));
        `],
        stdin: Buffer.from(JSON.stringify({ gate, directory, batches, texts: [specimen.text(1), specimen.text(8)],
          quadratic: process.env.LLV_PRIVACY_TEST_QUADRATIC === "1",
          stall: process.env.LLV_PRIVACY_TEST_STALL_CASE === specimen.name })), stdout: "pipe", stderr: "pipe",
      }, {
        timeoutMs: process.env.LLV_PRIVACY_TEST_STALL_CASE === specimen.name ? 100 : 600_000,
        cpuBudgetMs: 120_000,
      }); // Linux CPU cancellation ignores descheduling; scaling determines bounded work.
      expect(result.exitCode, `${specimen.name} (${result.stoppedBy ?? "exit"}): ${result.stderr}`).toBe(0);
      expect(result.stderr.toString()).toBe("");
      const results = JSON.parse(result.stdout.toString()) as Array<{
        source: string; small: Array<{ cpu: number; value: { findings: string[]; report: string } }>;
        large: Array<{ cpu: number; value: { findings: string[]; report: string } }>;
      }>;
      expect(results.map((entry) => entry.source)).toEqual(sources);
      for (const entry of results) {
        if (process.env.LLV_PRIVACY_TEST_TIMINGS === "1") console.error("privacy work " + JSON.stringify({
          case: specimen.name, source: entry.source, small: entry.small.map(sample => sample.cpu), large: entry.large.map(sample => sample.cpu),
        }));
        assertPrivacyWorkBound(entry.small.map(sample => sample.cpu), entry.large.map(sample => sample.cpu), entry.source);
        for (const { value } of [...entry.small, ...entry.large]) {
          expect(value.findings.length === 0, entry.source).toBe(specimen.pass);
          expect(value.findings.includes("known_value"), entry.source).toBe(!specimen.pass);
          expect(value.report).not.toContain(domain);
        }
      }
    }, 660_000);
    // Read each immutable corpus across all configurations before moving to
    // the next channel. This keeps the production preparation cache useful
    // without sharing configuration-specific verdicts. Every scanner still
    // inspects every file and reads both real Git histories independently.
    let relayBatches: ReturnType<typeof prepareRelayBatches> | undefined;
    async function prepareRelayBatches() {
      const environmentKeys = ["LLV_PRIVACY_KNOWN_VALUES", "LLV_PRIVACY_KNOWN_VALUES_FILE",
        "LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE", "LLV_PRIVACY_KNOWN_VALUES_FORMAT"];
      const saved = Object.fromEntries(environmentKeys.map((key) => [key, process.env[key]]));
      try {
        const batches = [];
        for (const source of sources) {
          const directory = mkdtempSync(join(tmpdir(), "llv-privacy-public-"));
          temporaryDirectories.push(directory);
          mkdirSync(join(directory, ".git"));
          const environment = configuration(directory, source);
          Object.assign(process.env, environment);
          const modulePath = `${gate}?relay-source=${encodeURIComponent(source)}`;
          const scanner: typeof import("./privacy-publication-gate") = await import(modulePath);
          const publications = cases.map((specimen, index) => {
            const extension = specimen.name.includes("JSON") ? ".json" : specimen.name.includes("shell") ? ".sh" : specimen.name.includes("Python") ? ".py" : specimen.name === "test code" ? ".test.ts" : ".ts";
            const filename = `case-${index}${extension}`;
            const path = join(directory, filename);
            writeFileSync(path, specimen.text);
            return { path, digest: createHash("sha256").update(filename).digest("hex") };
          });
          const identityCases = cases.filter((c) => ["host", "origin", "discovery", "other subdomain", "base-domain email",
          "review shell bare prefix", "review shell bare suffix", "review shell port suffix"].includes(c.name)
          || c.name.startsWith("review tagged template")
          || c.name.startsWith("review returned call tagged suffix")
          || c.name.startsWith("review Unicode zero-width shell")
          || c.name.startsWith("review Unicode NFKC shell")
          || c.name.startsWith("raw quoted wrapper suffix")
          || c.name.startsWith("raw bare ")
          || c.name.startsWith("raw entity comment ")
          || c.name.startsWith("raw entity quoted comment ")
          || c.name.startsWith("raw Unicode trivia ")
          || c.name.startsWith("raw template group ")
          || c.name.startsWith("raw encoded ")
          || (c.name.startsWith("raw comment ") && !c.text.includes("\n"))
          || (c.name.startsWith("raw trivia ") && !(c.pass && c.text.includes("\n")))
          || /^(?:raw (?:call|index|nested call|multi argument call) (?:prefix|suffix)|raw standalone (?:call|index))/.test(c.name));
          const commitCases = cases.filter((c) => !c.text.includes("\0") && (["host", "origin", "discovery", "bare domain", "base-domain email", "percent host", "quoted code", "test code", "JSON"].includes(c.name) || ((c.name.startsWith("review ") || c.name.startsWith("raw ")) && c.name !== "review metadata boundary")));
          const histories = [];
          for (const [channel, specimens] of [["identity", identityCases], ["commit", commitCases]] as const) {
            const repository = join(directory, channel);
            mkdirSync(repository);
            await runGit(repository, ["init", "--quiet"]);
            // fast-import preserves git's recorded identity/message behavior
            // without initializing and committing a new repository per case.
            const records = [{ name: "base", text: "base", pass: true }, ...specimens];
            const stream = records.map((specimen, index) => {
              const name = channel === "identity" && index > 0 ? specimen.text.replace(/[\n<>]/g, "").replace(/^[\x09-\x0d ]+|[\x09-\x0d ]+$/g, "") : "Fixture Tool";
              const message = channel === "commit" ? specimen.text + "\n" : "fixture\n";
              return `commit refs/heads/matrix\nmark :${index + 1}\ncommitter ${name} <noreply@example.invalid> ${index + 1} +0000\ndata ${Buffer.byteLength(message)}\n${message}\n`;
            }).join("");
            const imported = Bun.spawnSync(["git", "fast-import", "--quiet", "--export-marks=.git/marks"], { cwd: repository, stdin: Buffer.from(stream), stdout: "pipe", stderr: "pipe" });
            await runGit(repository, ["symbolic-ref", "HEAD", "refs/heads/matrix"]);
            const hashes = readFileSync(join(repository, ".git/marks"), "utf8").trim().split("\n").map((line) => line.split(" ")[1]);
            histories.push({ channel, specimens, repository, imported, hashes });
          }
          batches.push({ source, directory, environment, scanner, publications, histories,
            fileNotices: [] as string[], fileFindings: new Map<import("./privacy-publication-gate").FindingClass, number>(),
            reviews: [] as Array<{ channel: "identity" | "commit"; specimens: typeof cases;
              imported: { exitCode: number; stderr: Buffer }; hashes: string[]; notices: string[];
              findings: Map<import("./privacy-publication-gate").FindingClass, number> }> });
        }
        for (const batch of batches) {
          Object.assign(process.env, batch.environment);
          batch.fileFindings = batch.scanner.inspectPaths(batch.publications.map((publication) => publication.path),
            false, true, batch.directory, undefined, batch.fileNotices);
        }
        for (const channel of ["identity", "commit"] as const) {
          for (const batch of batches) {
            Object.assign(process.env, batch.environment);
            const history = batch.histories.find((history) => history.channel === channel)!;
            const notices: string[] = [];
            const findings = channel === "identity"
              ? (() => { const result = batch.scanner.mergeBoundaryReview(history.repository, history.hashes[0]); notices.push(...result.notices); return result.findings; })()
              : batch.scanner.commitMessageFindings(history.repository, history.hashes[0], notices);
            batch.reviews.push({ ...history, notices, findings });
          }
        }
        return batches;
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
      }
    }
    for (const source of sources) {
      test.serial(`${source}: file, commit and merge-identity batches assert every specimen`, async () => {
        const batches = await (relayBatches ??= prepareRelayBatches());
        const { directory, environment, scanner, publications, fileNotices, fileFindings, reviews } = batches.find((batch) => batch.source === source)!;
        const saved = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
        try {
          Object.assign(process.env, environment);
          // Inspect the complete source bytes once per source configuration.
          // File/line attribution has dedicated CLI regressions elsewhere.
          const sourceFindings = scanner.inspectPaths([gate, import.meta.path], false, true, directory);
          expect(scanner.formatPrivacyReport(sourceFindings)).toBe("PRIVACY GATE: PASS\n");
          const credentialPath = join(directory, "credential.ts");
          writeFileSync(credentialPath, `password="${origin}"`);
          expect(scanner.formatPrivacyReport(scanner.inspectPaths([credentialPath], false, true)))
            .toBe("PRIVACY GATE: FAIL\ncredential: 1\n");
          for (const specimen of cases.filter((c) => ["host", "origin", "discovery", "other subdomain", "percent host"].includes(c.name))) {
            const publication = join(directory, "publication.png");
            writeFileSync(publication, pngWithMetadata(specimen.text));
            const findings = scanner.inspectPaths([publication], false, false);
            expect(findings.has("known_value"), specimen.name).toBe(true);
            expect(findings.has("provenance_missing")).toBe(true);
            expect(scanner.formatPrivacyReport(findings)).not.toContain(domain);
          }
          const attributed = new Set(fileNotices.map((notice) => `${notice.split(" ")[0].split(":")[1]} ${notice.split(" ")[1]}`));
          // Configuration/path failures cannot silently escape case mapping.
          expect([...fileFindings.values()].reduce((sum, count) => sum + count, 0)).toBe(attributed.size);
          const reportedFiles = new Set(fileNotices.map((notice) => notice.split(" ")[0].split(":")[1]));
          const knownFiles = new Set(fileNotices.filter((notice) => notice.endsWith(" known_value")).map((notice) => notice.split(" ")[0].split(":")[1]));
          const fileReport = scanner.formatPrivacyReport(fileFindings, fileNotices);
          expect(fileReport).not.toContain(domain);
          const caseNotices = new Map<string, string[]>();
          for (const notice of fileNotices) {
            const digest = notice.split(" ")[0].split(":")[1];
            const notices = caseNotices.get(digest) ?? [];
            notices.push(notice);
            caseNotices.set(digest, notices);
          }
          for (const [index, specimen] of cases.entries()) {
            const digest = publications[index].digest;
            expect(reportedFiles.has(digest), specimen.name).toBe(!specimen.pass);
            expect(knownFiles.has(digest), specimen.name).toBe(!specimen.pass);
            expect((caseNotices.get(digest) ?? []).join("\n")).not.toContain(domain);
          }
          for (const { channel, specimens, imported, hashes, notices, findings } of reviews) {
            expect(imported.exitCode, imported.stderr.toString()).toBe(0);
            expect(findings.has("inspection_error")).toBe(false);
            const reported = new Set(notices.map((notice) => notice.split(" ")[1]));
            const known = new Set(notices.filter((notice) => notice.includes("known_value")).map((notice) => notice.split(" ")[1]));
            for (const [index, specimen] of specimens.entries()) {
              const hash = hashes[index + 1].slice(0, 12);
              expect(reported.has(hash), `${channel}: ${specimen.name}`).toBe(!specimen.pass);
              expect(known.has(hash), `${channel}: ${specimen.name}`).toBe(!specimen.pass);
            }
            expect(scanner.formatPrivacyReport(findings, notices)).not.toContain(domain);
          }
        } finally {
          for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
          }
        }
      }, 60_000);
    }
  });

  describe("exactOnly known values", () => {
    const words = ["fresh", "water"];
    const value = words.join("");
    const fullWidth = (text: string) => [...text].map((character) =>
      String.fromCharCode(character.charCodeAt(0) + 0xfee0)).join("");
    const spellings = [
      { name: "space", text: words.join(" "), contiguous: false },
      { name: "hyphen", text: words.join("-"), contiguous: false },
      { name: "underscore", text: words.join("_"), contiguous: false },
      { name: "decoded space", text: words.join("%20"), contiguous: false },
      { name: "entity space", text: words.join("&Tab;"), contiguous: false },
      { name: "plain text", text: value, contiguous: true },
      { name: "URL", text: `https://example.invalid/${value}`, contiguous: true },
      { name: "path", text: `/workspace/${value}/file`, contiguous: true },
      { name: "mailbox", text: `${value}@example.invalid`, contiguous: true },
      { name: "handle", text: `@${value}`, contiguous: true },
      { name: "identifier", text: `prefix${value}suffix`, contiguous: true },
      { name: "HTML attribute", text: `<a href="https://example.invalid/${value}">label</a>`, contiguous: true },
      { name: "mixed case", text: words.map((word) => word[0].toUpperCase() + word.slice(1)).join(""), contiguous: true },
      { name: "NFKC", text: fullWidth(value), contiguous: true },
      { name: "percent decoded", text: [...value].map((c) => `%${c.charCodeAt(0).toString(16)}`).join(""), contiguous: true },
      { name: "entity decoded", text: [...value].map((c) => `&#${c.charCodeAt(0)};`).join(""), contiguous: true },
    ];

    test("the committed catalog distinguishes open-source prose from its configured value", async () => {
      const directory = mkdtempSync(join(tmpdir(), "llv-privacy-open-source-"));
      temporaryDirectories.push(directory);
      const publication = "publication.md";
      const catalog = join(import.meta.dir, "privacy-known-value-fingerprints.json");
      const environment = {
        LLV_PRIVACY_KNOWN_VALUES: "",
        LLV_PRIVACY_KNOWN_VALUES_FILE: "",
        LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: catalog,
      };
      await runGit(directory, ["init", "--quiet"]);
      await runGit(directory, ["config", "user.name", "Fixture Tool"]);
      await runGit(directory, ["config", "user.email", "noreply@example.invalid"]);
      await runGit(directory, ["commit", "--quiet", "--allow-empty", "-m", "base"]);
      writeFileSync(join(directory, publication), "Free and open source. Free and open-source.\n");
      await runGit(directory, ["add", publication]);
      await runGit(directory, ["commit", "--quiet", "-m", "Describe free and open source and open-source software"]);

      const proseFile = await runGateArguments(["--repository", directory, "--paths", publication], environment, directory);
      expect(proseFile.exitCode, proseFile.stdout.toString()).toBe(0);
      const proseCommit = await runGateArguments(["--base", "HEAD~1", "--check-commits"], environment, directory);
      expect(proseCommit.exitCode, proseCommit.stdout.toString()).toBe(0);

      writeFileSync(join(directory, publication), `${["open", "source"].join("")}\n`);
      const configuredValue = await runGateArguments(["--repository", directory, "--paths", publication], environment, directory);
      expect(configuredValue.exitCode).toBe(1);
      expect(configuredValue.stdout.toString()).toContain("known_value: 1\n");
    }, 15000);

    for (const source of ["fingerprint", "raw file", "environment"] as const) {
      for (const exactOnly of [true, false]) {
        for (const spelling of spellings) {
          test.concurrent(`${source} exactOnly=${exactOnly} ${spelling.name}`, async () => {
            const directory = mkdtempSync(join(tmpdir(), "llv-privacy-exact-"));
            temporaryDirectories.push(directory);
            const publication = join(directory, "publication.md");
            const configuration = join(directory, "known.json");
            writeFileSync(publication, spelling.text);
            const entry = { value, ...(exactOnly ? { exactOnly: true } : {}) };
            const environment: Record<string, string> = {
              LLV_PRIVACY_KNOWN_VALUES: "",
              LLV_PRIVACY_KNOWN_VALUES_FILE: "",
              LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: "",
            };
            if (source === "fingerprint") {
              writeFileSync(configuration, JSON.stringify({
                schemaVersion: 1, normalization: "nfkc-lower-alnum-v1",
                fingerprints: [{ length: value.length, sha256: createHash("sha256").update(value).digest("hex"),
                  ...(exactOnly ? { exactOnly: true } : {}) }],
              }));
              environment.LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE = configuration;
            } else {
              const input = exactOnly ? JSON.stringify(entry) : value;
              environment.LLV_PRIVACY_KNOWN_VALUES_FORMAT = exactOnly ? "jsonl" : "plain";
              if (source === "raw file") {
                writeFileSync(configuration, input);
                environment.LLV_PRIVACY_KNOWN_VALUES_FILE = configuration;
              } else environment.LLV_PRIVACY_KNOWN_VALUES = input;
            }
            const result = await runGate([publication], environment);
            expect(result.exitCode).toBe(!exactOnly || spelling.contiguous ? 1 : 0);
            expect(result.stdout.toString().includes("known_value:")).toBe(!exactOnly || spelling.contiguous);
            expect(result.stdout.toString()).not.toContain(value);
            expect(result.stderr.toString()).toBe("");
          }, 15000);
        }
      }
    }

    for (const exactOnly of [true, false]) {
      for (const contiguous of [true, false]) {
        test.concurrent(`commit exactOnly=${exactOnly} contiguous=${contiguous}`, async () => {
          const directory = mkdtempSync(join(tmpdir(), "llv-privacy-exact-"));
          temporaryDirectories.push(directory);
          await runGit(directory, ["init", "--quiet"]);
          await runGit(directory, ["config", "user.name", "Fixture Tool"]);
          await runGit(directory, ["config", "user.email", "noreply@example.invalid"]);
          await runGit(directory, ["commit", "--allow-empty", "-m", "base"]);
          await runGit(directory, ["commit", "--allow-empty", "-m", contiguous ? value : words.join(" ")]);
          const configuration = join(directory, ".git", "known.json");
          writeFileSync(configuration, JSON.stringify({ schemaVersion: 1, normalization: "nfkc-lower-alnum-v1",
            fingerprints: [{ length: value.length, sha256: createHash("sha256").update(value).digest("hex"),
              ...(exactOnly ? { exactOnly: true } : {}) }] }));
          const result = await runGateArguments(["--base", "HEAD~1", "--check-commits"], {
            LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: configuration,
          }, directory);
          expect(result.exitCode).toBe(!exactOnly || contiguous ? 1 : 0);
          expect(result.stdout.toString().includes("known_value:")).toBe(!exactOnly || contiguous);
          expect(result.stderr.toString()).toBe("");
        }, 15000);
      }
    }

    for (const policy of ["true", null, 1]) {
      test.concurrent(`rejects malformed exactOnly policy ${JSON.stringify(policy)}`, async () => {
        const directory = mkdtempSync(join(tmpdir(), "llv-privacy-exact-"));
        temporaryDirectories.push(directory);
        const configuration = join(directory, "known.json");
        const publication = join(directory, "publication.md");
        writeFileSync(publication, "Synthetic safe text");
        writeFileSync(configuration, JSON.stringify({ schemaVersion: 1, normalization: "nfkc-lower-alnum-v1",
          fingerprints: [{ length: value.length, sha256: createHash("sha256").update(value).digest("hex"), exactOnly: policy }] }));
        const result = await runGate([publication], { LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: configuration });
        expect(result.exitCode).toBe(1);
        expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\nconfiguration_error: 1\n");
      }, 15000);
    }

    test.concurrent("compact policy survives a duplicate exactOnly fingerprint", async () => {
      const directory = mkdtempSync(join(tmpdir(), "llv-privacy-exact-"));
      temporaryDirectories.push(directory);
      const configuration = join(directory, "known.json");
      const publication = join(directory, "publication.md");
      writeFileSync(publication, words.join(" "));
      const fingerprint = { length: value.length, sha256: createHash("sha256").update(value).digest("hex") };
      writeFileSync(configuration, JSON.stringify({ schemaVersion: 1, normalization: "nfkc-lower-alnum-v1",
        fingerprints: [fingerprint, { ...fingerprint, exactOnly: true }] }));
      const result = await runGate([publication], { LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: configuration });
      expect(result.exitCode).toBe(1);
      expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\nknown_value: 1\n");
    }, 15000);

    test.concurrent("preserves JSON-looking legacy values without format opt-in", async () => {
      const directory = mkdtempSync(join(tmpdir(), "llv-privacy-exact-"));
      temporaryDirectories.push(directory);
      const input = join(directory, "known.txt");
      const output = join(directory, "catalog.json");
      const publication = join(directory, "publication.md");
      const legacyValue = `{${value}}`;
      writeFileSync(input, legacyValue);
      writeFileSync(publication, words.join(" "));
      const raw = await runGate([publication], { LLV_PRIVACY_KNOWN_VALUES: legacyValue,
        LLV_PRIVACY_KNOWN_VALUES_FILE: "", LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: "",
        LLV_PRIVACY_KNOWN_VALUES_FORMAT: "plain" });
      expect(raw.stdout.toString()).toBe("PRIVACY GATE: FAIL\nknown_value: 1\n");
      const generated = Bun.spawnSync({ cmd: [process.execPath,
        join(import.meta.dir, "generate-privacy-known-value-fingerprints.ts"), "--input", input, "--output", output],
        stdout: "pipe", stderr: "pipe" });
      expect(generated.exitCode).toBe(0);
    }, 15000);

    test("preserves legacy generator NFKC expansion before length filtering", () => {
      const directory = mkdtempSync(join(tmpdir(), "llv-privacy-exact-"));
      temporaryDirectories.push(directory);
      const input = join(directory, "known.txt");
      const output = join(directory, "catalog.json");
      const legacyValue = String.fromCodePoint(0x337f);
      writeFileSync(input, legacyValue);
      const generated = Bun.spawnSync({ cmd: [process.execPath,
        join(import.meta.dir, "generate-privacy-known-value-fingerprints.ts"), "--input", input, "--output", output],
        stdout: "pipe", stderr: "pipe" });
      expect(generated.exitCode).toBe(0);
      expect(JSON.parse(readFileSync(output, "utf8")).fingerprints).toEqual([{
        length: 4, sha256: createHash("sha256").update(legacyValue.normalize("NFKC")).digest("hex"),
      }]);
    });

    test("generator preserves exactOnly and legacy entries", () => {
      const directory = mkdtempSync(join(tmpdir(), "llv-privacy-exact-"));
      temporaryDirectories.push(directory);
      const input = join(directory, "known.txt");
      const output = join(directory, "catalog.json");
      writeFileSync(input, `${JSON.stringify({ value, exactOnly: true })}\n${["fixture", "legacy"].join("-")}\n`);
      const result = Bun.spawnSync({ cmd: [process.execPath,
        join(import.meta.dir, "generate-privacy-known-value-fingerprints.ts"), "--input", input, "--output", output, "--json-lines"],
        stdout: "pipe", stderr: "pipe" });
      expect(result.exitCode).toBe(0);
      const catalog = JSON.parse(readFileSync(output, "utf8"));
      expect(catalog.fingerprints).toContainEqual({ length: value.length,
        sha256: createHash("sha256").update(value).digest("hex"), exactOnly: true });
      expect(catalog.fingerprints).toContainEqual({ length: 13,
        sha256: createHash("sha256").update(["fixture", "legacy"].join("")).digest("hex") });
      expect(readFileSync(output, "utf8")).not.toContain(value);
    });
  });

  test("generates a value-free fingerprint catalog from an operator file", () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const input = join(directory, "known-values.txt");
    const output = join(directory, "fingerprints.json");
    const knownLabel = ["fixture", "private", "catalog", "label"].join("-");
    writeFileSync(input, `${knownLabel}\n`);

    const result = Bun.spawnSync({
      cmd: [
        process.execPath,
        join(import.meta.dir, "generate-privacy-known-value-fingerprints.ts"),
        "--input",
        input,
        "--output",
        output,
      ],
      stderr: "pipe",
      stdout: "pipe",
    });
    const catalog = readFileSync(output, "utf8");

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("FINGERPRINT CATALOG: PASS\nfingerprint_count: 1\n");
    expect(result.stderr.toString()).toBe("");
    expect(catalog).not.toContain(knownLabel);
    expect(catalog).toContain(createHash("sha256").update(knownLabel.replaceAll("-", "")).digest("hex"));
  });

  test.concurrent("rejects fingerprint catalogs reached through symlinked ancestors", async () => {
    const root = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(root);
    const realDirectory = join(root, "real-catalog");
    mkdirSync(realDirectory);
    const catalog = join(realDirectory, "known-values.json");
    writeFingerprintCatalog(catalog, `fixture-${process.pid}-catalog-value`);
    const linkedDirectory = join(root, "linked-catalog");
    symlinkSync(realDirectory, linkedDirectory);
    const publication = join(root, "publication.md");
    writeFileSync(publication, "Synthetic publication.\n");

    const result = await runGateArguments(["--require-known-values", "--paths", publication], {
      LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: join(linkedDirectory, "known-values.json"),
      LLV_PRIVACY_KNOWN_VALUES: "",
      LLV_PRIVACY_KNOWN_VALUES_FILE: "",
    });

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\nconfiguration_error: 1\n");
    expect(result.stdout.toString()).not.toContain(root);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent("rejects symlink publication inputs without reading their targets", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const target = join(directory, "private-target.txt");
    const link = join(directory, "publication.md");
    const syntheticHome = ["", "home", "fixture-person", "records"].join("/");
    writeFileSync(target, `${syntheticHome}\n`);
    symlinkSync(target, link);

    const result = await runGate([link]);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe("PRIVACY GATE: FAIL\nunsafe_path: 1\n");
    expect(output).not.toContain(syntheticHome);
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent("discovers committed regular-file to symlink type changes", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    await runGit(directory, ["init", "--quiet"]);
    await runGit(directory, ["config", "user.name", "Synthetic Fixture"]);
    await runGit(directory, ["config", "user.email", "fixture@example.invalid"]);
    const publication = join(directory, "publication.md");
    writeFileSync(publication, "Synthetic baseline.\n");
    await runGit(directory, ["add", "publication.md"]);
    await runGit(directory, ["commit", "--quiet", "-m", "fixture baseline"]);
    const baseResult = Bun.spawnSync({ cmd: ["git", "rev-parse", "HEAD"], cwd: directory, stdout: "pipe" });
    const base = baseResult.stdout.toString().trim();
    rmSync(publication);
    symlinkSync(["", "home", "fixture-person", "dangling-target"].join("/"), publication);
    await runGit(directory, ["add", "publication.md"]);
    await runGit(directory, ["commit", "--quiet", "-m", "fixture type change"]);

    const result = await runGateArguments(["--base", base], {}, directory);

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\nunsafe_path: 1\n");
    expect(result.stdout.toString()).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent("rejects dangling symlinks without resolving their target strings", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const publication = join(directory, "publication.md");
    const target = ["", "home", "fixture-person", "missing-target"].join("/");
    symlinkSync(target, publication);

    const result = await runGate([publication]);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe("PRIVACY GATE: FAIL\nunsafe_path: 1\n");
    expect(output).not.toContain(target);
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.serial("detects PNG media renamed with a Markdown extension", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const image = join(directory, "capture.md");
    writeFileSync(image, liveCapturePng());

    const result = await runGate([image]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe([
      "PRIVACY GATE: FAIL",
      "media_live_source: 1",
      "provenance_missing: 1",
      "",
    ].join("\n"));
    expect(result.stdout.toString()).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 18000);

  test.serial("reads metadata from multiple video tracks without external tools", async () => {
    const directory = mkdtempSync(join(tmpdir(), "privacy-video-tags-"));
    temporaryDirectories.push(directory);
    const atom = (tag: string, payload: Buffer): Buffer => {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(8 + payload.length); header.write(tag, 4, 4, "latin1");
      return Buffer.concat([header, payload]);
    };
    const tag = (type: number, bytes: Buffer) => {
      const header = Buffer.alloc(8); header.writeUInt32BE(type);
      return atom("trak", atom("udta", atom("name", atom("data", Buffer.concat([header, bytes])))));
    };
    const mailbox = ["fixture", "private.internal"].join("@");
    const privatePath = ["", "Users", "fixture-person", "metadata"].join("/");
    const contents = Buffer.concat([atom("ftyp", Buffer.from("isom\0\0\0\0isom")),
      atom("moov", Buffer.concat([tag(1, Buffer.from(mailbox)), tag(2, Buffer.from(privatePath, "utf16le").swap16())]))]);
    const video = join(directory, "capture.mp4"); writeFileSync(video, contents);
    const result = await runGate([video]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toContain("email_address: 1");
    expect(result.stdout.toString()).toContain("home_path: 1");
    expect(result.stdout.toString()).toContain("provenance_missing: 1");
    expect(result.stdout.toString()).not.toContain(privatePath);
    expect(result.stdout.toString()).not.toContain(mailbox);
  }, 18000);

  test.serial("detects video media renamed with a text extension", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const video = join(directory, "capture.txt");
    const signature = Buffer.from("000000186674797069736f6d0000020069736f6d", "hex");
    const syntheticHome = ["", "home", "fixture-person", "renamed-video"].join("/");
    writeFileSync(video, Buffer.concat([signature, Buffer.from("\0" + syntheticHome)]));
    const result = await runGate([video]);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe("PRIVACY GATE: FAIL\nhome_path: 1\nprovenance_missing: 1\n");
    expect(output).not.toContain(syntheticHome);
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 18000);

  test.concurrent("matches operator-provided private labels without publishing them", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const text = join(directory, "release-notes.md");
    const privateLabel = ["fixture", "private", "project", "label"].join("-");
    writeFileSync(text, `Evidence for ${privateLabel}.\n`);

    const result = await runGate([text], { LLV_PRIVACY_KNOWN_VALUES: privateLabel });
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe("PRIVACY GATE: FAIL\nknown_value: 1\n");
    expect(output).not.toContain(privateLabel);
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent("discovers publication changes relative to the requested Git base", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    await runGit(directory, ["init", "--quiet"]);
    await runGit(directory, ["config", "user.name", "Synthetic Fixture"]);
    await runGit(directory, ["config", "user.email", "fixture@example.invalid"]);
    const notes = join(directory, "release-notes.md");
    writeFileSync(notes, "Synthetic release evidence.\n");
    await runGit(directory, ["add", "release-notes.md"]);
    await runGit(directory, ["commit", "--quiet", "-m", "fixture baseline"]);
    const baseResult = Bun.spawnSync({ cmd: ["git", "rev-parse", "HEAD"], cwd: directory, stdout: "pipe" });
    const base = baseResult.stdout.toString().trim();
    const syntheticHome = ["", "home", "fixture-person", "records"].join("/");
    writeFileSync(notes, `Synthetic release evidence.\n${syntheticHome}\n`);

    const result = await runGateArguments(["--base", base], {}, directory);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe(`PRIVACY GATE: FAIL\nhome_path: 1\n${fileNotice("release-notes.md", "home_path", 2)}\n`);
    expect(output).not.toContain(syntheticHome);
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test("resolves the current protected base tip for long-lived pull requests", () => {
    const workflow = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "privacy-publication.yml"), "utf8");

    const guardStart = workflow.indexOf("- name: Refuse mixed privacy repairs");
    const baseResolutionStart = workflow.indexOf("- name: Resolve current protected base");
    expect(guardStart).toBeGreaterThanOrEqual(0);
    expect(baseResolutionStart).toBeGreaterThanOrEqual(0);
    const guardEnd = workflow.indexOf("\n      - name:", guardStart + 1);
    expect(guardEnd).toBeGreaterThan(guardStart);
    const guard = workflow.slice(guardStart, guardEnd);
    expect(guard).toContain("PRIVACY_GUARD_BASE: ${{ github.event.pull_request.base.sha }}");
    const baseResolution = workflow.slice(baseResolutionStart);
    expect(baseResolution).toMatch(
      /PRIVACY_BASE_REF: \$\{\{[^}]*github\.event\.pull_request\.base\.ref[^}]*\}\}/,
    );
    expect(baseResolution).toContain(
      'git fetch --no-tags --force origin "+refs/heads/${PRIVACY_BASE_REF}:refs/remotes/origin/${PRIVACY_BASE_REF}"',
    );
    expect(baseResolution).toContain(
      'git rev-parse --verify "refs/remotes/origin/${PRIVACY_BASE_REF}^{commit}"',
    );
    expect(baseResolution).toContain('printf \'PRIVACY_BASE_SHA=%s\\n\' "$PRIVACY_BASE_SHA" >> "$GITHUB_ENV"');
    expect(baseResolution).toContain('--base "$PRIVACY_BASE_SHA"');
  });

  test("runs candidate privacy tests last under the 240-second budget", () => {
    const workflow = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "privacy-publication.yml"), "utf8");
    const trustedCheck = workflow.indexOf("- name: Verify privacy gate behavior");
    const candidateCheck = workflow.indexOf("- name: Verify candidate privacy gate behavior within budget");

    expect(trustedCheck).toBeGreaterThanOrEqual(0);
    expect(candidateCheck).toBeGreaterThan(trustedCheck);
    expect(workflow.slice(candidateCheck)).toContain("timeout --kill-after=5s 240s bun test scripts/privacy-*.test.ts");
  });

  test("scopes issue-comment audits to the triggering comment", () => {
    const workflow = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "privacy-tracker-audit.yml"), "utf8");

    expect(workflow).toContain(
      "PUBLICATION_ISSUE_COMMENT_ID: ${{ github.event_name == 'issue_comment' && github.event.comment.id || '' }}",
    );
    expect(workflow).toContain('--issue-comment "$PUBLICATION_ISSUE_COMMENT_ID"');
  });

  test("reports post-publication tracker findings without hiding audit failures", () => {
    const workflow = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "privacy-tracker-audit.yml"), "utf8");

    expect(workflow).not.toContain("continue-on-error: true");
    expect(workflow).toContain('bun scripts/privacy-github-audit.ts "${arguments[@]}" --report-only');
    expect(shouldFailGithubAudit(new Map([["resource_identifier", 1]]), true)).toBe(false);
    expect(shouldFailGithubAudit(new Map([["home_path", 1]]), true)).toBe(false);
    expect(shouldFailGithubAudit(new Map([["inspection_error", 1]]), true)).toBe(true);
    expect(shouldFailGithubAudit(new Map([["configuration_error", 1]]), true)).toBe(true);
    expect(shouldFailGithubAudit(new Map([["resource_identifier", 1]]), false)).toBe(true);
  });

  test.concurrent("uses trusted scanner and fingerprints when every candidate gate surface is tampered", async () => {
    const root = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(root);
    const candidate = join(root, "candidate");
    mkdirSync(candidate);
    await runGit(candidate, ["init", "--quiet"]);
    await runGit(candidate, ["config", "user.name", "Synthetic Fixture"]);
    await runGit(candidate, ["config", "user.email", "fixture@example.invalid"]);
    const tamperedPaths = [
      ".github/workflows/privacy-publication.yml",
      "scripts/privacy-known-value-fingerprints.json",
      "scripts/privacy-publication-gate.test.ts",
      "scripts/privacy-publication-gate.ts",
    ];
    for (const path of [...tamperedPaths, "docs/publication.md"]) {
      const absolute = join(candidate, path);
      mkdirSync(join(absolute, ".."), { recursive: true });
      writeFileSync(absolute, "Synthetic baseline.\n");
    }
    await runGit(candidate, ["add", "."]);
    await runGit(candidate, ["commit", "--quiet", "-m", "fixture baseline"]);

    for (const path of tamperedPaths) writeFileSync(join(candidate, path), "tampered candidate gate surface\n");
    const knownValue = `fixture-${process.pid}-trusted-tampering-label`;
    writeFileSync(join(candidate, "docs/publication.md"), `${knownValue}\n`);
    const trustedCatalog = join(root, "trusted-fingerprints.json");
    writeFingerprintCatalog(trustedCatalog, knownValue);

    const result = await runGateArguments(["--repository", candidate, "--base", "HEAD", "--require-known-values"], {
      LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: trustedCatalog,
      LLV_PRIVACY_KNOWN_VALUES: "",
      LLV_PRIVACY_KNOWN_VALUES_FILE: "",
    });
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe(`PRIVACY GATE: FAIL\nknown_value: 1\n${fileNotice("docs/publication.md", "known_value", 1)}\n`);
    expect(output).not.toContain(knownValue);
    expect(output).not.toContain(candidate);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.serial("rejects candidate-created adversarial exemptions", async () => {
    const root = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(root);
    await runGit(root, ["init", "--quiet"]);
    await runGit(root, ["config", "user.name", "Synthetic Fixture"]);
    await runGit(root, ["config", "user.email", "fixture@example.invalid"]);
    writeFileSync(join(root, "README.md"), "Synthetic baseline.\n");
    await runGit(root, ["add", "."]);
    await runGit(root, ["commit", "--quiet", "-m", "fixture baseline"]);
    const directory = join(root, "privacy-fixtures");
    mkdirSync(directory);
    const image = join(directory, "synthetic-path.png");
    const syntheticHome = ["", "home", "fixture-person", "records"].join("/");
    const contents = pngWithMetadata(syntheticHome);
    writeFileSync(image, contents);
    const generator = Buffer.from('export const PRIVACY_GENERATOR_RUNTIME = "1.3.3";\nexport const PRIVACY_GENERATOR_VERSION = "fixture-generator-v2";\n');
    writeFileSync(join(directory, "generate-fixture.mjs"), generator);
    writeFileSync(join(directory, "privacy-manifest.json"), JSON.stringify({
      schemaVersion: 2,
      assets: [{
        path: "synthetic-path.png",
        classification: "adversarial-synthetic",
        source: "deterministic-generator",
        generator: "generate-fixture.mjs",
        generatorRuntime: "bun-1.3.3",
        generatorVersion: "fixture-generator-v2",
        generatorSha256: createHash("sha256").update(generator).digest("hex"),
        sourceDigests: [createHash("sha256").update("adversarial-fixture-source").digest("hex")],
        description: "Synthetic adversarial raster for path-detection regression coverage.",
        expectedFindingClasses: ["home_path"],
        sha256: createHash("sha256").update(contents).digest("hex"),
      }],
    }));
    await runGit(root, ["add", "."]);
    await runGit(root, ["commit", "--quiet", "-m", "candidate exemption"]);

    const result = await runGateArguments(
      ["--repository", root, "--base", "HEAD^", "--paths", image],
    );
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe([
      "PRIVACY GATE: FAIL",
      "home_path: 1",
      "provenance_invalid: 1",
      fileNotice("privacy-fixtures/synthetic-path.png", "home_path"),
      fileNotice("privacy-fixtures/synthetic-path.png", "provenance_invalid"),
      "",
    ].join("\n"));
    expect(output).not.toContain(syntheticHome);
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 18000);

  test.serial("rejects live output and source digests that contradict the trusted generator", async () => {
    const root = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(root);
    await runGit(root, ["init", "--quiet"]);
    await runGit(root, ["config", "user.name", "Synthetic Fixture"]);
    await runGit(root, ["config", "user.email", "fixture@example.invalid"]);
    writeFileSync(join(root, "README.md"), "Synthetic baseline.\n");
    await runGit(root, ["add", "."]);
    await runGit(root, ["commit", "--quiet", "-m", "fixture baseline"]);
    const directory = join(root, "docs", "acceptance", "issue-290");
    const scriptsDirectory = join(root, "scripts");
    mkdirSync(directory, { recursive: true });
    mkdirSync(scriptsDirectory, { recursive: true });
    const image = join(directory, "readiness-kanban.png");
    const contents = liveCapturePng();
    writeFileSync(image, contents);
    const generator = readFileSync(join(import.meta.dir, "generate-privacy-placeholders.ts"));
    writeFileSync(join(scriptsDirectory, "generate-privacy-placeholders.ts"), generator);
    writeFileSync(join(directory, "privacy-manifest.json"), JSON.stringify({
      schemaVersion: 2,
      assets: [{
        path: "readiness-kanban.png",
        classification: "redacted-placeholder",
        source: "redacted-live-capture",
        generator: "../../../scripts/generate-privacy-placeholders.ts",
        generatorRuntime: "bun-1.3.3",
        generatorVersion: "privacy-placeholders-v2",
        generatorSha256: createHash("sha256").update(generator).digest("hex"),
        sourceDigests: [createHash("sha256").update("candidate-declared-source").digest("hex")],
        description: "Candidate-declared source and output for a live publication capture.",
        sha256: createHash("sha256").update(contents).digest("hex"),
      }],
    }));
    await runGit(root, ["add", "."]);
    await runGit(root, ["commit", "--quiet", "-m", "candidate publication"]);

    const result = await runGateArguments(
      ["--repository", root, "--base", "HEAD^", "--paths", image],
    );

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe([
      "PRIVACY GATE: FAIL",
      "media_live_source: 1",
      "provenance_invalid: 1",
      fileNotice("docs/acceptance/issue-290/readiness-kanban.png", "media_live_source"),
      fileNotice("docs/acceptance/issue-290/readiness-kanban.png", "provenance_invalid"),
      "",
    ].join("\n"));
    expect(result.stdout.toString()).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 18000);

  test.serial("rejects candidate-controlled generators that self-certify live media", async () => {
    const root = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(root);
    const directory = join(root, "published");
    mkdirSync(directory);
    const image = join(directory, "capture.png");
    const contents = liveCapturePng();
    writeFileSync(image, contents);
    const generator = Buffer.from([
      'export const PRIVACY_GENERATOR_RUNTIME = "1.3.3";',
      'export const PRIVACY_GENERATOR_VERSION = "privacy-placeholders-v2";',
      "",
    ].join("\n"));
    writeFileSync(join(directory, "generate-placeholder.mjs"), generator);
    writeFileSync(join(directory, "privacy-manifest.json"), JSON.stringify({
      schemaVersion: 2,
      assets: [{
        path: "capture.png",
        classification: "redacted-placeholder",
        source: "redacted-live-capture",
        generator: "generate-placeholder.mjs",
        generatorRuntime: "bun-1.3.3",
        generatorVersion: "privacy-placeholders-v2",
        generatorSha256: createHash("sha256").update(generator).digest("hex"),
        sourceDigests: [createHash("sha256").update("candidate-declared-source").digest("hex")],
        description: "Candidate-declared provenance for a live publication capture.",
        sha256: createHash("sha256").update(contents).digest("hex"),
      }],
    }));

    const result = await runGateArguments(
      ["--repository", root, "--paths", image],
    );

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe([
      "PRIVACY GATE: FAIL",
      "media_live_source: 1",
      "provenance_invalid: 1",
      fileNotice("published/capture.png", "media_live_source"),
      fileNotice("published/capture.png", "provenance_invalid"),
      "",
    ].join("\n"));
    expect(result.stdout.toString()).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 18000);

  test.serial("allows adversarial exemptions already present in the trusted base", async () => {
    const root = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(root);
    await runGit(root, ["init", "--quiet"]);
    await runGit(root, ["config", "user.name", "Synthetic Fixture"]);
    await runGit(root, ["config", "user.email", "fixture@example.invalid"]);
    const directory = join(root, "privacy-fixtures");
    mkdirSync(directory);
    const image = join(directory, "synthetic-path.png");
    const syntheticHome = ["", "home", "fixture-person", "records"].join("/");
    const contents = pngWithMetadata(syntheticHome);
    writeFileSync(image, contents);
    const generator = Buffer.from('export const PRIVACY_GENERATOR_RUNTIME = "1.3.3";\nexport const PRIVACY_GENERATOR_VERSION = "fixture-generator-v2";\n');
    writeFileSync(join(directory, "generate-fixture.mjs"), generator);
    writeFileSync(join(directory, "privacy-manifest.json"), JSON.stringify({
      schemaVersion: 2,
      assets: [{
        path: "synthetic-path.png",
        classification: "adversarial-synthetic",
        source: "deterministic-generator",
        generator: "generate-fixture.mjs",
        generatorRuntime: "bun-1.3.3",
        generatorVersion: "fixture-generator-v2",
        generatorSha256: createHash("sha256").update(generator).digest("hex"),
        sourceDigests: [createHash("sha256").update("adversarial-fixture-source").digest("hex")],
        description: "Synthetic adversarial raster for path-detection regression coverage.",
        expectedFindingClasses: ["home_path"],
        sha256: createHash("sha256").update(contents).digest("hex"),
      }],
    }));
    await runGit(root, ["add", "."]);
    await runGit(root, ["commit", "--quiet", "-m", "trusted exemption"]);

    const result = await runGateArguments(
      ["--repository", root, "--base", "HEAD", "--paths", image],
    );
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(0);
    expect(output).toBe("PRIVACY GATE: PASS\n");
    expect(output).not.toContain(syntheticHome);
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 18000);

  test.serial("rejects symlink manifests and provenance generators", async () => {
    const root = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(root);
    const contents = redactedPlaceholderPng();
    const externalManifest = join(root, "external-manifest.json");
    const manifestLinkDirectory = join(root, "manifest-link");
    mkdirSync(manifestLinkDirectory);
    const manifestLinkImage = join(manifestLinkDirectory, "capture.png");
    writeFileSync(manifestLinkImage, contents);
    const generator = Buffer.from('export const PRIVACY_GENERATOR_RUNTIME = "1.3.3";\nexport const PRIVACY_GENERATOR_VERSION = "fixture-generator-v2";\n');
    writeFileSync(join(manifestLinkDirectory, "generate-placeholder.mjs"), generator);
    writeFileSync(externalManifest, JSON.stringify({
      schemaVersion: 2,
      assets: [{
        path: "capture.png",
        classification: "redacted-placeholder",
        source: "redacted-live-capture",
        generator: "generate-placeholder.mjs",
        generatorRuntime: "bun-1.3.3",
        generatorVersion: "fixture-generator-v2",
        generatorSha256: createHash("sha256").update(generator).digest("hex"),
        sourceDigests: [createHash("sha256").update("fixture-source").digest("hex")],
        description: "Synthetic provenance fixture with a linked manifest.",
        sha256: createHash("sha256").update(contents).digest("hex"),
      }],
    }));
    symlinkSync(externalManifest, join(manifestLinkDirectory, "privacy-manifest.json"));

    const generatorLinkDirectory = join(root, "generator-link");
    mkdirSync(generatorLinkDirectory);
    const generatorLinkImage = join(generatorLinkDirectory, "capture.png");
    writeFileSync(generatorLinkImage, contents);
    writeValidProvenance(generatorLinkDirectory, "capture.png", contents);
    const regularGenerator = join(generatorLinkDirectory, "generate-placeholder.mjs");
    const externalGenerator = join(root, "external-generator.mjs");
    writeFileSync(externalGenerator, readFileSync(regularGenerator));
    rmSync(regularGenerator);
    symlinkSync(externalGenerator, regularGenerator);

    const result = await runGate(
      [manifestLinkImage, generatorLinkImage],
    );

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\nprovenance_invalid: 2\n");
    expect(result.stderr.toString()).toBe("");
  }, 18000);

  test.serial("rejects asset and manifest paths reached through symlinked ancestors", async () => {
    const root = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(root);
    const realDirectory = join(root, "real-publication");
    mkdirSync(realDirectory);
    const contents = redactedPlaceholderPng();
    writeFileSync(join(realDirectory, "capture.png"), contents);
    writeValidProvenance(realDirectory, "capture.png", contents);
    const linkedDirectory = join(root, "linked-publication");
    symlinkSync(realDirectory, linkedDirectory);

    const result = await runGate(
      [join(linkedDirectory, "capture.png")],
    );

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\nunsafe_path: 1\n");
    expect(result.stdout.toString()).not.toContain(root);
    expect(result.stderr.toString()).toBe("");
  }, 18000);

  test.serial("rejects provenance generators reached through symlinked ancestors", async () => {
    const root = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(root);
    const publicationDirectory = join(root, "published");
    const externalDirectory = join(root, "external-generator");
    mkdirSync(publicationDirectory);
    mkdirSync(externalDirectory);
    const image = join(publicationDirectory, "capture.png");
    const contents = redactedPlaceholderPng();
    writeFileSync(image, contents);
    const generator = Buffer.from('export const PRIVACY_GENERATOR_RUNTIME = "1.3.3";\nexport const PRIVACY_GENERATOR_VERSION = "fixture-generator-v2";\n');
    writeFileSync(join(externalDirectory, "generate-placeholder.mjs"), generator);
    symlinkSync(externalDirectory, join(publicationDirectory, "linked-generator"));
    writeFileSync(join(publicationDirectory, "privacy-manifest.json"), JSON.stringify({
      schemaVersion: 2,
      assets: [{
        path: "capture.png",
        classification: "redacted-placeholder",
        source: "redacted-live-capture",
        generator: "linked-generator/generate-placeholder.mjs",
        generatorRuntime: "bun-1.3.3",
        generatorVersion: "fixture-generator-v2",
        generatorSha256: createHash("sha256").update(generator).digest("hex"),
        sourceDigests: [createHash("sha256").update("fixture-source").digest("hex")],
        description: "Synthetic provenance fixture with an ancestor-linked generator.",
        sha256: createHash("sha256").update(contents).digest("hex"),
      }],
    }));

    const result = await runGate([image]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\nprovenance_invalid: 1\n");
    expect(result.stdout.toString()).not.toContain(root);
    expect(result.stderr.toString()).toBe("");
  }, 18000);

  test.serial("rejects provenance generators outside the asset boundary", async () => {
    const root = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(root);
    const directory = join(root, "published");
    mkdirSync(directory);
    const image = join(directory, "capture.png");
    const contents = redactedPlaceholderPng();
    writeFileSync(image, contents);
    const generator = Buffer.from('export const PRIVACY_GENERATOR_RUNTIME = "1.3.3";\nexport const PRIVACY_GENERATOR_VERSION = "fixture-generator-v2";\n');
    const externalGenerator = join(root, "external-generator.mjs");
    writeFileSync(externalGenerator, generator);
    writeFileSync(join(directory, "privacy-manifest.json"), JSON.stringify({
      schemaVersion: 2,
      assets: [{
        path: "capture.png",
        classification: "redacted-placeholder",
        source: "redacted-live-capture",
        generator: "../external-generator.mjs",
        generatorRuntime: "bun-1.3.3",
        generatorVersion: "fixture-generator-v2",
        generatorSha256: createHash("sha256").update(generator).digest("hex"),
        sourceDigests: [createHash("sha256").update("fixture-source").digest("hex")],
        description: "Synthetic provenance fixture with an external generator.",
        sha256: createHash("sha256").update(contents).digest("hex"),
      }],
    }));

    const result = await runGate([image]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\nprovenance_invalid: 1\n");
    expect(result.stderr.toString()).toBe("");
  }, 18000);

  test.serial("requires a dedicated generator version declaration", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const image = join(directory, "capture.png");
    const contents = redactedPlaceholderPng();
    writeFileSync(image, contents);
    const generator = Buffer.from('export const PRIVACY_GENERATOR_RUNTIME = "1.3.3";\nexport const packageMetadata = { version: "fixture-generator-v2" };\n');
    writeFileSync(join(directory, "generate-placeholder.mjs"), generator);
    writeFileSync(join(directory, "privacy-manifest.json"), JSON.stringify({
      schemaVersion: 2,
      assets: [{
        path: "capture.png",
        classification: "redacted-placeholder",
        source: "redacted-live-capture",
        generator: "generate-placeholder.mjs",
        generatorRuntime: "bun-1.3.3",
        generatorVersion: "fixture-generator-v2",
        generatorSha256: createHash("sha256").update(generator).digest("hex"),
        sourceDigests: [createHash("sha256").update("fixture-source").digest("hex")],
        description: "Synthetic provenance fixture with a generic version string.",
        sha256: createHash("sha256").update(contents).digest("hex"),
      }],
    }));

    const result = await runGate([image]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\nprovenance_invalid: 1\n");
    expect(result.stderr.toString()).toBe("");
  }, 18000);

  for (const runtimeFixture of [
    { name: "missing", value: undefined },
    { name: "malformed", value: "bun latest!" },
    { name: "mismatched", value: "bun-1.3.14" },
  ]) {
    test.serial(`rejects ${runtimeFixture.name} provenance generator runtime declarations`, async () => {
      const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
      temporaryDirectories.push(directory);
      const image = join(directory, "capture.png");
      const contents = redactedPlaceholderPng();
      writeFileSync(image, contents);
      writeValidProvenance(directory, "capture.png", contents);
      const manifestPath = join(directory, "privacy-manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        assets: Array<Record<string, unknown>>;
      };
      if (runtimeFixture.value === undefined) delete manifest.assets[0].generatorRuntime;
      else manifest.assets[0].generatorRuntime = runtimeFixture.value;
      writeFileSync(manifestPath, JSON.stringify(manifest));

      const result = await runGate([image]);

      expect(result.exitCode).toBe(1);
      expect(result.stdout.toString()).toBe("PRIVACY GATE: FAIL\nprovenance_invalid: 1\n");
      expect(result.stdout.toString()).not.toContain(directory);
      expect(result.stderr.toString()).toBe("");
    }, 18000);
  }

  test.serial("classifies private network, resource, and transcript-shaped media metadata", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const image = join(directory, "capture.png");
    const syntheticAddress = [10, 23, 45, 67].join(".");
    const syntheticIdentifier = ["12345678", "1234", "4abc", "8def", "123456789abc"].join("-");
    const transcriptMarker = ["trans", "cript"].join("") + ": synthetic fixture utterance";
    const contents = pngWithMetadata([syntheticAddress, syntheticIdentifier, transcriptMarker].join("\n"));
    writeFileSync(image, contents);
    writeValidProvenance(directory, "capture.png", contents);
    const result = await runGate([image]);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe([
      "PRIVACY GATE: FAIL",
      "private_network: 1",
      "provenance_invalid: 1",
      "resource_identifier: 1",
      "transcript_content: 1",
      "",
    ].join("\n"));
    expect(output).not.toContain(syntheticAddress);
    expect(output).not.toContain(syntheticIdentifier);
    expect(output).not.toContain(transcriptMarker);
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 18000);

  test.serial("scans embedded raster metadata", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const image = join(directory, "capture.png");
    const syntheticHome = ["", "home", "fixture-person", "metadata"].join("/");
    const contents = pngWithMetadata(syntheticHome);
    writeFileSync(image, contents);
    writeValidProvenance(directory, "capture.png", contents);

    const result = await runGate([image]);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe("PRIVACY GATE: FAIL\nhome_path: 1\nprovenance_invalid: 1\n");
    expect(output).not.toContain(syntheticHome);
    expect(output).not.toContain(directory);
    expect(result.stderr.toString()).toBe("");
  }, 18000);

  test.serial("scans compressed PNG text, eXIf, and trailing payloads", async () => {
    const root = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(root);
    const syntheticHome = ["", "home", "fixture-person", "metadata"].join("/");
    const images: string[] = [];
    const fixtures: Array<[string, Buffer]> = [
      ["ztxt", pngWithCustomMetadata("zTXt", syntheticHome)],
      ["itxt", pngWithCustomMetadata("iTXt", syntheticHome)],
      ["iccp", pngWithCustomMetadata("iCCP", syntheticHome)],
      ["exif", pngWithCustomMetadata("eXIf", syntheticHome)],
      ["trailing", pngWithTrailingPayload(syntheticHome)],
    ];
    for (const [name, contents] of fixtures) {
      const directory = join(root, name);
      mkdirSync(directory);
      const image = join(directory, "capture.png");
      writeFileSync(image, contents);
      writeValidProvenance(directory, "capture.png", contents);
      images.push(image);
    }

    const result = await runGate(images);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe("PRIVACY GATE: FAIL\nhome_path: 5\nprovenance_invalid: 5\n");
    expect(output).not.toContain(syntheticHome);
    expect(output).not.toContain(root);
    expect(result.stderr.toString()).toBe("");
  }, 18000);

  for (const fixture of [
    { byteOrder: "le" as const, location: "eXIf" as const },
    { byteOrder: "be" as const, location: "eXIf" as const },
    { byteOrder: "le" as const, location: "trailing payload" as const },
    { byteOrder: "be" as const, location: "trailing payload" as const },
  ]) {
    test.serial(`scans odd-aligned ${fixture.byteOrder.toUpperCase()} UTF-16 in ${fixture.location}`, async () => {
      const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
      temporaryDirectories.push(directory);
      const syntheticHome = ["", "home", "fixture-person", `${fixture.byteOrder}-metadata`].join("/");
      const payload = oddAlignedUtf16(syntheticHome, fixture.byteOrder);
      const contents = fixture.location === "eXIf"
        ? pngWithExifBytes(payload)
        : Buffer.concat([redactedPlaceholderPng(), payload]);
      const image = join(directory, "capture.png");
      writeFileSync(image, contents);
      writeValidProvenance(directory, "capture.png", contents);

      const result = await runGate([image]);
      const output = result.stdout.toString();

      expect(result.exitCode).toBe(1);
      expect(output).toBe("PRIVACY GATE: FAIL\nhome_path: 1\nprovenance_invalid: 1\n");
      expect(output).not.toContain(syntheticHome);
      expect(output).not.toContain(directory);
      expect(result.stderr.toString()).toBe("");
    }, 18000);
  }

  test("audits authenticated GitHub issue, PR, comment, review, and media surfaces", async () => {
    const directory = mkdtempSync(join(tmpdir(), "llv-privacy-gate-"));
    temporaryDirectories.push(directory);
    const syntheticHome = ["", "home", "fixture-person", "tracker"].join("/");
    const encodedHome = syntheticHome.replaceAll("/", "%2F");
    const syntheticIdentifier = ["12345678", "1234", "4abc", "8def", "123456789abc"].join("-");
    const media = pngWithCustomMetadata("eXIf", syntheticHome);
    const token = ["synthetic", "github", "audit", "token"].join("-");
    const passwordInput = ['<form><in', 'put name=token value=synthetic-form-credential-123456></form>'].join("");
    const transcriptMarker = ["trans", "cript"].join("") + ": synthetic fixture utterance";
    const requests: Array<{ authorization: string | null; url: string }> = [];
    const fetcher = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input);
      requests.push({ authorization: new Headers(init?.headers).get("authorization"), url: url.href });
      if (url.hostname === "github.com") {
        return new Response(Uint8Array.from(media), { headers: { "content-type": "image/png" } });
      }
      if (url.pathname.endsWith("/issues/456")) {
        return Response.json({ body: "", pull_request: {} });
      }
      if (url.pathname.endsWith("/issues/456/comments")) {
        return Response.json([{ body: `[encoded](${encodedHome})` }]);
      }
      if (url.pathname.endsWith("/pulls/456")) {
        const mediaUrl = "https://github.com/example/repository/assets/synthetic(media).png";
        return Response.json({
          body: [
            passwordInput,
            `![evidence](<${mediaUrl}>)`,
            `<img src=${mediaUrl}>`,
          ].join("\n"),
        });
      }
      if (url.pathname.endsWith("/pulls/456/comments")) {
        return Response.json([{ body: transcriptMarker }]);
      }
      if (url.pathname.endsWith("/pulls/456/reviews")) {
        return Response.json([{ body: `Synthetic resource ${syntheticIdentifier}` }]);
      }
      return new Response(null, { status: 404 });
    };

    const findings = await auditGithubPublication({
      apiUrl: "https://api.github.test/",
      fetcher,
      number: 456,
      repo: "example/repository",
      requireKnownValues: false,
      token,
    });
    const output = formatPrivacyReport(findings);

    expect(output).toBe([
      "PRIVACY GATE: FAIL",
      "credential: 1",
      "home_path: 2",
      "provenance_missing: 1",
      "resource_identifier: 1",
      "transcript_content: 1",
      "",
    ].join("\n"));
    expect(requests).toHaveLength(6);
    expect(requests.every((request) => request.authorization === `Bearer ${token}`)).toBe(true);
    expect(requests.some((request) => request.url.includes("/issues/456/comments"))).toBe(true);
    expect(requests.some((request) => request.url.includes("/pulls/456/comments"))).toBe(true);
    expect(requests.some((request) => request.url.includes("/pulls/456/reviews"))).toBe(true);
    expect(output).not.toContain(syntheticHome);
    expect(output).not.toContain(syntheticIdentifier);
    expect(output).not.toContain(token);
    expect(output).not.toContain(directory);
  });

  test("audits only the triggering issue comment when a surface is selected", async () => {
    const syntheticHome = ["", "home", "fixture-person", "historical-issue"].join("/");
    const requests: string[] = [];
    const fetcher = async (input: string | URL): Promise<Response> => {
      const url = new URL(input);
      requests.push(url.pathname);
      if (url.pathname.endsWith("/issues/421")) return Response.json({ body: syntheticHome, title: "Historical issue" });
      if (url.pathname.endsWith("/issues/421/comments")) return Response.json([{ body: "Clean historical comment" }]);
      if (url.pathname.endsWith("/issues/comments/999")) return Response.json({ body: "Clean current status" });
      return new Response(null, { status: 404 });
    };

    const findings = await auditGithubPublication({
      apiUrl: "https://api.github.test/",
      fetcher,
      number: 421,
      repo: "example/repository",
      requireKnownValues: false,
      surface: { id: 999, kind: "issue_comment" },
      token: "synthetic-github-audit-token",
    });

    expect(formatPrivacyReport(findings)).toBe("PRIVACY GATE: PASS\n");
    expect(requests).toEqual(["/repos/example/repository/issues/comments/999"]);
  });

  test("keeps triggering issue-comment audits fail closed with class-only diagnostics", async () => {
    const syntheticIdentifier = ["12345678", "1234", "4abc", "8def", "123456789abc"].join("-");
    const fetcher = async (input: string | URL): Promise<Response> => {
      const url = new URL(input);
      if (url.pathname.endsWith("/issues/comments/999")) {
        return Response.json({ body: `Sensitive resource ${syntheticIdentifier}` });
      }
      return new Response(null, { status: 404 });
    };

    const findings = await auditGithubPublication({
      apiUrl: "https://api.github.test/",
      fetcher,
      number: 421,
      repo: "example/repository",
      requireKnownValues: false,
      surface: { id: 999, kind: "issue_comment" },
      token: "synthetic-github-audit-token",
    });
    const output = formatPrivacyReport(findings);

    expect(output).toBe("PRIVACY GATE: FAIL\nresource_identifier: 1\n");
    expect(output).not.toContain(syntheticIdentifier);
  });

  test("audits issue titles with class-only diagnostics", async () => {
    const syntheticHome = ["", "home", "fixture-person", "issue-title"].join("/");
    const fetcher = async (input: string | URL): Promise<Response> => {
      const url = new URL(input);
      if (url.pathname.endsWith("/issues/448")) return Response.json({ body: "", title: syntheticHome });
      if (url.pathname.endsWith("/issues/448/comments")) return Response.json([]);
      return new Response(null, { status: 404 });
    };

    const findings = await auditGithubPublication({
      apiUrl: "https://api.github.test/",
      fetcher,
      number: 448,
      repo: "example/repository",
      requireKnownValues: false,
      token: "synthetic-github-audit-token",
    });
    const output = formatPrivacyReport(findings);

    expect(output).toBe("PRIVACY GATE: FAIL\nhome_path: 1\n");
    expect(output).not.toContain(syntheticHome);
  });

  test("audits pull-request titles with class-only diagnostics", async () => {
    const syntheticIdentifier = ["12345678", "1234", "4abc", "8def", "123456789abc"].join("-");
    const fetcher = async (input: string | URL): Promise<Response> => {
      const url = new URL(input);
      if (url.pathname.endsWith("/issues/456")) return Response.json({ body: "", pull_request: {}, title: "" });
      if (url.pathname.endsWith("/issues/456/comments")) return Response.json([]);
      if (url.pathname.endsWith("/pulls/456")) return Response.json({ body: "", title: syntheticIdentifier });
      if (url.pathname.endsWith("/pulls/456/comments")) return Response.json([]);
      if (url.pathname.endsWith("/pulls/456/reviews")) return Response.json([]);
      return new Response(null, { status: 404 });
    };

    const findings = await auditGithubPublication({
      apiUrl: "https://api.github.test/",
      fetcher,
      number: 456,
      repo: "example/repository",
      requireKnownValues: false,
      token: "synthetic-github-audit-token",
    });
    const output = formatPrivacyReport(findings);

    expect(output).toBe("PRIVACY GATE: FAIL\nresource_identifier: 1\n");
    expect(output).not.toContain(syntheticIdentifier);
  });

  test("audits extensionless inline Markdown images", async () => {
    const syntheticHome = ["", "home", "fixture-person", "extensionless-media"].join("/");
    const media = pngWithCustomMetadata("eXIf", syntheticHome);
    const mediaUrl = "https://github.com/example/repository/rendered/capture";
    const requests: string[] = [];
    const fetcher = async (input: string | URL): Promise<Response> => {
      const url = new URL(input);
      requests.push(url.href);
      if (url.href === mediaUrl) {
        return new Response(Uint8Array.from(media), { headers: { "content-type": "image/png" } });
      }
      if (url.pathname.endsWith("/issues/448")) {
        return Response.json({ body: `![extensionless](${mediaUrl})`, title: "Synthetic issue" });
      }
      if (url.pathname.endsWith("/issues/448/comments")) return Response.json([]);
      return new Response(null, { status: 404 });
    };

    const findings = await auditGithubPublication({
      apiUrl: "https://api.github.test/",
      fetcher,
      number: 448,
      repo: "example/repository",
      requireKnownValues: false,
      token: "synthetic-github-audit-token",
    });
    const output = formatPrivacyReport(findings);

    expect(output).toBe("PRIVACY GATE: FAIL\nhome_path: 1\nprovenance_missing: 1\n");
    expect(requests).toHaveLength(3);
    expect(requests.at(-1)).toBe(mediaUrl);
    expect(output).not.toContain(syntheticHome);
  });

  test("audits Markdown images with escaped brackets in their descriptions", async () => {
    const syntheticHome = ["", "home", "fixture-person", "escaped-bracket-media"].join("/");
    const media = pngWithCustomMetadata("eXIf", syntheticHome);
    const relativeMedia = "rendered/escaped-bracket-capture";
    const resolvedMedia = `https://github.com/example/repository/${relativeMedia}`;
    const requests: string[] = [];
    const fetcher = async (input: string | URL): Promise<Response> => {
      const url = new URL(input);
      requests.push(url.href);
      if (url.href === resolvedMedia) {
        return new Response(Uint8Array.from(media), { headers: { "content-type": "image/png" } });
      }
      if (url.pathname.endsWith("/issues/448")) {
        return Response.json({
          body: `![escaped \\]](${relativeMedia})`,
          title: "Synthetic issue",
        });
      }
      if (url.pathname.endsWith("/issues/448/comments")) return Response.json([]);
      return new Response(null, { status: 404 });
    };

    const findings = await auditGithubPublication({
      apiUrl: "https://api.github.test/",
      fetcher,
      number: 448,
      repo: "example/repository",
      requireKnownValues: false,
      token: "synthetic-github-audit-token",
    });
    const output = formatPrivacyReport(findings);

    expect(output).toBe("PRIVACY GATE: FAIL\nhome_path: 1\nprovenance_missing: 1\n");
    expect(requests).toHaveLength(3);
    expect(requests.at(-1)).toBe(resolvedMedia);
    expect(output).not.toContain(syntheticHome);
  });

  test("audits HTML media across quoted and parse-error attribute delimiters", async () => {
    const syntheticHome = ["", "home", "fixture-person", "quoted-attribute-media"].join("/");
    const media = pngWithCustomMetadata("eXIf", syntheticHome);
    const mediaPaths = [
      "/user-attachments/assets/quoted-capture",
      "/user-attachments/assets/unquoted-capture",
    ];
    const resolvedMedia = mediaPaths.map((mediaPath) => `https://github.com${mediaPath}`);
    const requests: string[] = [];
    const fetcher = async (input: string | URL): Promise<Response> => {
      const url = new URL(input);
      requests.push(url.href);
      if (resolvedMedia.includes(url.href)) {
        return new Response(Uint8Array.from(media), { headers: { "content-type": "image/png" } });
      }
      if (url.pathname.endsWith("/issues/448")) {
        return Response.json({
          body: [
            `<img title=">" src="${mediaPaths[0]}">`,
            `<img title=unquoted" src="${mediaPaths[1]}">`,
          ].join("\n"),
          title: "Synthetic issue",
        });
      }
      if (url.pathname.endsWith("/issues/448/comments")) return Response.json([]);
      return new Response(null, { status: 404 });
    };

    const findings = await auditGithubPublication({
      apiUrl: "https://api.github.test/",
      fetcher,
      number: 448,
      repo: "example/repository",
      requireKnownValues: false,
      token: "synthetic-github-audit-token",
    });
    const output = formatPrivacyReport(findings);

    expect(output).toBe("PRIVACY GATE: FAIL\nhome_path: 2\nprovenance_missing: 2\n");
    expect(requests).toHaveLength(4);
    expect(requests.slice(-2).sort()).toEqual(resolvedMedia.toSorted());
    expect(output).not.toContain(syntheticHome);
  });

  test("audits slash-delimited HTML media attributes", async () => {
    const syntheticHome = ["", "home", "fixture-person", "slash-attribute-media"].join("/");
    const media = pngWithCustomMetadata("eXIf", syntheticHome);
    const mediaPath = "/user-attachments/assets/slash-capture";
    const resolvedMedia = `https://github.com${mediaPath}`;
    const requests: string[] = [];
    const fetcher = async (input: string | URL): Promise<Response> => {
      const url = new URL(input);
      requests.push(url.href);
      if (url.href === resolvedMedia) {
        return new Response(Uint8Array.from(media), { headers: { "content-type": "image/png" } });
      }
      if (url.pathname.endsWith("/issues/448")) {
        return Response.json({
          body: `<img/src="${mediaPath}">`,
          title: "Synthetic issue",
        });
      }
      if (url.pathname.endsWith("/issues/448/comments")) return Response.json([]);
      return new Response(null, { status: 404 });
    };

    const findings = await auditGithubPublication({
      apiUrl: "https://api.github.test/",
      fetcher,
      number: 448,
      repo: "example/repository",
      requireKnownValues: false,
      token: "synthetic-github-audit-token",
    });
    const output = formatPrivacyReport(findings);

    expect(output).toBe("PRIVACY GATE: FAIL\nhome_path: 1\nprovenance_missing: 1\n");
    expect(requests).toHaveLength(3);
    expect(requests.at(-1)).toBe(resolvedMedia);
    expect(output).not.toContain(syntheticHome);
  });

  test("audits every extensionless source srcset candidate", async () => {
    const syntheticHome = ["", "home", "fixture-person", "srcset-media"].join("/");
    const media = pngWithCustomMetadata("eXIf", syntheticHome);
    const mediaUrls = [
      "https://github.com/example/repository/rendered/srcset-one",
      "https://github.com/example/repository/rendered/srcset-two",
    ];
    const requests: string[] = [];
    const fetcher = async (input: string | URL): Promise<Response> => {
      const url = new URL(input);
      requests.push(url.href);
      if (mediaUrls.includes(url.href)) {
        return new Response(Uint8Array.from(media), { headers: { "content-type": "image/png" } });
      }
      if (url.pathname.endsWith("/issues/448")) {
        return Response.json({
          body: `<picture><source srcset="${mediaUrls[0]} 1x, ${mediaUrls[1]} 2x"></picture>`,
          title: "Synthetic issue",
        });
      }
      if (url.pathname.endsWith("/issues/448/comments")) return Response.json([]);
      return new Response(null, { status: 404 });
    };

    const findings = await auditGithubPublication({
      apiUrl: "https://api.github.test/",
      fetcher,
      number: 448,
      repo: "example/repository",
      requireKnownValues: false,
      token: "synthetic-github-audit-token",
    });
    const output = formatPrivacyReport(findings);

    expect(output).toBe("PRIVACY GATE: FAIL\nhome_path: 2\nprovenance_missing: 2\n");
    expect(requests).toHaveLength(4);
    expect(requests.slice(-2).sort()).toEqual(mediaUrls.toSorted());
    expect(output).not.toContain(syntheticHome);
  });

  test("audits relative reference-style Markdown images", async () => {
    const syntheticHome = ["", "home", "fixture-person", "reference-media"].join("/");
    const media = pngWithCustomMetadata("eXIf", syntheticHome);
    const relativeMedia = "rendered/reference-capture";
    const resolvedMedia = `https://github.com/example/repository/${relativeMedia}`;
    const requests: string[] = [];
    const fetcher = async (input: string | URL): Promise<Response> => {
      const url = new URL(input);
      requests.push(url.href);
      if (url.href === resolvedMedia) {
        return new Response(Uint8Array.from(media), { headers: { "content-type": "image/png" } });
      }
      if (url.pathname.endsWith("/issues/448")) {
        return Response.json({
          body: `![reference][capture]\n\n[capture]: ${relativeMedia}`,
          title: "Synthetic issue",
        });
      }
      if (url.pathname.endsWith("/issues/448/comments")) return Response.json([]);
      return new Response(null, { status: 404 });
    };

    const findings = await auditGithubPublication({
      apiUrl: "https://api.github.test/",
      fetcher,
      number: 448,
      repo: "example/repository",
      requireKnownValues: false,
      token: "synthetic-github-audit-token",
    });
    const output = formatPrivacyReport(findings);

    expect(output).toBe("PRIVACY GATE: FAIL\nhome_path: 1\nprovenance_missing: 1\n");
    expect(requests).toHaveLength(3);
    expect(requests.at(-1)).toBe(resolvedMedia);
    expect(output).not.toContain(syntheticHome);
  });

  test("audits escaped reference labels in Markdown images", async () => {
    const syntheticHome = ["", "home", "fixture-person", "escaped-reference-media"].join("/");
    const media = pngWithCustomMetadata("eXIf", syntheticHome);
    const mediaPath = "/user-attachments/assets/escaped-reference-capture";
    const resolvedMedia = `https://github.com${mediaPath}`;
    const requests: string[] = [];
    const fetcher = async (input: string | URL): Promise<Response> => {
      const url = new URL(input);
      requests.push(url.href);
      if (url.href === resolvedMedia) {
        return new Response(Uint8Array.from(media), { headers: { "content-type": "image/png" } });
      }
      if (url.pathname.endsWith("/issues/448")) {
        return Response.json({
          body: `![alt][a\\]b]\n\n[a\\]b]: ${mediaPath}`,
          title: "Synthetic issue",
        });
      }
      if (url.pathname.endsWith("/issues/448/comments")) return Response.json([]);
      return new Response(null, { status: 404 });
    };

    const findings = await auditGithubPublication({
      apiUrl: "https://api.github.test/",
      fetcher,
      number: 448,
      repo: "example/repository",
      requireKnownValues: false,
      token: "synthetic-github-audit-token",
    });
    const output = formatPrivacyReport(findings);

    expect(output).toBe("PRIVACY GATE: FAIL\nhome_path: 1\nprovenance_missing: 1\n");
    expect(requests).toHaveLength(3);
    expect(requests.at(-1)).toBe(resolvedMedia);
    expect(output).not.toContain(syntheticHome);
  });

  test("audits multiline reference destinations in Markdown images", async () => {
    const syntheticHome = ["", "home", "fixture-person", "multiline-reference-media"].join("/");
    const media = pngWithCustomMetadata("eXIf", syntheticHome);
    const mediaPath = "/user-attachments/assets/multiline-reference-capture";
    const resolvedMedia = `https://github.com${mediaPath}`;
    const requests: string[] = [];
    const fetcher = async (input: string | URL): Promise<Response> => {
      const url = new URL(input);
      requests.push(url.href);
      if (url.href === resolvedMedia) {
        return new Response(Uint8Array.from(media), { headers: { "content-type": "image/png" } });
      }
      if (url.pathname.endsWith("/issues/448")) {
        return Response.json({
          body: `![evidence][capture]\n\n[capture]:\n ${mediaPath}`,
          title: "Synthetic issue",
        });
      }
      if (url.pathname.endsWith("/issues/448/comments")) return Response.json([]);
      return new Response(null, { status: 404 });
    };

    const findings = await auditGithubPublication({
      apiUrl: "https://api.github.test/",
      fetcher,
      number: 448,
      repo: "example/repository",
      requireKnownValues: false,
      token: "synthetic-github-audit-token",
    });
    const output = formatPrivacyReport(findings);

    expect(output).toBe("PRIVACY GATE: FAIL\nhome_path: 1\nprovenance_missing: 1\n");
    expect(requests).toHaveLength(3);
    expect(requests.at(-1)).toBe(resolvedMedia);
    expect(output).not.toContain(syntheticHome);
  });

  test("fetches entity-encoded GitHub media references for inspection", async () => {
    const syntheticHome = ["", "home", "fixture-person", "encoded-media"].join("/");
    const media = pngWithCustomMetadata("eXIf", syntheticHome);
    const requests: string[] = [];
    const encodedMedia = "&#104;&amp;#116;&#116;&#112;&#115;&amp;colon;&sol;&sol;github.com/example/repository/assets/encoded.png";
    const fetcher = async (input: string | URL): Promise<Response> => {
      const url = new URL(input);
      requests.push(url.href);
      if (url.hostname === "github.com") {
        return new Response(Uint8Array.from(media), { headers: { "content-type": "image/png" } });
      }
      if (url.pathname.endsWith("/issues/448")) {
        return Response.json({ body: `<img src="${encodedMedia}">`, title: "Synthetic issue" });
      }
      if (url.pathname.endsWith("/issues/448/comments")) return Response.json([]);
      return new Response(null, { status: 404 });
    };

    const findings = await auditGithubPublication({
      apiUrl: "https://api.github.test/",
      fetcher,
      number: 448,
      repo: "example/repository",
      requireKnownValues: false,
      token: "synthetic-github-audit-token",
    });
    const output = formatPrivacyReport(findings);

    expect(output).toBe("PRIVACY GATE: FAIL\nhome_path: 1\nprovenance_missing: 1\n");
    expect(requests).toHaveLength(3);
    expect(requests.at(-1)).toBe("https://github.com/example/repository/assets/encoded.png");
    expect(output).not.toContain(syntheticHome);
    expect(output).not.toContain(encodedMedia);
  });

  test("resolves relative GitHub media references before trusted-host inspection", async () => {
    const syntheticHome = ["", "home", "fixture-person", "relative-media"].join("/");
    const media = pngWithCustomMetadata("eXIf", syntheticHome);
    const authorizationKey = ["author", "ization"].join("") as "authorization";
    const githubAuthorization = ["Bearer", "synthetic-github-audit-token"].join(" ");
    const requests: Array<{ authorization: string | null; url: string }> = [];
    const fetcher = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input);
      requests.push({
        authorization: new Headers(init?.headers).get("authorization"),
        url: url.href,
      });
      if (url.hostname === "github.com" || url.hostname === "raw.githubusercontent.com") {
        return new Response(Uint8Array.from(media), { headers: { "content-type": "image/png" } });
      }
      if (url.pathname.endsWith("/issues/448")) {
        return Response.json({
          body: [
            "![root relative](/user-attachments/assets/capture.png)",
            '<img src="//raw.githubusercontent.com/example/repository/main/capture.png">',
            "![blocked](//127.0.0.2/private.png)",
          ].join("\n"),
          title: "Synthetic issue",
        });
      }
      if (url.pathname.endsWith("/issues/448/comments")) return Response.json([]);
      return new Response(null, { status: 404 });
    };

    const findings = await auditGithubPublication({
      apiUrl: "https://api.github.test/",
      fetcher,
      number: 448,
      repo: "example/repository",
      requireKnownValues: false,
      token: "synthetic-github-audit-token",
    });
    const output = formatPrivacyReport(findings);

    expect(output).toBe("PRIVACY GATE: FAIL\nhome_path: 2\ninspection_error: 1\nprovenance_missing: 2\n");
    expect(requests).toHaveLength(4);
    expect(requests).toContainEqual({
      [authorizationKey]: githubAuthorization,
      url: "https://github.com/user-attachments/assets/capture.png",
    });
    expect(requests).toContainEqual({
      [authorizationKey]: null,
      url: "https://raw.githubusercontent.com/example/repository/main/capture.png",
    });
    expect(requests.some((request) => request.url.includes("127.0.0.2"))).toBe(false);
    expect(output).not.toContain(syntheticHome);
  });

  test("fails the GitHub audit closed when authentication is unavailable", async () => {
    let requestCount = 0;
    const findings = await auditGithubPublication({
      fetcher: async () => {
        requestCount += 1;
        return new Response(null, { status: 500 });
      },
      number: 456,
      repo: "example/repository",
      requireKnownValues: false,
      token: "",
    });

    expect(formatPrivacyReport(findings)).toBe("PRIVACY GATE: FAIL\nconfiguration_error: 1\n");
    expect(requestCount).toBe(0);
  });

  test("blocks untrusted publication media URLs before network access", async () => {
    const requests: string[] = [];
    const fetcher = async (input: string | URL): Promise<Response> => {
      const url = new URL(input);
      requests.push(url.href);
      if (url.pathname.endsWith("/issues/448")) {
        return Response.json({ body: "![evidence](http://127.0.0.2/private.png)" });
      }
      if (url.pathname.endsWith("/issues/448/comments")) return Response.json([]);
      return new Response(null, { status: 500 });
    };

    const findings = await auditGithubPublication({
      apiUrl: "https://api.github.test/",
      fetcher,
      number: 448,
      repo: "example/repository",
      requireKnownValues: false,
      token: "synthetic-github-audit-token",
    });

    expect(formatPrivacyReport(findings)).toBe("PRIVACY GATE: FAIL\ninspection_error: 1\n");
    expect(requests).toHaveLength(2);
    expect(requests.every((url) => url.startsWith("https://api.github.test/"))).toBe(true);
  });
});

describe("publication range resolution", () => {
  const identity = { GIT_AUTHOR_NAME: "Fixture Tool", GIT_COMMITTER_NAME: "Fixture Tool",
    GIT_AUTHOR_EMAIL: ["noreply", "fixture.invalid"].join("@"),
    GIT_COMMITTER_EMAIL: ["noreply", "fixture.invalid"].join("@"),
    GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z" };

  async function git(repo: string, ...args: string[]): Promise<string> {
    const result = await runPrivacyTestProcess({ cmd: ["git", "-C", repo, ...args],
      env: { ...process.env, ...identity }, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  }

  async function fixture(shallow = false) {
    const root = mkdtempSync(join(tmpdir(), "llv-privacy-range-"));
    temporaryDirectories.push(root);
    const source = join(root, "source");
    const candidate = join(root, "candidate");
    mkdirSync(source);
    await git(source, "init", "--quiet", "-b", "main");
    await git(source, "commit", "--allow-empty", "--quiet", "-m", "baseline");
    const fork = await git(source, "rev-parse", "HEAD");
    await git(source, "checkout", "--quiet", "-b", "feature");
    writeFileSync(join(source, "publication.txt"), "Synthetic publication.\n");
    await git(source, "add", ".");
    await git(source, "commit", "--quiet", "-m", "candidate work");
    await git(source, "clone", "--quiet", "--single-branch", "--branch", "feature",
      ...(shallow ? ["--depth", "1"] : []), pathToFileURL(source).href, candidate);
    await git(source, "checkout", "--quiet", "main");
    // This protected-base-only violation must never become a candidate finding.
    await git(source, "commit", "--allow-empty", "--quiet", "-m",
      `base advances ${["base-only", "personal.dev"].join("@")}`);
    const base = await git(source, "rev-parse", "HEAD");
    return { source, candidate, base, fork };
  }

  async function inspect(candidate: string, base: string) {
    return runGateArguments(["--repository", candidate, "--require-known-values", "--check-commits", "--base", base], {
      LLV_PRIVACY_KNOWN_VALUES: "synthetic protected marker",
      LLV_PRIVACY_KNOWN_VALUES_FILE: "", LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: "",
      LLV_PRIVACY_KNOWN_VALUES_FORMAT: "plain",
    });
  }

  test("fetches a missing newer base in the candidate and reports the merge base", async () => {
    const { candidate, base, fork } = await fixture();
    const before = await inspect(candidate, fork);
    expect(before.exitCode).toBe(0);
    expect(before.stdout.toString()).toBe("PRIVACY GATE: PASS\n");
    const result = await inspect(candidate, base);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(`PRIVACY GATE: PASS\npublication_range: base is not an ancestor of HEAD; inspecting from merge-base ${fork}\n`);
    expect(result.stderr.toString()).toBe("");
    expect(await git(candidate, "rev-parse", "--verify", `${base}^{commit}`)).toBe(base);
    // A restart must resolve the same range from the objects just fetched.
    const again = await inspect(candidate, base);
    expect(again.exitCode).toBe(0);
    expect(again.stdout.toString()).toBe(result.stdout.toString());
    await git(candidate, "merge", "--quiet", "--no-ff", "-m", "merge protected base", base);
    const updated = await inspect(candidate, base);
    expect(updated.exitCode).toBe(0);
    expect(updated.stdout.toString()).toBe(before.stdout.toString());
  }, 15000);

  test("preserves file, message and merge boundary findings on a behind branch", async () => {
    const { candidate, base, fork } = await fixture();
    const address = ["someone", "personal.dev"].join("@");
    writeFileSync(join(candidate, "publication.txt"), address + "\n");
    await git(candidate, "add", ".");
    const result = await runPrivacyTestProcess({ cmd: ["git", "-C", candidate, "commit", "--quiet", "-m", `candidate ${address}`],
      env: { ...process.env, ...identity, GIT_AUTHOR_EMAIL: address }, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode).toBe(0);
    const current = await inspect(candidate, fork);
    const behind = await inspect(candidate, base);
    expect(current.exitCode).toBe(1);
    expect(behind.exitCode).toBe(1);
    const notice = `publication_range: base is not an ancestor of HEAD; inspecting from merge-base ${fork}\n`;
    expect(behind.stdout.toString().replace(notice, "")).toBe(current.stdout.toString());
    expect(behind.stdout.toString()).toContain("email_address: 3\n");
    expect(behind.stdout.toString()).toContain("commit_message:");
    expect(behind.stdout.toString()).toContain("merge_boundary:");
    expect(behind.stdout.toString()).not.toContain(address);
    await git(candidate, "merge", "--quiet", "--no-ff", "-m", "merge protected base", base);
    const updated = await inspect(candidate, base);
    expect(updated.exitCode).toBe(1);
    expect(updated.stdout.toString()).toBe(current.stdout.toString());
  }, 15000);

  test("fetches shallow history before inspecting all candidate commits", async () => {
    const { source, candidate, base } = await fixture(true);
    await git(source, "checkout", "--quiet", "feature");
    await git(source, "commit", "--allow-empty", "--quiet", "-m", "synthetic protected marker");
    await git(source, "commit", "--allow-empty", "--quiet", "-m", "clean tip");
    await git(candidate, "fetch", "--quiet", "--depth", "1", "origin", "feature");
    await git(candidate, "checkout", "--quiet", "--detach", "FETCH_HEAD");
    const result = await inspect(candidate, base);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toContain("known_value: 1\n");
    expect(result.stdout.toString()).not.toContain("range unreadable");
    expect(await git(candidate, "rev-parse", "--is-shallow-repository")).toBe("false");
  }, 15000);

  test("fails closed when a successful unshallow fetch leaves a shallow origin boundary", async () => {
    const root = mkdtempSync(join(tmpdir(), "llv-privacy-shallow-origin-"));
    temporaryDirectories.push(root);
    const source = join(root, "source");
    const origin = join(root, "origin");
    const candidate = join(root, "candidate");
    mkdirSync(source);
    await git(source, "init", "--quiet", "-b", "protected");
    await git(source, "commit", "--allow-empty", "--quiet", "-m", "fork");
    const fork = await git(source, "rev-parse", "HEAD");
    await git(source, "commit", "--allow-empty", "--quiet", "-m", "protected advance");
    const base = await git(source, "rev-parse", "HEAD");
    await git(source, "checkout", "--quiet", "--orphan", "feature");
    const address = ["hidden", "personal.dev"].join("@");
    await git(source, "commit", "--allow-empty", "--quiet", "-m", `hidden ${address}`);
    await git(source, "commit", "--allow-empty", "--quiet", "-m", "synthetic protected marker");
    await git(source, "commit", "--allow-empty", "--quiet", "-m", "feature work");
    await git(source, "merge", "--quiet", "--no-ff", "--allow-unrelated-histories", "-m", "merge protected fork", fork);
    const head = await git(source, "rev-parse", "HEAD");

    const completeCandidate = join(root, "complete-candidate");
    await git(source, "clone", "--quiet", "--single-branch", "--branch", "feature", pathToFileURL(source).href, completeCandidate);
    const complete = await inspect(completeCandidate, base);
    expect(complete.exitCode).toBe(1);
    expect(complete.stdout.toString()).toContain("known_value: 1\n");
    expect(complete.stdout.toString()).toContain("email_address: 1\n");
    expect(complete.stdout.toString()).not.toContain(address);

    await git(source, "clone", "--quiet", "--no-single-branch", "--depth=2", pathToFileURL(source).href, origin);
    await git(origin, "symbolic-ref", "HEAD", "refs/heads/feature");
    await git(source, "clone", "--quiet", "--single-branch", "--branch", "feature", "--depth=1",
      pathToFileURL(origin).href, candidate);
    expect(await git(origin, "rev-parse", "--is-shallow-repository")).toBe("true");
    expect(await git(candidate, "rev-parse", "--is-shallow-repository")).toBe("true");

    const result = await inspect(candidate, base);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toContain("publication_range: unreadable: candidate history remains shallow after fetch from origin\n");
    expect(result.stdout.toString()).toContain("inspection_error: 1\n");
    expect(result.stdout.toString()).not.toContain("configuration_error:");
    expect(result.stdout.toString()).not.toContain("known_value:");
    expect(result.stdout.toString()).not.toContain(address);
    expect(await git(candidate, "rev-parse", "--is-shallow-repository")).toBe("true");
    expect(await git(candidate, "rev-parse", "HEAD")).toBe(head);
  }, 15000);

  test("fails closed when shallow candidate history cannot be fetched", async () => {
    const { candidate, fork } = await fixture(true);
    await git(candidate, "remote", "set-url", "origin", join(candidate, "missing-origin"));
    const result = await inspect(candidate, "HEAD");
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toContain("publication_range: unreadable: candidate history unavailable after fetch from origin\n");
    expect(result.stdout.toString()).not.toContain(fork);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test("fails closed for unrelated histories", async () => {
    const { candidate } = await fixture();
    const tree = await git(candidate, "rev-parse", "HEAD^{tree}");
    const unrelated = await git(candidate, "commit-tree", tree, "-m", "unrelated baseline");
    const result = await inspect(candidate, unrelated);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toContain("publication_range: unreadable: no readable common ancestor between base and candidate HEAD\n");
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test("does not fetch a revision supplied as an option or refspec", async () => {
    const { candidate } = await fixture();
    const before = await git(candidate, "show-ref");
    for (const base of ["-upload-pack=hostile", "HEAD:refs/heads/injected"]) {
      const result = await inspect(candidate, base);
      expect(result.exitCode).toBe(1);
      expect(result.stdout.toString()).toContain("publication_range: unreadable: requested base cannot be resolved as a commit\n");
      expect(result.stdout.toString()).not.toContain(base);
      expect(result.stderr.toString()).toBe("");
    }
    expect(await git(candidate, "show-ref")).toBe(before);
  }, 15000);

  test("fails clearly when the requested object cannot be fetched", async () => {
    const { candidate } = await fixture();
    const missing = "f".repeat(40);
    const result = await inspect(candidate, missing);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toContain("publication_range: unreadable: requested base object unavailable after fetch from origin\n");
    expect(result.stdout.toString()).toContain("commit_message: range unreadable");
    expect(result.stdout.toString()).toContain("merge_boundary: range unreadable");
    expect(result.stderr.toString()).toBe("");
  }, 15000);
});

describe("commitMessageFindings", () => {
  async function createCommitMessageFixture(): Promise<string> {
    const repo = mkdtempSync(join(tmpdir(), "llv-privacy-commit-template-"));
    temporaryDirectories.push(repo);
    await runPrivacyTestProcess({ cmd: ["git", "init", "-b", "main", repo], stderr: "pipe", stdout: "pipe" });
    await runPrivacyTestProcess({ cmd: ["git", "-C", repo, "config", "user.email", "test@example.com"], stderr: "pipe", stdout: "pipe" });
    await runPrivacyTestProcess({ cmd: ["git", "-C", repo, "config", "user.name", "Test"], stderr: "pipe", stdout: "pipe" });
    writeFileSync(join(repo, "init.txt"), "init");
    await runPrivacyTestProcess({ cmd: ["git", "-C", repo, "add", "."], stderr: "pipe", stdout: "pipe" });
    await runPrivacyTestProcess({ cmd: ["git", "-C", repo, "commit", "-m", "init"], stderr: "pipe", stdout: "pipe" });
    await runPrivacyTestProcess({ cmd: ["git", "-C", repo, "checkout", "-b", "feature"], stderr: "pipe", stdout: "pipe" });
    return repo;
  }

  // This immutable bootstrap has no assertions or varied inputs. Each test
  // receives an independent copy and performs its own real commits and reads.
  let commitMessageFixture: Promise<string> | undefined;
  async function gitRepo(): Promise<string> {
    const template = await (commitMessageFixture ??= createCommitMessageFixture());
    const repo = mkdtempSync(join(tmpdir(), "llv-privacy-commit-"));
    temporaryDirectories.push(repo);
    cpSync(template, repo, { recursive: true });
    return repo;
  }

  async function commit(repo: string, message: string): Promise<void> {
    writeFileSync(join(repo, `${Date.now()}.txt`), "x");
    await runPrivacyTestProcess({ cmd: ["git", "-C", repo, "add", "."], stderr: "pipe", stdout: "pipe" });
    await runPrivacyTestProcess({ cmd: ["git", "-C", repo, "commit", "-m", message], stderr: "pipe", stdout: "pipe" });
  }

  async function git(repo: string, ...arguments_: string[]): Promise<string> {
    const result = await runPrivacyTestProcess({
      cmd: ["git", "-C", repo, ...arguments_],
      stderr: "pipe",
      stdout: "pipe",
    });
    return result.stdout.toString();
  }

  /* A commit whose message git records EXACTLY as given. `git commit -m` cleans
     the message up and ends it with a newline; `commit-tree` writes what it is
     handed, which is how a message with no terminal newline reaches a branch. */
  async function rawCommit(repo: string, message: string): Promise<string> {
    const tree = (await git(repo, "rev-parse", "HEAD^{tree}")).trim();
    const parent = (await git(repo, "rev-parse", "HEAD")).trim();
    const result = await runPrivacyTestProcess({
      cmd: ["git", "-C", repo, "commit-tree", tree, "-p", parent],
      stderr: "pipe",
      stdin: new TextEncoder().encode(message),
      stdout: "pipe",
    });
    expect(result.exitCode).toBe(0);
    const commit = result.stdout.toString().trim();
    await runGit(repo, ["update-ref", "refs/heads/feature", commit]);
    return commit;
  }

  /* The footer `git cherry-pick -x` appends, spelled out where a test needs the
     shape without performing the pick. */
  const cherryPickLine = `(cherry picked from commit ${"0123456789abcdef".repeat(2) + "01234567"})`;

  test("flags a personal email in a Co-Authored-By trailer", async () => {
    const repo = await gitRepo();
    const localPart = "someone";
    const domain = "personal.dev";
    await commit(repo, `feat: something\n\nCo-Authored-By: Someone <${localPart}@${domain}>`);
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("email_address")).toBe(true);
  });

  test("flags a home path in a commit message", async () => {
    const repo = await gitRepo();
    const segment = ["home", "operator"].join("/");
    await commit(repo, `fix: update path /${segment}/project/file.ts`);
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("home_path")).toBe(true);
  });

  test("passes when commit messages contain no sensitive data", async () => {
    const repo = await gitRepo();
    await commit(repo, "feat: add feature X");
    await commit(repo, "fix: resolve edge case in Y");
    const findings = commitMessageFindings(repo, "main");
    expect(findings.size).toBe(0);
  });

  test("a vendor no-reply attribution trailer is machine attribution, not a person", async () => {
    /* The commit trailer every agent-written commit here carries. It names a
       tool and identifies nobody, and it is on 13 commits of one branch — so
       flagging it would mean either rewriting history on every branch or
       teaching everyone that a red privacy gate is normal. */
    const repo = await gitRepo();
    const vendor = ["noreply", "vendor.example.com"].join("@");
    await commit(repo, `feat: something\n\nCo-Authored-By: Some Model <${vendor}>`);
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("email_address")).toBe(false);
  });

  test("the forge support role address is exempt in a sign-off trailer", async () => {
    const repo = await gitRepo();
    const forgeRole = ["support", "github.com"].join("@");
    await commit(
      repo,
      `chore: refresh dependencies\n\nSigned-Off-By: Dependency Tool <${forgeRole}>`,
    );
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("email_address")).toBe(false);
  });

  test("the forge role exemption preserves another address on the trailer line", async () => {
    const repo = await gitRepo();
    const forgeRole = ["support", "github.com"].join("@");
    const otherAddress = ["someone", "personal.example"].join("@");
    await commit(
      repo,
      `chore: refresh dependencies\n\nSigned-Off-By: ${otherAddress} Dependency Tool <${forgeRole}>`,
    );
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("email_address")).toBe(true);
  });

  test("the forge role exemption preserves other private trailer content", async () => {
    const repo = await gitRepo();
    const forgeRole = ["support", "github.com"].join("@");
    const syntheticHome = ["", "home", "fixture-person", "records"].join("/");
    const syntheticCredential =
      ["api", "token"].join("_") + "=synthetic-test-value-1234567890";
    await commit(
      repo,
      `chore: refresh dependencies\n\nSigned-Off-By: ${syntheticHome} ${syntheticCredential} Dependency Tool <${forgeRole}>`,
    );
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("credential")).toBe(true);
    expect(findings.has("home_path")).toBe(true);
    expect(findings.has("email_address")).toBe(false);
  });

  test("the forge support role address remains flagged in the commit body", async () => {
    const repo = await gitRepo();
    const forgeRole = ["support", "github.com"].join("@");
    await commit(
      repo,
      `fix: document the dependency report\n\nSigned-Off-By: Dependency Tool <${forgeRole}>\n\nThe quoted line above came from the report body.`,
    );
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("email_address")).toBe(true);
  });

  test("a support role address on another domain remains flagged in a trailer", async () => {
    const repo = await gitRepo();
    const otherRole = ["support", "forge.example.com"].join("@");
    await commit(
      repo,
      `chore: refresh dependencies\n\nSigned-Off-By: Dependency Tool <${otherRole}>`,
    );
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("email_address")).toBe(true);
  });

  test("an account-form no-reply address remains flagged in a trailer", async () => {
    const repo = await gitRepo();
    const accountAddress = [
      "4242+fixture-account",
      "users.noreply.github.com",
    ].join("@");
    await commit(
      repo,
      `chore: refresh dependencies\n\nSigned-Off-By: Dependency Tool <${accountAddress}>`,
    );
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("email_address")).toBe(true);
  });

  test("a GitHub no-reply address is still an account handle and is still flagged", async () => {
    /* The carve-out is the LOCAL PART being exactly noreply, and this is why:
       `<id>+<handle>@users.noreply.github.com` reads as a no-reply address and
       is an account handle with a number in front of it. */
    const repo = await gitRepo();
    const handle = ["4242+someone", "users.noreply.github.com"].join("@");
    await commit(repo, `feat: something\n\nCo-Authored-By: Someone <${handle}>`);
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("email_address")).toBe(true);
  });

  test("the carve-out is the trailer only, never the body", async () => {
    /* A no-reply address written into prose is not attribution, and the
       exemption must not follow it there. */
    const repo = await gitRepo();
    const vendor = ["noreply", "vendor.example.com"].join("@");
    await commit(repo, `fix: reported by ${vendor} in the incident thread`);
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("email_address")).toBe(true);
  });

  test("a trailer-shaped line in the body stays body prose", async () => {
    /* The first round filtered every line that looked like a trailer wherever
       it sat, so an address quoted into the body left the scan with it. Git
       reads a trailer block as the final paragraph, and this address is not
       in it. */
    const repo = await gitRepo();
    const vendor = ["noreply", "vendor.example.com"].join("@");
    await commit(
      repo,
      `fix: quote the incident report\n\nThe report reads:\nSigned-off-by: Some Person <${vendor}>\nand the thread continues below.`,
    );
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("email_address")).toBe(true);
  });

  test("a quoted local part in the commit body is an address", async () => {
    /* Commit message detection could not see a quoted mailbox at all, so
       writing the local part in quotes cleared the gate outright. */
    const repo = await gitRepo();
    const quoted = ['"some one"', "personal.example"].join("@");
    await commit(repo, `fix: reported by ${quoted} in the incident thread`);
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("email_address")).toBe(true);
  });

  test("a quoted local part on the exempt trailer line is an address", async () => {
    const repo = await gitRepo();
    const forgeRole = ["support", "github.com"].join("@");
    const quoted = ['"some one"', "personal.example"].join("@");
    await commit(
      repo,
      `chore: refresh dependencies\n\nSigned-Off-By: ${quoted} Dependency Tool <${forgeRole}>`,
    );
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("email_address")).toBe(true);
  });

  test("a quoted forge role local part is still an address", async () => {
    /* Quoting is not the form the forge signs off with, and reading it as the
       same mailbox would mean unquoting RFC 5322 inside a gate that fails
       closed. */
    const repo = await gitRepo();
    const quotedRole = ['"support"', "github.com"].join("@");
    await commit(
      repo,
      `chore: refresh dependencies\n\nSigned-Off-By: Dependency Tool <${quotedRole}>`,
    );
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("email_address")).toBe(true);
  });

  test("a trailer that is not machine attribution keeps its address", async () => {
    const repo = await gitRepo();
    const forgeRole = ["support", "github.com"].join("@");
    await commit(
      repo,
      `chore: refresh dependencies\n\nReported-By: Dependency Tool <${forgeRole}>`,
    );
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("email_address")).toBe(true);
  });

  test("a folded trailer continuation keeps its address", async () => {
    /* Git folds a value onto a following indented line; the exemption reads
       the trailer that starts its own line and nothing else. */
    const repo = await gitRepo();
    const forgeRole = ["support", "github.com"].join("@");
    await commit(
      repo,
      `chore: refresh dependencies\n\nSigned-Off-By: Dependency Tool\n <${forgeRole}>`,
    );
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("email_address")).toBe(true);
  });

  test("a cherry-picked attribution trailer is still inside the trailer block", async () => {
    /* `git cherry-pick -x` writes its own line into the trailer block it
       copies, and git keeps reading that block as one. Requiring every line of
       the final paragraph to be `Token: value` discarded the whole block
       instead, so the standing agent trailer became a finding and a branch
       carrying a cherry-pick could only clear a required check by removing a
       trailer AGENTS.md forbids removing. */
    const repo = await gitRepo();
    const vendor = ["noreply", "vendor.example.com"].join("@");
    await git(repo, "checkout", "-b", "source");
    await commit(repo, `feat: something\n\nCo-Authored-By: Some Model <${vendor}>`);
    const picked = (await git(repo, "rev-parse", "HEAD")).trim();
    await git(repo, "checkout", "feature");
    await git(repo, "cherry-pick", "-x", picked);

    const message = await git(repo, "log", "--format=%B", "-1", "HEAD");
    expect(message).toContain("(cherry picked from commit ");
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("email_address")).toBe(false);
  });

  test("a cherry-pick line does not turn body prose into a trailer block", async () => {
    const repo = await gitRepo();
    const vendor = ["noreply", "vendor.example.com"].join("@");
    await commit(
      repo,
      `fix: quote the report\n\nThe report reads:\nCo-Authored-By: Some Model <${vendor}>\n${cherryPickLine}`,
    );
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("email_address")).toBe(true);
  });

  test("the forge's own co-author paragraph does not demote the trailer above it", async () => {
    /* A squash merge writes the pull request's commits into one message and
       appends its own co-author paragraph behind a horizontal rule. Reading
       only the message's last paragraph left every trailer the forge wrote
       above that rule outside the block. */
    const repo = await gitRepo();
    const vendor = ["noreply", "vendor.example.com"].join("@");
    await commit(
      repo,
      `feat: something (#1)\n\nA body paragraph.\n\nCo-Authored-By: Some Model <${vendor}>\n\n---------\n\nCo-authored-by: Some Model <${vendor}>`,
    );
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("email_address")).toBe(false);
  });

  test("a squashed pull request keeps the trailer block of every commit in it", async () => {
    const repo = await gitRepo();
    const vendor = ["noreply", "vendor.example.com"].join("@");
    await commit(
      repo,
      `feat: two things (#2)\n\n* feat: the first thing\n\nFirst body.\n\nCo-Authored-By: Some Model <${vendor}>\n\n* feat: the second thing\n\nSecond body.\n\nCo-Authored-By: Some Model <${vendor}>\n\n---------\n\nCo-authored-by: Some Model <${vendor}>`,
    );
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("email_address")).toBe(false);
  });

  test("neither concatenation shape launders a person", async () => {
    const repo = await gitRepo();
    const person = ["someone", "personal.dev"].join("@");
    const vendor = ["noreply", "vendor.example.com"].join("@");
    await commit(repo, `feat: something\n\nCo-Authored-By: Someone <${person}>\n${cherryPickLine}`);
    await commit(
      repo,
      `feat: something (#3)\n\n* feat: the first thing\n\nCo-Authored-By: Someone <${person}>\n\n---------\n\nCo-authored-by: Some Model <${vendor}>`,
    );
    const findings = commitMessageFindings(repo, "main");
    expect(findings.get("email_address")).toBe(2);
  });

  test("a bullet after a trailer paragraph is not a squashed message", async () => {
    /* The bullets only mark embedded messages when the text is the forge's
       concatenation, which it marks by bulleting the paragraph right after the
       title. A body that merely holds a list is one message with one trailer
       block, and this address is not in it. */
    const repo = await gitRepo();
    const forgeRole = ["support", "github.com"].join("@");
    await commit(
      repo,
      `fix: document the dependency report\n\nSigned-Off-By: Dependency Tool <${forgeRole}>\n\n* the line above came from the report body`,
    );
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("email_address")).toBe(true);
  });

  test("the review exempts a detected address rather than skipping text", () => {
    const forgeRole = ["support", "github.com"].join("@");
    const trailer = commitMessageAddressReview(
      `chore: refresh dependencies\n\nSigned-off-by: Dependency Tool <${forgeRole}>`,
    );
    expect(trailer.exempt).toEqual([forgeRole]);
    expect(trailer.attributable).toEqual([]);

    /* The same address in the body is detected by the same scan and stays
       attributable: nothing is removed from the message, the exemption is
       subtracted from what the scan reported. */
    const body = commitMessageAddressReview(`chore: write to ${forgeRole} about it`);
    expect(body.exempt).toEqual([]);
    expect(body.attributable).toEqual([forgeRole]);
  });

  test("ignores resource_identifier and transcript_content classes", async () => {
    const repo = await gitRepo();
    const uuid = ["550e8400", "e29b", "41d4", "a716", "446655440000"].join("-");
    await commit(repo, `fix: handle ${uuid} correctly`);
    const findings = commitMessageFindings(repo, "main");
    expect(findings.has("resource_identifier")).toBe(false);
  });

  test("a message already on the protected base is not this branch's surface", async () => {
    /* #1315. The range was `base...HEAD`, and to `git log` three dots are the
       SYMMETRIC difference — not the ancestry cut they are to `git diff` — so
       a branch that was merely BEHIND the base inherited every message the
       base had gained since the fork. The finding named a commit this branch
       did not write and cannot change, and no push it could make would clear
       it. */
    const repo = await gitRepo();
    const person = ["someone", "personal.dev"].join("@");
    await runGit(repo, ["commit", "--allow-empty", "--quiet", "-m", "feat: the branch's own work"]);
    await runGit(repo, ["checkout", "--quiet", "main"]);
    await runGit(repo, ["commit", "--allow-empty", "--quiet", "-m", `fix: write to ${person} about it`]);
    await runGit(repo, ["checkout", "--quiet", "feature"]);

    expect(commitMessageFindings(repo, "main").size).toBe(0);
  });

  test("the same message on the branch's own commit is still flagged", async () => {
    /* The other half of the range: narrowing it must not stop reading what the
       branch does publish. */
    const repo = await gitRepo();
    const person = ["someone", "personal.dev"].join("@");
    await runGit(repo, ["commit", "--allow-empty", "--quiet", "-m", `fix: write to ${person} about it`]);

    expect(commitMessageFindings(repo, "main").get("email_address")).toBe(1);
  });

  test("names the commit and the field for every message it flags", async () => {
    const repo = await gitRepo();
    const person = ["someone", "personal.dev"].join("@");
    const segment = ["home", "fixture-person"].join("/");
    await runGit(repo, ["commit", "--allow-empty", "--quiet", "-m", `fix: write to ${person} about it`]);
    const first = (await git(repo, "rev-parse", "HEAD")).trim();
    await runGit(repo, ["commit", "--allow-empty", "--quiet", "-m", `fix: read /${segment}/notes.txt`]);
    const second = (await git(repo, "rev-parse", "HEAD")).trim();

    const notices: string[] = [];
    commitMessageFindings(repo, "main", notices);

    expect(notices).toEqual([
      `commit_message: ${second.slice(0, 12)} message home_path`,
      `commit_message: ${first.slice(0, 12)} message email_address`,
    ]);
    /* The notice locates the finding; the report is itself published, so it
       never quotes what it found. */
    expect(notices.join("\n")).not.toContain(person);
    expect(notices.join("\n")).not.toContain(segment);
  });

  test("names an unreadable range rather than reporting it silently", async () => {
    const repo = await gitRepo();
    const notices: string[] = [];

    expect(commitMessageFindings(repo, "no-such-base", notices).get("inspection_error")).toBe(1);
    expect(notices).toEqual(["commit_message: range unreadable"]);
  });

  test.concurrent("fails closed for a raw commit declaring a legacy message encoding", async () => {
    const repo = await gitRepo();
    const tree = (await git(repo, "rev-parse", "HEAD^{tree}")).trim();
    const parent = (await git(repo, "rev-parse", "HEAD")).trim();
    const value = "r\u00e9sum\u00e9";
    const header = `tree ${tree}\nparent ${parent}\nauthor Fixture Tool <noreply@example.invalid> 1 +0000\ncommitter Fixture Tool <noreply@example.invalid> 1 +0000\nencoding ISO-8859-1\n\n`;
    const object = Bun.spawnSync(["git", "hash-object", "-t", "commit", "-w", "--stdin"], {
      cwd: repo, stdin: Buffer.concat([Buffer.from(header), Buffer.from(value + "\n", "latin1")]),
      stdout: "pipe", stderr: "pipe",
    });
    expect(object.exitCode).toBe(0);
    await runGit(repo, ["update-ref", "refs/heads/feature", object.stdout.toString().trim()]);
    // The previous per-message reader asked Git to transcode this value.
    expect((await git(repo, "log", "-1", "--format=%B"))).toContain(value);
    const result = await runGateArguments(["--base", "main", "--check-commits"], { LLV_PRIVACY_KNOWN_VALUES: value }, repo);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toContain("inspection_error:");
    expect(result.stdout.toString()).not.toContain(value);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent("reads a message that is nothing but a hash-shaped value", async () => {
    /* #1315, second round. The hashes and the messages arrived in one stream
       that carries no lengths, so the reader decided where a message ended by
       SHAPE: forty lowercase hex characters were the next commit's hash. A raw
       commit whose whole message is such a value — and git records one with no
       terminal newline when it is handed one — was read as a hash and never
       scanned, so a value the gate knows passed the check. */
    const repo = await gitRepo();
    const value = `${"fedcba9876543210".repeat(2)}89abcdef`;
    const flagged = await rawCommit(repo, value);
    /* No terminal newline: the message is the last thing in the object. */
    expect((await git(repo, "cat-file", "commit", flagged)).endsWith(value)).toBe(true);

    const result = await runGateArguments(
      ["--base", "main", "--check-commits"],
      { LLV_PRIVACY_KNOWN_VALUES: value },
      repo,
    );
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe(
      `PRIVACY GATE: FAIL\nknown_value: 1\ncommit_message: ${flagged.slice(0, 12)} message known_value\n`,
    );
    expect(output).not.toContain(value);
  }, 15000);
});

describe("mergeBoundaryReview", () => {
  /* Every address here is invented. The change is about an address that
     reached the public history, and a fixture that quotes a real one would
     publish it again. */
  const forgeAccountDomain = ["users.noreply", "github.com"].join(".");
  const owner = "privacy-gate-fixture-owner";
  const canonicalIdentity = { email: [`4242+${owner}`, forgeAccountDomain].join("@"), name: "Fixture Maintainer" };
  let fixtureFile = 0;

  async function createMergeFixture(remote: string): Promise<string> {
    const repo = mkdtempSync(join(tmpdir(), "llv-privacy-merge-template-"));
    temporaryDirectories.push(repo);
    await runGit(repo, ["init", "--template=", "--quiet", "-b", "main", "."]);
    if (remote) await runGit(repo, ["remote", "add", "origin", remote]);
    await commit(repo, "chore: baseline", canonicalIdentity);
    await runGit(repo, ["checkout", "--quiet", "-b", "feature"]);
    return repo;
  }

  // Each case mutates its own index, refs and objects. Only the identical
  // repository bootstrap is shared, including whether it has an origin.
  const mergeFixtures = new Map<string, Promise<string>>();
  async function gitRepo(remote = `https://github.com/${owner}/fixture-repository.git`): Promise<string> {
    let ready = mergeFixtures.get(remote);
    if (!ready) {
      ready = createMergeFixture(remote);
      mergeFixtures.set(remote, ready);
    }
    const template = await ready;
    const repo = mkdtempSync(join(tmpdir(), "llv-privacy-merge-"));
    temporaryDirectories.push(repo);
    cpSync(template, repo, { recursive: true });
    return repo;
  }

  async function commit(repo: string, message: string, identity: { email: string; name: string }): Promise<void> {
    fixtureFile += 1;
    writeFileSync(join(repo, `fixture-${fixtureFile}.txt`), "x");
    await runGit(repo, ["add", "."]);
    await runGit(repo, [
      "-c", `user.name=${identity.name}`,
      "-c", `user.email=${identity.email}`,
      "commit", "--quiet", "-m", message,
    ]);
  }

  async function commitWithIdentities(
    repo: string,
    message: string,
    author: { email: string; name: string },
    committer: { email: string; name: string },
  ): Promise<void> {
    fixtureFile += 1;
    writeFileSync(join(repo, `fixture-${fixtureFile}.txt`), "x");
    await runGit(repo, ["add", "."]);
    const result = await runPrivacyTestProcess({
      cmd: ["git", "-C", repo, "commit", "--quiet", "-m", message],
      env: {
        ...process.env,
        GIT_AUTHOR_EMAIL: author.email,
        GIT_AUTHOR_NAME: author.name,
        GIT_COMMITTER_EMAIL: committer.email,
        GIT_COMMITTER_NAME: committer.name,
      },
      stderr: "pipe",
      stdout: "pipe",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe("");
  }

  async function head(repo: string): Promise<string> {
    const result = await runPrivacyTestProcess({ cmd: ["git", "-C", repo, "rev-parse", "HEAD"], stderr: "pipe", stdout: "pipe" });
    return result.stdout.toString().trim();
  }

  async function identityField(repo: string, format: string): Promise<string> {
    const result = await runPrivacyTestProcess({
      cmd: ["git", "-C", repo, "log", "-1", `--format=${format}`, "HEAD"],
      stderr: "pipe",
      stdout: "pipe",
    });
    return result.stdout.toString().trim();
  }

  function approvedPairFixture() {
    const name = "Fixture-Lantern";
    const approved = { name, email: [`4242+${name}`, forgeAccountDomain].join("@") };
    const other = { ...approved, email: approved.email.replace("4242", "4243") };
    const quiet = { name: "Fixture Tool", email: ["noreply", "example.invalid"].join("@") };
    const pair = `${name}\0${approved.email}`;
    const collision = knownValueFingerprint({ value: name + "4" });
    // Install invented approval data beside a private scanner. The candidate
    // repository and its environment have no way to supply that module.
    const root = mkdtempSync(join(tmpdir(), "llv-privacy-pair-"));
    temporaryDirectories.push(root);
    const scripts = join(root, "scripts");
    cpSync(import.meta.dir, scripts, { recursive: true, filter: path =>
      path === import.meta.dir || /[/\\](?:generate-)?privacy-.*\.ts$/.test(path) });
    symlinkSync(join(import.meta.dir, "../src"), join(root, "src"), "dir");
    symlinkSync(join(import.meta.dir, "../node_modules"), join(root, "node_modules"), "dir");
    const approval = { length: Buffer.byteLength(pair), sha256: createHash("sha256").update(pair).digest("hex"), collision };
    writeFileSync(join(scripts, "privacy-approved-identity.ts"), `export const approvedIdentity = ${JSON.stringify(approval)};`);
    const catalog = join(root, "catalog.json");
    const scan = async (repo: string, count: number, options: {
      extra?: string[]; raw?: string; flags?: string[]; landedBase?: string; environment?: Record<string, string>;
      finding?: string;
    } = {}) => {
      const { extra = [], raw = "", flags = [], landedBase, environment, finding = "known_value" } = options;
      writeFileSync(catalog, JSON.stringify({
        schemaVersion: 1, normalization: "nfkc-lower-alnum-v1",
        fingerprints: [collision, ...[name, approved.email, ...extra].flatMap(value =>
          [false, true].map(exactOnly => knownValueFingerprint({ value, exactOnly })))],
      }));
      const result = await runPrivacyTestProcess({
        cmd: landedBase ? [process.execPath, join(scripts, "privacy-landed-publication.ts")]
          : [process.execPath, join(scripts, "privacy-publication-gate.ts"), "--require-known-values",
            "--check-commits", "--base", "main", ...flags],
        cwd: landedBase ? scripts : repo, stdout: "pipe", stderr: "pipe",
        env: { ...process.env, ...environment, LLV_GATE_LOCK_DIR: fixtureSlot(),
          PRIVACY_BASE_SHA: landedBase, PRIVACY_PUSH_TOKEN: undefined,
          LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: catalog, LLV_PRIVACY_KNOWN_VALUES_FILE: "",
          LLV_PRIVACY_KNOWN_VALUES: raw, LLV_PRIVACY_KNOWN_VALUES_FORMAT: "plain",
          LLV_REPOSITORY_PUBLICATION_IDENTITY: JSON.stringify({ policy: "repository", env: {
            GIT_AUTHOR_NAME: other.name, GIT_AUTHOR_EMAIL: other.email,
            GIT_COMMITTER_NAME: other.name, GIT_COMMITTER_EMAIL: other.email,
          } }) },
      });
      const output = result.stdout.toString();
      expect(result.stderr.toString()).toBe("");
      expect(output).not.toContain(name);
      expect(result.exitCode, output).toBe(count ? 1 : 0);
      if (count) expect(output).toContain(`${finding}: ${count}\n`);
      else expect(output).toBe("PRIVACY GATE: PASS\n");
      return output;
    };
    return { root, name, approved, other, quiet, scan };
  }

  test("only the approved raw pair passes in author and committer fields", async () => {
    const { name, approved, other, quiet, scan } = approvedPairFixture();
    const repo = await gitRepo();
    await commitWithIdentities(repo, "First", approved, quiet);
    await commitWithIdentities(repo, "Second", quiet, approved);
    await scan(repo, 0);
    await scan(repo, 0, { raw: name });
    for (const extra of ["Lantern", "4242", name + "42", "by: " + name]) {
      await scan(repo, 2, { extra: [extra] });
    }
    await scan(repo, 2, { raw: name + " 42" });
    for (const changed of [other, { ...approved, name: "Different" }, { ...approved, name: name.toLowerCase() },
      { ...approved, email: approved.email.toLowerCase() }, { ...approved, name: name.replace("F", "%46") }]) {
      await commitWithIdentities(repo, "Different committer", approved, changed);
      await commitWithIdentities(repo, "Different author", changed, approved);
    }
    const refused = await scan(repo, 10);
    for (const field of ["author", "committer"]) {
      expect(refused.split(` ${field} identity contains known_value`)).toHaveLength(6);
    }

    const text = await gitRepo();
    const attribution = `${name} <${approved.email}>`;
    writeFileSync(join(text, "sample.txt"), attribution);
    // Prime the ordinary policy's cache with the exact synthetic message.
    writeFileSync(join(text, "same.txt"), `squash merge\n\nCo-authored-by: ${name} ${approved.email}\n`);
    await commit(text, `Body\n\n${attribution}`, approved);
    await commit(text, `Trailer\n\nCo-authored-by: ${attribution}`, approved);
    expect(await scan(text, 4)).not.toContain("merge_boundary:");
    const paths = await gitRepo();
    writeFileSync(join(paths, name + ".txt"), "harmless");
    writeFileSync(join(paths, approved.email + ".txt"), "harmless");
    await commit(paths, "Named file", approved);
    for (const flags of [[], ["--added-lines"]]) {
      await scan(paths, 2, { flags });
    }
  }, 15000);

  test("a second protected value inside an approved commit is still reported", async () => {
    const { approved, quiet, scan } = approvedPairFixture();
    const second = "Second-Harbour-Value";
    const extra = [second];
    const repo = await gitRepo();
    await commit(repo, "Clean", approved);
    await scan(repo, 0, { extra });
    writeFileSync(join(repo, "second.txt"), second);
    await commit(repo, `Body ${second}`, approved);
    await commitWithIdentities(repo, "Committer", approved, { ...quiet, name: second });
    for (const flags of [[], ["--added-lines"]]) {
      const output = await scan(repo, 3, { extra, flags });
      expect(output).not.toContain(second);
      expect(output).toContain(" message known_value");
      expect(output).toContain(" committer identity contains known_value");
      expect(output).not.toContain(" author identity");
    }
  }, 15000);

  test("the approved pair is refused in every pull request text", async () => {
    const { root, name, approved, scan } = approvedPairFixture();
    // Write the catalog and prove the same installation accepts the pair in Git's fields.
    const repo = await gitRepo();
    await commit(repo, "Fixture", approved);
    await scan(repo, 0);
    const audit = join(root, "scripts", "audit-fixture.ts");
    writeFileSync(audit, `
      import { auditGithubPublication } from "./privacy-github-audit";
      import { formatPrivacyReport } from "./privacy-publication-gate";
      const pair = process.env.FIXTURE_PAIR;
      const surfaces = {
        "/issues/7": { body: "", title: "", pull_request: {} }, "/issues/7/comments": [],
        "/pulls/7": { body: "", title: "" }, "/pulls/7/comments": [], "/pulls/7/reviews": [],
      };
      const cases = { none: {}, title: { "/pulls/7": { body: "", title: pair } },
        body: { "/pulls/7": { body: "Co-authored-by: " + pair, title: "" } },
        comment: { "/issues/7/comments": [{ body: pair }] },
        reviewComment: { "/pulls/7/comments": [{ body: pair }] }, review: { "/pulls/7/reviews": [{ body: pair }] } };
      const reports = {};
      for (const [label, changed] of Object.entries(cases)) {
        reports[label] = formatPrivacyReport(await auditGithubPublication({
          apiUrl: "https://api.github.test/", number: 7, repo: "example/repository", requireKnownValues: true,
          token: "synthetic-github-audit-token",
          fetcher: async input => {
            const path = new URL(input).pathname.replace("/repos/example/repository", "");
            const answer = { ...surfaces, ...changed }[path];
            return answer ? Response.json(answer) : new Response(null, { status: 404 });
          },
        }));
      }
      console.log(JSON.stringify(reports));
    `);
    const result = await runPrivacyTestProcess({
      cmd: [process.execPath, audit], cwd: root, stdout: "pipe", stderr: "pipe",
      env: { ...process.env, FIXTURE_PAIR: `${name} <${approved.email}>`,
        LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: join(root, "catalog.json"),
        LLV_PRIVACY_KNOWN_VALUES_FILE: "", LLV_PRIVACY_KNOWN_VALUES: "" },
    });
    expect(result.stderr.toString()).toBe("");
    const { none, ...reports } = JSON.parse(result.stdout.toString()) as Record<string, string>;
    expect(none).toBe("PRIVACY GATE: PASS\n");
    expect(Object.keys(reports)).toHaveLength(5);
    for (const report of Object.values(reports)) {
      expect(report).toStartWith("PRIVACY GATE: FAIL\n");
      expect(report).toContain("known_value: 1\n");
      expect(report).not.toContain(name);
    }
  }, 15000);

  test("no environment, dotenv, Git setting, account or candidate file can approve an identity", async () => {
    const { root, name, approved, other, scan } = approvedPairFixture();
    const repo = await gitRepo();
    await commit(repo, "Different pair", other);
    const expected = await scan(repo, 1);
    const pair = `${other.name}\0${other.email}`;
    const approval = { length: Buffer.byteLength(pair), sha256: createHash("sha256").update(pair).digest("hex"),
      collision: knownValueFingerprint({ value: name + "4" }) };
    const claims = {
      approvedIdentity: JSON.stringify(approval), APPROVED_IDENTITY: JSON.stringify(approval),
      LLV_PRIVACY_APPROVED_IDENTITY: JSON.stringify(approval), LLV_PRIVACY_APPROVED_IDENTITY_SHA256: approval.sha256,
      GIT_AUTHOR_NAME: other.name, GIT_AUTHOR_EMAIL: other.email,
      GIT_COMMITTER_NAME: other.name, GIT_COMMITTER_EMAIL: other.email,
    };
    const home = join(root, "home");
    const settings = `[user]\n\tname = ${other.name}\n\temail = ${other.email}\n[log]\n\tmailmap = true\n`
      + `[mailmap]\n\tfile = ${join(home, "mailmap")}\n`;
    const mailmap = `${approved.name} <${approved.email}> ${other.name} <${other.email}>\n`;
    mkdirSync(join(home, ".config", "gh"), { recursive: true });
    writeFileSync(join(home, "mailmap"), mailmap);
    writeFileSync(join(home, ".gitconfig"), settings);
    writeFileSync(join(home, ".config", "gh", "hosts.yml"), JSON.stringify({ "github.com": { user: other.name } }));
    // Excluded files reach Bun and Git without becoming publication input.
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "exclude"), ".env*\n.mailmap\n/scripts/\n");
    writeFileSync(join(repo, ".git", "config"), readFileSync(join(repo, ".git", "config"), "utf8") + settings);
    writeFileSync(join(repo, ".mailmap"), mailmap);
    const dotenv = Object.entries(claims).map(([key, value]) => `${key}='${value}'\n`).join("");
    for (const directory of [repo, root]) {
      for (const file of [".env", ".env.local"]) writeFileSync(join(directory, file), dotenv);
    }
    mkdirSync(join(repo, "scripts"));
    writeFileSync(join(repo, "scripts", "privacy-approved-identity.ts"), `export const approvedIdentity = ${claims.approvedIdentity};`);
    const planted = { ...claims, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), GIT_CONFIG_GLOBAL: join(home, ".gitconfig") };
    // The settings are live: Git itself now reads the approved pair here.
    const mapped = await runPrivacyTestProcess({ cmd: ["git", "log", "-1", "--format=%aN <%aE>"], cwd: repo,
      env: { ...process.env, ...planted }, stdout: "pipe", stderr: "pipe" });
    expect(mapped.stdout.toString()).toBe(`${approved.name} <${approved.email}>\n`);
    expect(await scan(repo, 1, { environment: planted })).toBe(expected);
  }, 15000);

  async function rawPairFixture() {
    const { root, approved, other, scan } = approvedPairFixture();
    // The landed entry point resolves ../candidate from the trusted scripts.
    const repo = join(root, "candidate");
    cpSync(await gitRepo(), repo, { recursive: true });
    const base = await head(repo);
    const tree = await identityField(repo, "%T");
    const pair = `${approved.name} <${approved.email}>`;
    const different = `${other.name} <${other.email}>`;
    const record = async (author: string, committer: string, options: {
      parent?: string; message?: string; malformed?: boolean; encoding?: string; stray?: string; decoy?: string;
    } = {}) => {
      const { parent = base, message = "Fixture", malformed, encoding, stray, decoy } = options;
      const body = `tree ${tree}\n` + (parent ? `parent ${parent}\n` : "")
        + `author ${author} 1 +0000\n` + (stray ? `${stray}\n` : "") + `committer ${committer} 1 +0000\n`
        + (decoy ? `${decoy}\n` : "") + (encoding ? `encoding ${encoding}\n` : "") + `\n${message}\n`;
      const object = await runPrivacyTestProcess({
        cmd: ["git", "hash-object", "-t", "commit", "-w", "--stdin", ...(malformed ? ["--literally"] : [])], cwd: repo,
        // One character is one byte, so a case can record bytes outside UTF-8.
        stdin: Buffer.from(body, "latin1"), stdout: "pipe", stderr: "pipe",
      });
      expect(object.exitCode).toBe(0);
      return object.stdout.toString().trim();
    };
    const check = async (count: number) => {
      const output = await scan(repo, count);
      expect(await scan(repo, count, { landedBase: base })).toBe(output);
      return output;
    };
    return { repo, base, pair, different, record, scan, check };
  }

  test.each(["author", "committer"])("raw %s header refuses extra space around the name or the address", async (field) => {
    const { repo, pair, record, check } = await rawPairFixture();
    await runGit(repo, ["update-ref", "HEAD", await record(pair, pair)]);
    await check(0);
    for (const spaced of [` ${pair}`, pair.replace(" <", "  <"), pair.replace(" <", "\t <"),
      pair.replace("<", "< "), pair.replace(">", " >")]) {
      const tip = await record(field === "author" ? spaced : pair, field === "committer" ? spaced : pair, { malformed: true });
      await runGit(repo, ["update-ref", "HEAD", tip]);
      expect(await check(1)).toContain(`merge_boundary: ${tip.slice(0, 12)} ${field} identity contains known_value`);
    }
  }, 15000);

  test("a declared legacy encoding refuses the approved pair", async () => {
    const { repo, pair, record, scan } = await rawPairFixture();
    await runGit(repo, ["update-ref", "HEAD", await record(pair, pair, { encoding: "UTF-8" })]);
    await scan(repo, 0);
    for (const encoding of ["ISO-8859-1", "UTF-16", "utf-7"]) {
      await runGit(repo, ["update-ref", "HEAD", await record(pair, pair, { encoding })]);
      const result = await scan(repo, 2, { finding: "inspection_error" });
      expect(result).toContain("commit_message: framed messages unreadable\n");
      expect(result).toContain("merge_boundary: range unreadable\n");
    }
  }, 15000);

  // Each decoy reads as its own encoding line once a carriage return ends a
  // line or the high bit is dropped. Git sees one header or one continuation.
  const encodingDecoys = [
    ["a carriage return", (encoding: string) => `note \rencoding ${encoding}`],
    ["byte 0x8a", (encoding: string) => `note \x8aencoding ${encoding}`],
    ["byte 0x8d", (encoding: string) => `note \x8dencoding ${encoding}`],
    ["a high bit in the key", (encoding: string) => `\xe5ncoding ${encoding}`],
    ["a carriage return in a signature", (encoding: string) => `gpgsig fixture\n \rencoding ${encoding}\n end`],
    ["byte 0x8a in a signature", (encoding: string) => `gpgsig fixture\n \x8aencoding ${encoding}\n end`],
  ] as const;

  test.each(encodingDecoys)("%s cannot hide a declared legacy encoding", async (_label, decoy) => {
    const { repo, base, pair, record, scan } = await rawPairFixture();
    const mailbox = `<${["noreply", "example.invalid"].join("@")}>`;
    const quiet = `Fixture Tool ${mailbox}`;
    const protectedName = "J\xf6rg Nebelf\xfcrst";
    const hiddenIdentity = `${protectedName} ${mailbox}`;
    const verdict = async (author: string, committer: string, count: number, options: Parameters<typeof record>[2]) => {
      const tip = await record(author, committer, options);
      await runGit(repo, ["update-ref", "HEAD", tip]);
      for (const [flags, landedBase] of [[[], undefined], [["--added-lines"], undefined], [[], base]] as const) {
        const output = await scan(repo, count, { extra: [protectedName], finding: "inspection_error", flags: [...flags], landedBase });
        if (count) expect(output).toContain("commit_message: framed messages unreadable\n");
      }
    };
    const hidden = { decoy: decoy("UTF-8"), encoding: "ISO-8859-1" };
    await verdict(hiddenIdentity, quiet, 2, hidden);
    // The case is live: Git applies the encoding behind the decoy.
    expect(await identityField(repo, "%an")).toBe(protectedName);
    await verdict(quiet, hiddenIdentity, 2, hidden);
    expect(await identityField(repo, "%cn")).toBe(protectedName);
    await verdict(pair, pair, 2, hidden);
    await verdict(pair, pair, 0, { decoy: decoy("UTF-8"), encoding: "UTF-8" });
    // The gate refused a decoy naming a legacy encoding before; it still does.
    await verdict(pair, pair, 2, { decoy: decoy("ISO-8859-1"), encoding: "UTF-8" });
  }, 30000);

  test("an encoding name is compared by its exact bytes", async () => {
    const { repo, base, pair, record, scan } = await rawPairFixture();
    // The C library ignores a carriage return in a name; byte 0xd5 is U with its high bit set.
    for (const encoding of ["\rISO-8859-1", "UTF-8\r", "UTF-8\x8aISO-8859-1", "\xd5TF-8", " ISO-8859-1"]) {
      await runGit(repo, ["update-ref", "HEAD", await record(pair, pair, { encoding })]);
      for (const landedBase of [undefined, base]) await scan(repo, 2, { finding: "inspection_error", landedBase });
    }
  }, 15000);

  test("a malformed identity header is scanned whole and never approved", async () => {
    const { repo, pair, different, record, scan, check } = await rawPairFixture();
    const quiet = `Fixture Tool <${["noreply", "example.invalid"].join("@")}>`;
    const verdict = async (author: string, committer: string, count: number) => {
      await runGit(repo, ["update-ref", "HEAD", await record(author, committer, { malformed: true })]);
      return scan(repo, count);
    };
    // Harmless headers pass, as they did when Git split them for the gate.
    for (const harmless of [quiet.replace(" <", "<"), quiet.slice(quiet.indexOf("<")), "Fixture Tool", `${quiet} extra`,
      `${quiet} 1 +0000\ncommitter ${quiet}`]) {
      await verdict(quiet, harmless, 0);
    }
    for (const field of ["author", "committer"]) {
      for (const malformed of [pair.replace(" <", "<"), pair.slice(pair.indexOf("<")), pair.replace(">", ""),
        pair.replace(/ <.*/, ""), `${pair} ${pair}`, `${pair} 1 +0000 `]) {
        const output = await verdict(field === "author" ? malformed : quiet, field === "committer" ? malformed : quiet, 1);
        expect(output).toContain(` ${field} identity contains known_value`);
      }
    }
    // Git reads only the last of two committers; each one is reviewed here.
    await runGit(repo, ["update-ref", "HEAD", await record(pair, `${different} 1 +0000\ncommitter ${pair}`, { malformed: true })]);
    expect(await check(1)).toContain(" committer identity contains known_value");
  }, 30000);

  test("only parents directly after the tree make a forge-committed commit a merge", async () => {
    const { repo, base, record, scan } = await rawPairFixture();
    const quiet = `Fixture Tool <${["noreply", "example.invalid"].join("@")}>`;
    const forge = `GitHub <${["noreply", "github.com"].join("@")}>`;
    const side = await record(quiet, quiet, { message: "Side" });
    const merge = `${base}\nparent ${side}`;
    const verdict = async (parents: string, count: number, options: Parameters<typeof record>[2]) => {
      const tip = await record(quiet, forge, { malformed: true, ...options });
      await runGit(repo, ["update-ref", "HEAD", tip]);
      // The layout is one Git reads, with the parents it reads from it.
      expect(await identityField(repo, "%P")).toBe(parents);
      for (const landedBase of [undefined, base]) await scan(repo, count, { finding: "email_address", landedBase });
    };
    await verdict(`${base} ${side}`, 0, { parent: merge });
    await verdict(`${base} ${side}`, 0, { parent: merge, stray: "parent zz" });
    await verdict(base, 1, {});
    for (const stray of [`parent ${base}`, `parent ${side}`, "parent zz", `parent ${base}\nparent ${side}`]) {
      await verdict(base, 1, { stray });
      await verdict("", 1, { parent: "", stray });
    }
    await verdict(base, 1, { parent: `${base}\nfixture header\nparent ${side}` });
  }, 30000);

  test("local replacements cannot change the original range, messages or recorded identities", async () => {
    const { repo, pair, different, record, check } = await rawPairFixture();
    const parent = await record(different, pair, { message: pair });
    const tip = await record(pair, different, { parent });
    await runGit(repo, ["update-ref", "HEAD", tip]);
    const original = await check(3);
    expect(original).toContain(`commit_message: ${parent.slice(0, 12)} message`);
    expect(original).toContain(`merge_boundary: ${parent.slice(0, 12)} author identity contains known_value`);
    expect(original).toContain(`merge_boundary: ${tip.slice(0, 12)} committer identity contains known_value`);
    // Replace just the identity, then hide the parent, then disconnect main.
    for (const options of [{ parent }, {}, { parent: "" }]) {
      const replacement = await record(pair, pair, options);
      await runGit(repo, ["replace", "-f", tip, replacement]);
      expect(await check(3)).toBe(original);
    }
  });

  test.concurrent.each(escapedVersionSourceLines)("escaped version source lines pass files and commit messages (%#)", async (line) => {
    const repo = await gitRepo();
    writeFileSync(join(repo, "source.ts"), line + "\n");
    await commit(repo, `test: escaped package version\n\n${line}`, canonicalIdentity);

    expect(sensitiveClasses(line).has("email_address")).toBe(false);
    expect(commitMessageFindings(repo, "main").size).toBe(0);
    const result = await runGateArguments(["--base", "main", "--check-commits"], {}, repo);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: PASS\n");
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent.each(packageVersionSamples)("package versions pass files, commit messages and identities (%#)", async (specifier) => {
    const repo = await gitRepo();
    writeFileSync(join(repo, "packages.md"), `bun add -g ${specifier}\n`);
    await commit(repo, `chore: install ${specifier}`, { email: specifier, name: "Fixture Tool" });

    expect(sensitiveClasses(specifier).has("email_address")).toBe(false);
    expect(commitMessageFindings(repo, "main").size).toBe(0);
    expect(mergeBoundaryReview(repo, "main").findings.size).toBe(0);
    const result = await runGateArguments(["--base", "main", "--check-commits"], {}, repo);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: PASS\n");
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent.each(versionLookingRealAddresses)("version-like real domains fail files, commit messages and identities (%#)", async (address) => {
    const repo = await gitRepo();
    writeFileSync(join(repo, "packages.md"), address);
    await commit(repo, `chore: inspect ${address}`, { email: address, name: "Fixture Person" });

    expect(commitMessageFindings(repo, "main").get("email_address")).toBe(1);
    expect(mergeBoundaryReview(repo, "main").findings.get("email_address")).toBe(1);
    const result = await runGateArguments(["--base", "main", "--check-commits"], {}, repo);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toContain("PRIVACY GATE: FAIL\nemail_address: 3\n");
    expect(result.stdout.toString()).not.toContain(address);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent.each(uppercaseControlEscapes.flatMap((escape) => ["file", "message", "author", "committer"].map((surface) => [escape, surface] as const)))(
    "uppercase control escape %s cannot hide an email on the %s surface",
    async (escape, surface) => {
      const repo = await gitRepo();
      const address = ["probe", `1.2.3${escape}.com`].join("@");
      const author = { email: surface === "author" ? address : canonicalIdentity.email, name: "Fixture Author" };
      const committer = { email: surface === "committer" ? address : canonicalIdentity.email, name: "Fixture Committer" };
      writeFileSync(join(repo, "packages.md"), surface === "file" ? address : "safe fixture text");
      await commitWithIdentities(repo, surface === "message" ? `chore: inspect ${address}` : "chore: safe fixture message", author, committer);

      const result = await runGateArguments(["--base", "main", "--check-commits"], {}, repo);
      expect(result.exitCode).toBe(1);
      expect(result.stdout.toString()).toContain("PRIVACY GATE: FAIL\nemail_address:");
      expect(result.stdout.toString()).not.toContain(address);
      expect(result.stderr.toString()).toBe("");
    }, 15000,
  );

  test.concurrent.each(systemdUnitSamples)("systemd unit names pass commit messages and identities (%#)", async (unit) => {
    const repo = await gitRepo();
    await commit(repo, `chore: inspect ${unit}`, { email: unit, name: "Fixture Tool" });

    expect(commitMessageFindings(repo, "main").size).toBe(0);
    expect(mergeBoundaryReview(repo, "main").findings.size).toBe(0);
    const result = await runGateArguments(["--base", "main", "--check-commits"], {}, repo);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: PASS\n");
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  test.concurrent.each(unitLookingRealAddresses)("systemd suffix rule keeps real-TLD commits and identities blocked (%#)", async (address) => {
    const repo = await gitRepo();
    await commit(repo, `chore: inspect ${address}`, { email: address, name: "Fixture Person" });

    expect(commitMessageFindings(repo, "main").get("email_address")).toBe(1);
    expect(mergeBoundaryReview(repo, "main").findings.get("email_address")).toBe(1);
    const result = await runGateArguments(["--base", "main", "--check-commits"], {}, repo);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toContain("PRIVACY GATE: FAIL\nemail_address: 2\n");
    expect(result.stdout.toString()).not.toContain(address);
    expect(result.stderr.toString()).toBe("");
  }, 15000);

  /* What the forge records as COMMITTER on a commit it composes itself: its
     own web-flow mailbox, whose local part is exactly `noreply`. It names the
     forge and identifies nobody, which is why the machine-attribution rule
     already reads it as a tool. */
  const forgeWebFlowIdentity = { email: ["noreply", "github.com"].join("@"), name: "GitHub" };

  /* The commit the "Update branch" button composes: the base merged into the
     branch, authored by the account that pressed it and committed by the
     forge. */
  async function mergeAsForge(
    repo: string,
    base: string,
    branch: string,
    author = canonicalIdentity,
    committer = forgeWebFlowIdentity,
  ): Promise<void> {
    const result = await runPrivacyTestProcess({
      cmd: ["git", "merge", "--quiet", "--no-ff", "-m", `Merge branch '${base}' into ${branch}`, base],
      cwd: repo,
      env: {
        ...process.env,
        GIT_AUTHOR_EMAIL: author.email,
        GIT_AUTHOR_NAME: author.name,
        GIT_COMMITTER_EMAIL: committer.email,
        GIT_COMMITTER_NAME: committer.name,
      },
      stderr: "pipe",
      stdout: "pipe",
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  }

  test("a non-canonical author becomes an attributable trailer at the merge boundary", async () => {
    /* Nothing in the message carries this address — git recorded it as the
       author, and the squash merge is what turns it into a trailer. */
    const repo = await gitRepo();
    const personal = ["someone", "personal.dev"].join("@");
    await commit(repo, "feat: something", { email: personal, name: "Someone" });
    const review = mergeBoundaryReview(repo, "main");

    expect(commitMessageFindings(repo, "main").size).toBe(0);
    expect(review.findings.get("email_address")).toBe(1);
    expect(review.notices).toHaveLength(1);
    expect(review.notices[0]).toContain((await head(repo)).slice(0, 12));
    expect(review.notices[0]).toContain("author");
    expect(review.notices[0]).toContain("Co-authored-by");
    expect(review.notices[0]).not.toContain(personal);
  });

  test("a canonically authored branch composes nothing attributable", async () => {
    const repo = await gitRepo();
    await commit(repo, "feat: something", canonicalIdentity);
    await commit(repo, "fix: something else", canonicalIdentity);
    const review = mergeBoundaryReview(repo, "main");

    expect(review.findings.size).toBe(0);
    expect(review.notices).toEqual([]);
  });

  test("a contributor's forge account identity composes nothing attributable", async () => {
    /* The forge issues this address so the contributor's own one is not what
       their commits carry, and the handle in front of it is already public on
       the pull request. Reporting it blocked every outside contribution while
       exempting the repository's own identity, which has the same shape. */
    const repo = await gitRepo();
    const contributor = ["77+privacy-gate-fixture-contributor", forgeAccountDomain].join("@");
    await commit(repo, "feat: something", { email: contributor, name: "Some Contributor" });
    const review = mergeBoundaryReview(repo, "main");

    expect(review.findings.size).toBe(0);
    expect(review.notices).toEqual([]);
  });

  test("the exemption is the identity path, never the message", async () => {
    /* One address, two surfaces. Composed from an identity it publishes an
       account; written into a trailer by hand it is still an account handle
       with a number in front of it, and the trailer rule still reads it that
       way. This change moves the merge boundary and nothing else. */
    const repo = await gitRepo();
    const contributor = ["77+privacy-gate-fixture-contributor", forgeAccountDomain].join("@");
    await commit(repo, `feat: something\n\nCo-Authored-By: Some Contributor <${contributor}>`, canonicalIdentity);

    expect(mergeBoundaryReview(repo, "main").findings.size).toBe(0);
    expect(commitMessageFindings(repo, "main").get("email_address")).toBe(1);
  });

  const squashAuthor = { name: "Fixture Contributor", email: ["77+fixture-contributor", forgeAccountDomain].join("@") };
  const otherMailbox = [squashAuthor.email.split("@")[0], "fixture-publication.dev"].join("@");
  const squashTrailer = `Co-authored-by: ${squashAuthor.name} <${squashAuthor.email}>`;
  const squashMessage = `Squash subject\n\n* Original subject\n\n---\n\n${squashTrailer}`;
  const squashEvidence = (landed: string, addresses = [squashAuthor.email]) =>
    ({ signedCommits: [landed], squashAddresses: { [landed]: addresses } });
  const runLandedGate = (repo: string, evidence: unknown) => runPrivacyTestProcess({
    cmd: [process.execPath, "-e", `
      import { runPublicationGate } from "./scripts/privacy-publication-gate";
      const [repository, evidence] = process.argv.slice(1);
      runPublicationGate(["--repository", repository, "--base", "main", "--check-commits"], JSON.parse(evidence));
    `, repo, JSON.stringify(evidence)],
    cwd: join(import.meta.dir, ".."), env: process.env, stderr: "pipe", stdout: "pipe",
  });

  test("landed squash evidence exempts only the verified commit's trailer for a recorded PR address", async () => {
    const repo = await gitRepo();
    await commit(repo, squashMessage, canonicalIdentity);
    const landed = await head(repo);
    const evidence = squashEvidence(landed);
    expect(commitMessageFindings(repo, "main", [], evidence)).toEqual(new Map());
    expect(commitMessageFindings(repo, "main").get("email_address")).toBe(1);
    expect(commitMessageFindings(repo, "main", [], { signedCommits: [landed] }).get("email_address")).toBe(1);
    expect(commitMessageFindings(repo, "main", [], squashEvidence("1".repeat(40))).get("email_address")).toBe(1);

    writeFileSync(join(repo, "published.txt"), squashAuthor.email + "\n");
    await commit(repo, squashMessage, canonicalIdentity);
    const next = await head(repo);
    const nextTip = { ...evidence, signedCommits: [next, landed] };
    expect(commitMessageFindings(repo, "main", [], nextTip).get("email_address")).toBe(1);
    const ordinary = await runGateArguments(["--base", "main", "--check-commits"], {}, repo);
    expect(ordinary.exitCode).toBe(1);
    expect(ordinary.stdout.toString()).toContain("email_address: 3");

    const gate = await runLandedGate(repo, nextTip);
    expect(gate.exitCode).toBe(1);
    expect(gate.stdout.toString()).toContain("email_address: 2");
    /* The evidence names the first squash only; the next commit carries the
       same trailer and the address in a file, and both stay attributable. */
    expect(gate.stdout.toString()).toContain(`commit_message: ${next.slice(0, 12)} message email_address`);
    expect(gate.stdout.toString()).not.toContain(landed.slice(0, 12));
    expect(gate.stdout.toString()).not.toContain(squashAuthor.email);
  });

  test("a recorded PR address passes under any trailer name", async () => {
    /* GitHub signs the whole edited squash message, so a composed line and an
       identical handwritten one cannot be told apart; either discloses only
       the address GitHub would compose from the pull request's commits. */
    const repo = await gitRepo();
    await commit(repo, squashMessage.replace(squashAuthor.name, "Another Contributor"), canonicalIdentity);
    const evidence = squashEvidence(await head(repo));
    expect(commitMessageFindings(repo, "main", [], evidence)).toEqual(new Map());
  });

  test.each([
    ["a forge account trailer no PR commit recorded", squashMessage.replace(squashAuthor.email, squashAuthor.email.replace("77", "78"))],
    ["the recorded mailbox in prose", `Squash subject\n\nThanks to ${squashAuthor.email} for the review.\n\n${squashTrailer}`],
    ["the recorded mailbox in a body field", `Squash subject\n\nMailbox: ${squashAuthor.email}\n\n${squashTrailer}`],
    ["a matching embedded trailer", `Squash subject\n\n* Original subject\n\n${squashTrailer}\n\n---\n\nFinal prose`],
    ["a different trailer token", squashMessage.replace("Co-authored-by", "Signed-off-by")],
    ["an encoded separator", squashMessage.replace("@", "%40")],
    ["a duplicate matching trailer", `${squashMessage}\n${squashTrailer}`],
    ["a recorded PR identity's private mailbox", `${squashMessage}\nCo-authored-by: ${squashAuthor.name} <${otherMailbox}>`],
  ])("landed squash evidence leaves %s attributable", async (_case, message) => {
    const repo = await gitRepo();
    await commit(repo, message, canonicalIdentity);
    const landed = await head(repo);
    const evidence = squashEvidence(landed, [squashAuthor.email, otherMailbox]);
    const notices: string[] = [];
    expect(commitMessageFindings(repo, "main", notices, evidence)).toEqual(new Map([["email_address", 1]]));
    expect(notices).toEqual([`commit_message: ${landed.slice(0, 12)} message email_address`]);
  });

  test.each([
    ["an empty line", "", true],
    ["a line of git whitespace", " \t\r", true],
    ["a no-break space line", " ", false],
    ["a byte order mark line", "﻿", false],
  ])("a recorded trailer after body prose and %s follows git's own trailer parse", async (_case, separator, composed) => {
    /* Git ends a paragraph only at a line of space, tab or carriage return.
       Any other invisible line keeps the prose and the trailer one paragraph,
       which git parses as no trailer at all. */
    const message = `Squash subject\n\nBody prose\n${separator}\n${squashTrailer}`;
    const repo = await gitRepo();
    await commit(repo, message, canonicalIdentity);
    const evidence = squashEvidence(await head(repo));
    expect(await identityField(repo, "%(trailers:key=Co-authored-by,valueonly)") !== "").toBe(composed);
    expect(commitMessageFindings(repo, "main", [], evidence).get("email_address")).toBe(composed ? undefined : 1);

    const gate = await runLandedGate(repo, evidence);
    expect(gate.exitCode).toBe(composed ? 0 : 1);
    expect(gate.stdout.toString()).not.toContain(squashAuthor.email);
  });

  const cutLine = "# ------------------------ >8 ------------------------";
  test.each([
    ["between body prose and the trailer, as its own paragraph", `Squash subject\n\nBody prose\n\n${cutLine}\n\n${squashTrailer}`, false, 1],
    ["inside the paragraph before the trailer", `Squash subject\n\nBody prose\n${cutLine}\n${squashTrailer}`, false, 1],
    ["after the trailer block", `Squash subject\n\nBody prose\n\n${squashTrailer}\n${cutLine}`, true, undefined],
    ["between a trailer block and the same trailer", `Squash subject\n\n${squashTrailer}\n\n${cutLine}\n\n${squashTrailer}`, true, 1],
    ["under another comment character", `Squash subject\n\nBody prose\n\n; ${cutLine.slice(2)}\n\n${squashTrailer}`, true, 1],
  ])("a recorded trailer and git's cut line %s follow git's own trailer parse", async (_case, message, gitTrailer, finding) => {
    /* Git stops reading trailers at its scissors line, so nothing after the cut
       is a trailer whatever its shape. A cut line written with a character the
       checkout may or may not be configured to comment with grants nothing. */
    const repo = await gitRepo();
    await commit(repo, message, canonicalIdentity);
    const evidence = squashEvidence(await head(repo));
    expect(await identityField(repo, "%(trailers:key=Co-authored-by,valueonly)") !== "").toBe(gitTrailer);
    expect(commitMessageFindings(repo, "main", [], evidence).get("email_address")).toBe(finding);
    const gate = await runLandedGate(repo, evidence);
    expect(gate.exitCode).toBe(finding ? 1 : 0);
    expect(gate.stdout.toString()).not.toContain(squashAuthor.email);
  });

  test("each verified squash of a stack landed in one push keeps its own PR's evidence", async () => {
    const second = { name: "Second Contributor", email: ["78+second-contributor", forgeAccountDomain].join("@") };
    const secondTrailer = `Co-authored-by: ${second.name} <${second.email}>`;
    const repo = await gitRepo();
    await commitWithIdentities(repo, squashMessage, canonicalIdentity, forgeWebFlowIdentity);
    const first = await head(repo);
    await commitWithIdentities(repo, squashMessage, canonicalIdentity, forgeWebFlowIdentity);
    const neighbour = await head(repo);
    await commitWithIdentities(repo, `Second squash\n\n* Its commit\n\n---\n\n${secondTrailer}`, canonicalIdentity, forgeWebFlowIdentity);
    const tip = await head(repo);
    const both = {
      signedCommits: [tip, first],
      squashAddresses: { [first]: [squashAuthor.email], [tip]: [second.email] },
    };

    const notices: string[] = [];
    expect(commitMessageFindings(repo, "main", notices, both)).toEqual(new Map([["email_address", 1]]));
    expect(notices).toEqual([`commit_message: ${neighbour.slice(0, 12)} message email_address`]);
    const gate = await runLandedGate(repo, both);
    expect(gate.exitCode).toBe(1);
    expect(gate.stdout.toString()).toBe(
      "PRIVACY GATE: FAIL\nemail_address: 2\n"
      + `commit_message: ${neighbour.slice(0, 12)} message email_address\n`
      + `merge_boundary: ${neighbour.slice(0, 12)} committer identity composes an attributable `
      + "Co-authored-by trailer (address withheld)\n",
    );

    /* One pull request's identities never cover another squash's trailer. */
    const crossed = { ...both, squashAddresses: { [first]: [second.email], [tip]: [squashAuthor.email] } };
    expect(commitMessageFindings(repo, "main", [], crossed).get("email_address")).toBe(3);

    const verified = { ...both, signedCommits: [...both.signedCommits, neighbour],
      squashAddresses: { ...both.squashAddresses, [neighbour]: [squashAuthor.email] } };
    const passing = await runLandedGate(repo, verified);
    expect(passing.stdout.toString()).toBe("PRIVACY GATE: PASS\n");
    expect(passing.exitCode).toBe(0);
  });

  test("an invisible non-git separator keeps a machine trailer in body prose", () => {
    const vendor = ["noreply", "vendor.example.com"].join("@");
    for (const separator of [" ", "﻿", "\v", "\f"]) {
      const message = `feat: something\n\nBody prose\n${separator}\nCo-Authored-By: Some Model <${vendor}>`;
      /* Decoded views drop the invisible line and may also see a block; the
         raw view attributes it, and one attributing view is a finding. */
      expect(commitMessageAddressReview(message).attributable).toEqual([vendor]);
    }
    expect(commitMessageAddressReview(`feat: something\n\nBody prose\n\nCo-Authored-By: Some Model <${vendor}>`))
      .toEqual({ attributable: [], exempt: [vendor] });
  });

  test("a role-shaped local part on the forge account host still needs squash evidence", () => {
    const email = ["noreply", forgeAccountDomain].join("@");
    const message = `Squash subject\n\nCo-authored-by: Fixture Contributor <${email}>`;
    expect(commitMessageAddressReview(message)).toEqual({ attributable: [email], exempt: [] });
  });

  test("a vendor no-reply identity stays machine attribution", async () => {
    const repo = await gitRepo();
    const vendor = ["noreply", "vendor.example.com"].join("@");
    await commit(repo, "feat: something", { email: vendor, name: "Some Model" });
    const review = mergeBoundaryReview(repo, "main");

    expect(review.findings.size).toBe(0);
  });

  test("a forge role account identity stays exempt", async () => {
    /* The forge merges its own automation's branches — a dependency bump, a
       lockfile refresh — and those commits are authored by an app account on
       the forge's own domain. Flagging one would freeze those merges. */
    const repo = await gitRepo();
    const roleAccount = ["4242+fixture-tool[bot]", forgeAccountDomain].join("@");
    await commit(repo, "chore: refresh", { email: roleAccount, name: "fixture-tool[bot]" });
    const review = mergeBoundaryReview(repo, "main");

    expect(review.findings.size).toBe(0);
  });

  test("the rule reads the address, not the checkout's remote", async () => {
    /* A fork's checkout, a mirror, a bare clone with no origin at all: which
       account the repository belongs to no longer decides anything here, so a
       missing remote neither exempts a person nor reports an account. */
    const withoutRemote = await gitRepo("");
    const personal = ["someone", "personal.dev"].join("@");
    await commit(withoutRemote, "feat: something", { email: personal, name: "Someone" });
    expect(mergeBoundaryReview(withoutRemote, "main").findings.get("email_address")).toBe(1);

    const forgeAccounts = await gitRepo("");
    await commit(forgeAccounts, "feat: something", canonicalIdentity);
    expect(mergeBoundaryReview(forgeAccounts, "main").findings.size).toBe(0);
  });

  test("the committer identity publishes too", async () => {
    /* A rebase or an amend rewrites the committer and leaves the author
       alone, so the two fields can name different people on one commit. */
    const repo = await gitRepo();
    const personal = ["someone", "personal.dev"].join("@");
    await commit(repo, "feat: something", canonicalIdentity);
    await runGit(repo, [
      "-c", "user.name=Someone",
      "-c", `user.email=${personal}`,
      "commit", "--quiet", "--amend", "--no-edit",
    ]);
    const review = mergeBoundaryReview(repo, "main");

    expect(review.findings.get("email_address")).toBe(1);
    expect(review.notices).toHaveLength(1);
    expect(review.notices[0]).toContain("committer");
  });

  test("reports one finding for a commit whose author and committer are the same person", async () => {
    const repo = await gitRepo();
    const personal = ["someone", "personal.dev"].join("@");
    await commit(repo, "feat: something", { email: personal, name: "Someone" });
    const review = mergeBoundaryReview(repo, "main");

    expect(review.findings.get("email_address")).toBe(1);
  });

  test("reports an unreadable range rather than passing it, and names which read failed", async () => {
    const repo = await gitRepo();
    const review = mergeBoundaryReview(repo, "no-such-base");

    expect(review.findings.get("inspection_error")).toBe(1);
    expect(review.notices).toEqual(["merge_boundary: range unreadable"]);
  });

  test.concurrent("both commit reads name themselves when the base cannot be resolved", async () => {
    /* One flag runs two reads over the commits. `inspection_error: 2` with no
       notice under it says only that something the gate could not read exists
       somewhere. */
    const repo = await gitRepo();
    await commit(repo, "feat: something", canonicalIdentity);

    const result = await runGateArguments(["--base", "no-such-base", "--check-commits"], {}, repo);

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toContain("commit_message: range unreadable");
    expect(result.stdout.toString()).toContain("merge_boundary: range unreadable");
  }, 15000);

  test.concurrent("the gate reads the merge boundary under --check-commits and withholds the address", async () => {
    const repo = await gitRepo();
    const personal = ["someone", "personal.dev"].join("@");
    await commit(repo, "feat: something", { email: personal, name: "Someone" });

    const result = await runGateArguments(["--base", "main", "--check-commits"], {}, repo);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toContain("PRIVACY GATE: FAIL\nemail_address: 1\n");
    expect(output).toContain("merge_boundary: ");
    expect(output).toContain((await head(repo)).slice(0, 12));
    expect(output).not.toContain(personal);
  }, 15000);

  test.concurrent("an address in the commit body is still flagged, and named as a message finding", async () => {
    const repo = await gitRepo();
    const personal = ["someone", "personal.dev"].join("@");
    await commit(repo, `feat: write to ${personal} about it`, canonicalIdentity);

    const result = await runGateArguments(["--base", "main", "--check-commits"], {}, repo);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe(
      `PRIVACY GATE: FAIL\nemail_address: 1\ncommit_message: ${(await head(repo)).slice(0, 12)} message email_address\n`,
    );
    expect(output).not.toContain(personal);
  }, 15000);

  test.concurrent("a forge-composed 'Update branch' merge commit passes every field the gate reads", async () => {
    /* #1315 read this commit as the one that failed. It is clean on all three
       surfaces, and this pins that: the AUTHOR is an account on the forge's
       no-reply host, the COMMITTER is the forge's own web-flow identity — now
       exempt as an identity of the forge's, where before it passed only as
       some vendor's no-reply mailbox — and the MESSAGE the forge writes
       carries no address at all. The finding on that pull request came from a
       commit already on the base, which the range above no longer reads. */
    const repo = await gitRepo();
    await commit(repo, "feat: the branch's own work", canonicalIdentity);
    await runGit(repo, ["checkout", "--quiet", "main"]);
    await commit(repo, "chore: the base moves on", canonicalIdentity);
    await runGit(repo, ["checkout", "--quiet", "feature"]);
    await mergeAsForge(repo, "main", "feature");

    expect((await identityField(repo, "%P")).split(" ")).toHaveLength(2);
    expect((await identityField(repo, "%ce"))).toBe(forgeWebFlowIdentity.email);
    expect((await identityField(repo, "%ae"))).toBe(canonicalIdentity.email);

    const review = mergeBoundaryReview(repo, "main");
    expect(review.findings.size).toBe(0);
    expect(review.notices).toEqual([]);
    expect(commitMessageFindings(repo, "main").size).toBe(0);

    const result = await runGateArguments(["--base", "main", "--check-commits"], {}, repo);
    expect(result.stdout.toString()).toBe("PRIVACY GATE: PASS\n");
    expect(result.exitCode).toBe(0);
  }, 15000);

  test.concurrent("a single-parent commit with the forge's web-flow committer is attributable and named", async () => {
    /* The forge mailbox identifies a merge only when the commit graph agrees.
       A normal commit can carry the same committer identity, and that field
       remains part of what a squash merge composes into its message even when
       its author happens to carry the identical identity. */
    const repo = await gitRepo();
    const personal = ["someone", "personal.dev"].join("@");
    await commit(repo, `feat: write to ${personal} about it`, forgeWebFlowIdentity);
    const flagged = await head(repo);

    expect((await identityField(repo, "%P")).split(" ")).toHaveLength(1);
    expect((await identityField(repo, "%ae"))).toBe(forgeWebFlowIdentity.email);
    expect((await identityField(repo, "%ce"))).toBe(forgeWebFlowIdentity.email);

    const result = await runGateArguments(["--base", "main", "--check-commits"], {}, repo);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe(
      `PRIVACY GATE: FAIL\nemail_address: 2\n`
      + `commit_message: ${flagged.slice(0, 12)} message email_address\n`
      + `merge_boundary: ${flagged.slice(0, 12)} committer identity composes an attributable `
      + "Co-authored-by trailer (address withheld)\n",
    );
    expect(result.stdout.toString()).not.toContain(personal);
    expect(result.stdout.toString()).not.toContain(forgeWebFlowIdentity.email);
  }, 15000);

  test("signed landed-tip evidence applies only to the exact forge committer", async () => {
    const repo = await gitRepo();
    await commitWithIdentities(repo, "fixture change", canonicalIdentity, forgeWebFlowIdentity);
    const landed = await head(repo);
    expect(mergeBoundaryReview(repo, "main").findings.get("email_address")).toBe(1);
    expect(mergeBoundaryReview(repo, "main", [landed]).findings.size).toBe(0);
    expect(mergeBoundaryReview(repo, "main", ["a".repeat(40)]).findings.get("email_address")).toBe(1);
    const person = ["fixture", "private.dev"].join("@");
    await commitWithIdentities(repo, "fixture change", { name: "Fixture", email: person }, forgeWebFlowIdentity);
    const next = await head(repo);
    expect(mergeBoundaryReview(repo, landed, [next]).findings.get("email_address")).toBe(1);
  });

  test.concurrent("a message with a real-looking address still fails behind a forge merge, and is named", async () => {
    /* The narrowed range and the forge exemptions must not carry a person
       across with them: this commit is the branch's own, and the merge that
       follows it publishes it either way. */
    const repo = await gitRepo();
    const personal = ["someone", "personal.dev"].join("@");
    await commit(repo, `feat: write to ${personal} about it`, canonicalIdentity);
    const flagged = await head(repo);
    await runGit(repo, ["checkout", "--quiet", "main"]);
    await commit(repo, "chore: the base moves on", canonicalIdentity);
    await runGit(repo, ["checkout", "--quiet", "feature"]);
    await mergeAsForge(repo, "main", "feature");

    const result = await runGateArguments(["--base", "main", "--check-commits"], {}, repo);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(1);
    expect(output).toBe(
      `PRIVACY GATE: FAIL\nemail_address: 1\ncommit_message: ${flagged.slice(0, 12)} message email_address\n`,
    );
    expect(output).not.toContain(personal);
  }, 15000);

  test("the forge's own committer is exempt while the author of the same commit is still read", async () => {
    /* The exemption is the committer field of a commit the forge composed, and
       it covers that field only. The account that pressed the button is the
       author, and a merge whose author is a person publishes that person the
       moment the branch is squashed — so the finding survives the exemption
       and names which of the two fields it came from. */
    const repo = await gitRepo();
    const personal = ["someone", "personal.dev"].join("@");
    await commit(repo, "feat: the branch's own work", canonicalIdentity);
    await runGit(repo, ["checkout", "--quiet", "main"]);
    await commit(repo, "chore: the base moves on", canonicalIdentity);
    await runGit(repo, ["checkout", "--quiet", "feature"]);
    await mergeAsForge(repo, "main", "feature", { email: personal, name: "Someone" });

    expect((await identityField(repo, "%ce"))).toBe(forgeWebFlowIdentity.email);
    const review = mergeBoundaryReview(repo, "main");

    expect(review.findings.get("email_address")).toBe(1);
    expect(review.notices).toHaveLength(1);
    expect(review.notices[0]).toContain((await head(repo)).slice(0, 12));
    expect(review.notices[0]).toContain("author");
    expect(review.notices[0]).not.toContain("committer");
    expect(review.notices[0]).not.toContain(personal);
  });

  test("the exemption names the forge's address, and reads the name beside it", async () => {
    /* An identity is a name as well as a mailbox, and the mailbox is the only
       part of it the forge decides. A commit committed under the forge's
       address carries whatever name it was committed with — so the exemption
       drops that one address out of what the composed trailer publishes, and
       everything else on the trailer is read as it always was. */
    const repo = await gitRepo();
    const personal = ["someone", "personal.dev"].join("@");
    await commit(repo, "feat: the branch's own work", canonicalIdentity);
    await runGit(repo, ["checkout", "--quiet", "main"]);
    await commit(repo, "chore: the base moves on", canonicalIdentity);
    await runGit(repo, ["checkout", "--quiet", "feature"]);
    await mergeAsForge(repo, "main", "feature", canonicalIdentity, {
      email: forgeWebFlowIdentity.email,
      name: personal,
    });

    expect((await identityField(repo, "%P")).split(" ")).toHaveLength(2);
    expect((await identityField(repo, "%ce"))).toBe(forgeWebFlowIdentity.email);
    expect((await identityField(repo, "%cn"))).toBe(personal);
    const review = mergeBoundaryReview(repo, "main");

    expect(review.findings.get("email_address")).toBe(1);
    expect(review.notices).toHaveLength(1);
    expect(review.notices[0]).toContain("committer");
    expect(review.notices[0]).not.toContain(personal);
  });
});

// A final serial test runs after the concurrent CLI checks have returned.
// Deleting hundreds of Git fixtures exceeded Bun's default five-second hook
// timeout on hosted runners. Give cleanup a named failure and a 30-second
// budget, inside the workflow's 130-second suite deadline.
test.serial("releases privacy fixtures after all concurrent CLI checks", () => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
}, 30_000);
