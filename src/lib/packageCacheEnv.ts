import os from "node:os";
import path from "node:path";

export const PACKAGE_CACHE_KEYS = ["BUN_INSTALL_CACHE_DIR", "UV_CACHE_DIR", "PIP_CACHE_DIR", "GOMODCACHE", "GOCACHE", "GOTOOLCHAIN"] as const;

export function defaultPipCacheDir(source: NodeJS.ProcessEnv, home: string): string {
  if (process.platform === "win32") {
    return path.join(source.LOCALAPPDATA || path.join(home, "AppData", "Local"), "pip", "Cache");
  }
  const cache = source.XDG_CACHE_HOME || (process.platform === "darwin" ? path.join(home, "Library", "Caches") : path.join(home, ".cache"));
  return path.join(cache, "pip");
}

function goBuildCache(home: string, local: string, cache: string) {
  if (process.platform === "win32") return path.join(local, "go-build");
  if (process.platform === "darwin") return path.join(home, "Library", "Caches", "go-build");
  return path.join(cache, "go-build");
}

/** Resolve cache defaults while the launch still has the machine's HOME and
 * XDG values. The child can replace both without changing its package caches. */
export function packageCacheDefaults(source: NodeJS.ProcessEnv, scratch?: string) {
  const home = source.HOME || os.homedir();
  const cache = source.XDG_CACHE_HOME || path.join(home, ".cache");
  const local = source.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const bun = source.BUN_INSTALL || path.join(source.XDG_CACHE_HOME || home, ".bun");
  const go = source.GOPATH?.split(path.delimiter).find(Boolean) || path.join(home, "go");
  const persistent = (directory: string, name: string) => {
    if (!scratch) return directory;
    const relative = path.relative(scratch, directory);
    return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))
      ? path.join(path.dirname(scratch), "package-cache", name)
      : directory;
  };
  return {
    BUN_INSTALL_CACHE_DIR: persistent(path.join(bun, "install", "cache"), "bun"),
    UV_CACHE_DIR: persistent(process.platform === "win32" ? path.join(local, "uv", "cache") : path.join(cache, "uv"), "uv"),
    PIP_CACHE_DIR: persistent(defaultPipCacheDir(source, home), "pip"),
    GOMODCACHE: persistent(path.join(go, "pkg", "mod"), "go"),
    GOCACHE: persistent(goBuildCache(home, local, cache), "go-build"),
    // Go downloads selected toolchains as modules under GOMODCACHE.
    GOTOOLCHAIN: "auto",
  };
}
