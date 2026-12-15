/** A render path carries its content constraint in the original event.
 * Never compute it by opening a file after admission or during a replay.
 * The name alone conveys no access or checkout attribution. */
export function pictureAddress(file: string) {
  return /(?:^|[/\\])([a-f0-9]{64})-[0-9]+-[^/\\]+$/.exec(file)?.[1];
}

/** Old done rows may be rendered while the durable sweep is pending. */
export function unboundHistory(src: string) {
  if (!/^\/api\/(?:image|artifact)\?/.test(src)) return false;
  const query = new URLSearchParams(src.slice(src.indexOf("?") + 1));
  return query.has("path") && !query.has("mention") && !pictureAddress(query.get("path") ?? "");
}

/** The entire inline album query consists of one image id. */
export function albumSelector(params: URLSearchParams) {
  const values = params.getAll("id");
  return values.length === 1 && /^[a-f0-9]{20}$/.test(values[0]!) && [...params.keys()].every(key => key === "id")
    ? values[0] : undefined;
}

/** Validate the selector family before any repository or manifest lookup.
 * A historical chat URL may still carry live=1 beside its exact mention. */
export function validPictureQuery(params: URLSearchParams) {
  const keys = ["path", "mention", "live", "prototype", "taskId", "done", "media", "side", "binding"];
  if (keys.some(key => params.getAll(key).length > 1 || params.get(key) === "")) return false;
  if (params.has("id") && keys.some(key => params.has(key))) return false;
  if (params.has("prototype") || params.has("done")) {
    if (params.has("prototype") === params.has("done") || !params.has("media")
      || params.has("path") || params.has("mention") || params.has("live")) return false;
    if (params.has("prototype")) return !params.has("side") && !params.has("binding");
    const side = params.get("side");
    return !params.has("taskId") && (side === null ? !params.has("binding")
      : (side === "before" || side === "after") && /^[a-f0-9]{64}$/.test(params.get("binding") ?? ""));
  }
  if (params.has("taskId")) return params.has("path") && /^[a-f0-9]{64}$/.test(params.get("mention") ?? "")
    && [...params.keys()].every(key => ["taskId", "path", "mention"].includes(key));
  return !["media", "taskId", "side", "binding"].some(key => params.has(key))
    && (!params.has("live") || params.get("live") === "1");
}
