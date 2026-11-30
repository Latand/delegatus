import { expect, test } from "bun:test";

import { isWindowsPlace, linuxPathFromWindows, onWindowsDrive, type WslPaths } from "./windowsPaths";

const WSL: WslPaths = { mountRoot: "/mnt/", distro: "Ubuntu" };

test("a drive path copied out of Explorer names the mounted drive inside WSL", () => {
  expect(linuxPathFromWindows("D:\\projects\\foo", WSL)).toBe("/mnt/d/projects/foo");
  expect(linuxPathFromWindows("D:/projects/foo", WSL)).toBe("/mnt/d/projects/foo");
  expect(linuxPathFromWindows("d:/projects/app/", WSL)).toBe("/mnt/d/projects/app");
  expect(linuxPathFromWindows("  C:\\  ", WSL)).toBe("/mnt/c");
  expect(linuxPathFromWindows("E:", WSL)).toBe("/mnt/e");
});

test("a custom automount root moves the drives with it", () => {
  expect(linuxPathFromWindows("D:\\work", { mountRoot: "/", distro: null })).toBe("/d/work");
  expect(linuxPathFromWindows("D:\\work", { mountRoot: "/win/", distro: null })).toBe("/win/d/work");
});

test("a \\\\wsl$ or \\\\wsl.localhost share names local files only for this distribution", () => {
  expect(linuxPathFromWindows("\\\\wsl$\\Ubuntu\\srv\\repos\\atlas", WSL)).toBe("/srv/repos/atlas");
  expect(linuxPathFromWindows("\\\\wsl.localhost\\ubuntu\\srv\\repos\\", WSL)).toBe("/srv/repos");
  expect(linuxPathFromWindows("\\\\WSL$\\UBUNTU", WSL)).toBe("/");
  /* Another distribution's files are not on this filesystem. */
  expect(linuxPathFromWindows("\\\\wsl$\\Debian\\srv\\repos", WSL)).toBe("\\\\wsl$\\Debian\\srv\\repos");
  expect(linuxPathFromWindows("\\\\wsl.localhost\\Ubuntu-22.04\\srv", WSL)).toBe("\\\\wsl.localhost\\Ubuntu-22.04\\srv");
  /* Without a distribution name there is nothing to compare against. */
  expect(linuxPathFromWindows("\\\\wsl$\\Ubuntu\\srv", { mountRoot: "/mnt/", distro: null })).toBe("\\\\wsl$\\Ubuntu\\srv");
});

test("Linux paths, relative paths, other shares and every input outside WSL are left as typed", () => {
  expect(linuxPathFromWindows("/srv/repos/atlas", WSL)).toBe("/srv/repos/atlas");
  expect(linuxPathFromWindows("notes/idea", WSL)).toBe("notes/idea");
  expect(linuxPathFromWindows("D:projects", WSL)).toBe("D:projects");
  expect(linuxPathFromWindows("\\\\server\\share\\x", WSL)).toBe("\\\\server\\share\\x");
  expect(linuxPathFromWindows("D:\\projects", null)).toBe("D:\\projects");
  expect(linuxPathFromWindows("\\\\wsl$\\Ubuntu\\srv", undefined)).toBe("\\\\wsl$\\Ubuntu\\srv");
});

test("a Windows place is a drive path with a separator or a WSL share", () => {
  expect(isWindowsPlace("D:\\projects\\atlas")).toBe(true);
  expect(isWindowsPlace("d:/projects")).toBe(true);
  expect(isWindowsPlace("\\\\wsl$\\Ubuntu\\home")).toBe(true);
  expect(isWindowsPlace("\\\\wsl.localhost\\Ubuntu\\home")).toBe(true);
  expect(isWindowsPlace("D:")).toBe(false);
  expect(isWindowsPlace("D:projects")).toBe(false);
  expect(isWindowsPlace("\\\\server\\share")).toBe(false);
  expect(isWindowsPlace("/mnt/d")).toBe(false);
});

test("only a folder on a mounted drive letter is on a Windows drive", () => {
  expect(onWindowsDrive("/mnt/d/x", "/mnt/")).toBe(true);
  expect(onWindowsDrive("/mnt/d", "/mnt/")).toBe(true);
  expect(onWindowsDrive("/home/user/x", "/mnt/")).toBe(false);
  expect(onWindowsDrive("/mnt", "/mnt/")).toBe(false);
  expect(onWindowsDrive("/mnt/wsl/shared", "/mnt/")).toBe(false);
  expect(onWindowsDrive("/mnt/data", "/mnt/")).toBe(false);
  expect(onWindowsDrive("/d/x", "/")).toBe(true);
  expect(onWindowsDrive("/srv/x", "/")).toBe(false);
});
