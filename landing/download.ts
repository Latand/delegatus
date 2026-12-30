/*
 * /download/mac and /download/deb: the installers of the newest stable release.
 *
 * GitHub's API names the newest release that is neither a draft nor a
 * prerelease, and its files; the visitor is redirected to the file on GitHub,
 * which counts the download. The API allows 60 anonymous calls an hour per
 * address, and a Worker shares its outgoing addresses with other Workers. When
 * it refuses, the tag comes from <repo>/releases/latest, GitHub's permanent
 * link, and a HEAD request finds the .sha256 file that publish.yml uploads
 * beside each installer. The installer itself is never requested here: GitHub
 * counts a HEAD request as a download too.
 *
 * Each data centre keeps the last good answer. While GitHub does not answer, or
 * the newest release has no such file yet, that answer is served; without one
 * the visitor gets the releases page.
 */
const LATEST_API = "https://api.github.com/repos/Latand/delegatus/releases/latest";
const RELEASES = "https://github.com/Latand/delegatus/releases";
/* The names .github/workflows/publish.yml attaches. */
const FILES: ReadonlyMap<string, (version: string) => string> = new Map([
  ["/download/mac", (version: string) => `Delegatus-${version}-mac.dmg`],
  ["/download/deb", (version: string) => `delegatus_${version}_all.deb`],
]);
const FRESH_MS = 5 * 60_000;
const RETRY_MS = 60_000;
const TIMEOUT_MS = 3_000;
const KEEP_SECONDS = 30 * 24 * 60 * 60;

/* The address to redirect to (null when none was ever found) and when to ask GitHub again. */
type Answer = { url: string | null; until: number };

/* The cache only saves requests and bridges outages: its failure is a miss. */
async function readAnswer(key: string): Promise<Answer | null> {
  try {
    const hit = await (await caches.open("downloads")).match(key);
    return hit ? await hit.json() as Answer : null;
  } catch {
    return null;
  }
}

async function keepAnswer(key: string, answer: Answer): Promise<void> {
  try {
    await (await caches.open("downloads")).put(key, Response.json(answer, { headers: { "Cache-Control": `public, max-age=${KEEP_SECONDS}` } }));
  } catch { /* the next visitor asks GitHub again */ }
}

const ask = (url: string, method: "GET" | "HEAD") =>
  fetch(url, { method, redirect: "manual", headers: { "User-Agent": "release-redirect" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
const fileUrl = (version: string, name: string) => `${RELEASES}/download/v${version}/${name}`;

/* The newest release's file by the API: null when the release does not hold it. Throws when the API gives no usable answer. */
async function fromApi(file: (version: string) => string): Promise<string | null> {
  const response = await ask(LATEST_API, "GET");
  if (response.status !== 200) throw new Error(`GitHub API answered ${response.status}`);
  const release = await response.json() as { tag_name: string; assets: { name: string; state: string }[] };
  const version = /^v(\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1];
  if (!version) return null;
  const name = file(version);
  return release.assets.some(asset => asset.name === name && asset.state === "uploaded") ? fileUrl(version, name) : null;
}

/* The same without the API. */
async function fromLinks(file: (version: string) => string): Promise<string | null> {
  const latest = await ask(`${RELEASES}/latest`, "HEAD");
  const version = /\/releases\/tag\/v(\d+\.\d+\.\d+)$/.exec(latest.headers.get("Location") ?? "")?.[1];
  if (!version) return null;
  const url = fileUrl(version, file(version));
  // GitHub redirects to the storage of a file the release holds, and answers 404 otherwise.
  return (await ask(`${url}.sha256`, "HEAD")).status === 302 ? url : null;
}

const newestFile = (file: (version: string) => string) => fromApi(file).catch(() => fromLinks(file)).catch(() => null);

async function downloadUrl(key: string, file: (version: string) => string): Promise<string> {
  const kept = await readAnswer(key);
  if (kept && kept.until > Date.now()) return kept.url ?? RELEASES;
  const url = await newestFile(file);
  if (url) {
    await keepAnswer(key, { url, until: Date.now() + FRESH_MS });
    return url;
  }
  // Another visitor may have found the file while this request waited.
  const last = await readAnswer(key);
  if (last && last.until > Date.now()) return last.url ?? RELEASES;
  await keepAnswer(key, { url: last?.url ?? null, until: Date.now() + RETRY_MS });
  return last?.url ?? RELEASES;
}

/* The redirect for a download path, or null for any other path. */
export async function downloadResponse(request: Request): Promise<Response | null> {
  const { origin, pathname } = new URL(request.url);
  const file = FILES.get(pathname);
  if (!file) return null;
  const headers = { "Cache-Control": "no-store" };
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { ...headers, Allow: "GET, HEAD" } });
  return new Response(null, { status: 302, headers: { ...headers, Location: await downloadUrl(origin + pathname, file) } });
}
