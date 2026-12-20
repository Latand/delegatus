import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AGENT_INSTALL_COMMANDS, ANTIGRAVITY_INSTALL_COMMAND } from "@/lib/onboarding/agentInstallCommands";

import { installerEnvironment } from "./job";
import { cleanInstallerOutput, readLogTail } from "./log";
import { INSTALL_SOURCES, installFolderLabel, installPlatformSupport, installSourceHost, parseInstallProgram } from "./sources";

test("the button downloads the address the row's command to copy names", () => {
  for (const [source, line] of [[INSTALL_SOURCES.claude, AGENT_INSTALL_COMMANDS.claude], [INSTALL_SOURCES.antigravity, ANTIGRAVITY_INSTALL_COMMAND]] as const) {
    expect(source.kind).toBe("script");
    if (source.kind === "script") expect(line.command).toBe(`curl -fsSL ${source.url} | bash`);
  }
  expect(INSTALL_SOURCES.codex).toMatchObject({ kind: "package", name: "@openai/codex", registry: "https://registry.npmjs.org" });
  expect(installSourceHost(INSTALL_SOURCES.claude)).toBe("claude.ai");
  expect(installSourceHost(INSTALL_SOURCES.antigravity)).toBe("antigravity.google");
  expect(installFolderLabel(INSTALL_SOURCES.claude)).toBe("~/.local/bin");
});

test("a request names one of the three programs and nothing else", () => {
  expect(["claude", "codex", "antigravity"].map(parseInstallProgram)).toEqual(["claude", "codex", "antigravity"]);
  for (const other of ["copilot", "agy", "", "https://example.invalid/install.sh", "claude --force", null, 3, { program: "claude" }, ["claude"]]) expect(parseInstallProgram(other)).toBeNull();
});

test("the button runs on Linux x64 and arm64; macOS and Windows show the command; other systems have no build", () => {
  expect(installPlatformSupport("linux", "x64")).toBe("button");
  expect(installPlatformSupport("linux", "arm64")).toBe("button");
  expect(installPlatformSupport("darwin", "arm64")).toBe("command");
  expect(installPlatformSupport("darwin", "x64")).toBe("command");
  expect(installPlatformSupport("win32", "x64")).toBe("command");
  expect(installPlatformSupport("win32", "arm64")).toBe("command");
  expect(installPlatformSupport("linux", "riscv64")).toBe("no_build");
  expect(installPlatformSupport("darwin", "ppc64")).toBe("no_build");
  expect(installPlatformSupport("freebsd", "x64")).toBe("no_build");
});

test("an installer keeps the home and the network settings, and is handed no Viewer setting and no key", () => {
  /* What the Viewer's own variables hold is beside the point: none of them is handed over, whatever it is. */
  const SET = "set";
  const env = installerEnvironment({
    HOME: "/somewhere/else", USER: "fixture", PATH: "/usr/bin:/bin", LANG: "uk_UA.UTF-8", LC_ALL: "C", HTTPS_PROXY: "http://proxy.invalid:3128", https_proxy: "http://proxy.invalid:3128",
    SSL_CERT_FILE: "/etc/ssl/cert.pem", XDG_CONFIG_HOME: "/home/user/.config",
    LLV_STATE_DIR: SET, LLV_TOKEN: SET, DELEGATUS_ACCESS_KEY: SET, OPENAI_API_KEY: SET, ANTHROPIC_API_KEY: SET, GH_TOKEN: SET, CODEX_HOME: SET, CLAUDE_CONFIG_DIR: SET,
    SUDO_ASKPASS: SET, SSH_AUTH_SOCK: SET, BASH_ENV: SET, LD_PRELOAD: SET, NODE_OPTIONS: SET,
  }, "/home/user");
  expect(env).toEqual({
    HOME: "/home/user", USER: "fixture", PATH: "/usr/bin:/bin", LANG: "uk_UA.UTF-8", LC_ALL: "C", HTTPS_PROXY: "http://proxy.invalid:3128", https_proxy: "http://proxy.invalid:3128",
    SSL_CERT_FILE: "/etc/ssl/cert.pem", XDG_CONFIG_HOME: "/home/user/.config", TERM: "dumb",
  });
});

test("a log line is shown without terminal sequences and without the home's own name", () => {
  expect(cleanInstallerOutput("\u001b[1;32m✔\u001b[0m Installed to /home/user/.local/bin/claude\r\n", "/home/user")).toBe("✔ Installed to ~/.local/bin/claude\n");
  /* A progress line rewritten in place keeps its last state. */
  expect(cleanInstallerOutput("10%\r50%\r100%\ndone\n", "/home/user")).toBe("100%\ndone\n");
});

test("the tail is the log's last whole lines, read within a bound", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-install-log-"));
  try {
    const file = path.join(root, "install.log");
    expect(readLogTail(file, "/home/user")).toEqual([]);
    fs.writeFileSync(file, `${Array.from({ length: 2_000 }, (_, index) => `line ${index + 1} in /home/user/work`).join("\n")}\n\n${"x".repeat(300)}\n`);
    const tail = readLogTail(file, "/home/user");
    expect(tail).toHaveLength(12);
    expect(tail[0]).toBe("line 1990 in ~/work");
    expect(tail[10]).toBe("line 2000 in ~/work");
    expect(tail[11]).toHaveLength(200);
    expect(tail[11]!.endsWith("…")).toBeTrue();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
