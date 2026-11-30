import { expect, test } from "bun:test";

import {
  automountRootFromWslConf,
  configuredProjectRoots,
  isWslFrom,
  linuxPathFromWindows,
  type WslContext,
} from "./windowsPaths";

const WSL: WslContext = { wsl: true, mountRoot: "/mnt/" };
const LINUX: WslContext = { wsl: false, mountRoot: "/mnt/" };

test("a drive path copied out of Explorer names the mounted drive inside WSL", () => {
  expect(linuxPathFromWindows("D:\\projects\\RF\\app", WSL)).toBe("/mnt/d/projects/RF/app");
  expect(linuxPathFromWindows("d:/projects/app/", WSL)).toBe("/mnt/d/projects/app");
  expect(linuxPathFromWindows("  C:\\  ", WSL)).toBe("/mnt/c");
  expect(linuxPathFromWindows("E:", WSL)).toBe("/mnt/e");
});

test("a custom automount root moves the drives with it", () => {
  expect(linuxPathFromWindows("D:\\work", { wsl: true, mountRoot: "/" })).toBe("/d/work");
  expect(linuxPathFromWindows("D:\\work", { wsl: true, mountRoot: "/win/" })).toBe("/win/d/work");
});

test("a \\\\wsl$ share names this distribution's own files", () => {
  expect(linuxPathFromWindows("\\\\wsl$\\Ubuntu\\srv\\repos\\atlas", WSL)).toBe("/srv/repos/atlas");
  expect(linuxPathFromWindows("\\\\wsl.localhost\\Ubuntu\\srv\\repos", WSL)).toBe("/srv/repos");
});

test("Linux paths, relative paths and every input outside WSL are left as typed", () => {
  expect(linuxPathFromWindows("/srv/repos/atlas", WSL)).toBe("/srv/repos/atlas");
  expect(linuxPathFromWindows("notes/idea", WSL)).toBe("notes/idea");
  expect(linuxPathFromWindows("\\\\server\\share\\x", WSL)).toBe("\\\\server\\share\\x");
  expect(linuxPathFromWindows("D:\\projects", LINUX)).toBe("D:\\projects");
});

test("WSL is recognized from its session variables or its kernel, and only on Linux", () => {
  expect(isWslFrom({ WSL_DISTRO_NAME: "Ubuntu" }, "", "linux")).toBe(true);
  expect(isWslFrom({}, "6.6.87.2-microsoft-standard-WSL2", "linux")).toBe(true);
  expect(isWslFrom({}, "6.8.0-45-generic", "linux")).toBe(false);
  expect(isWslFrom({ WSL_DISTRO_NAME: "Ubuntu" }, "", "darwin")).toBe(false);
});

test("the automount root is read from wsl.conf, with /mnt/ as the default", () => {
  expect(automountRootFromWslConf("")).toBe("/mnt/");
  expect(automountRootFromWslConf("[boot]\nsystemd=true\n[automount]\nroot = /win\n")).toBe("/win/");
  expect(automountRootFromWslConf("[automount]\nroot = \"/\" # drives at the top\n")).toBe("/");
  expect(automountRootFromWslConf("[network]\nroot = /elsewhere\n")).toBe("/mnt/");
  expect(automountRootFromWslConf("[automount]\nroot = relative\n")).toBe("/mnt/");
});

test("configured project roots take either form and never the whole machine", () => {
  const env = { DELEGATUS_PROJECT_ROOTS: "D:\\projects; /srv/repos ;relative;/;D:/projects" };
  expect(configuredProjectRoots(env, WSL)).toEqual(["/mnt/d/projects", "/srv/repos"]);
  expect(configuredProjectRoots({ LLV_PROJECT_ROOTS: "/srv/repos" }, LINUX)).toEqual(["/srv/repos"]);
  expect(configuredProjectRoots({ DELEGATUS_PROJECT_ROOTS: "D:\\projects" }, LINUX)).toEqual([]);
  expect(configuredProjectRoots({}, WSL)).toEqual([]);
});
