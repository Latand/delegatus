export const LIVE_FRAME = "/api/live-prototypes/frame/";
export const LIVE_SANDBOX = "allow-scripts allow-forms allow-modals";

export function liveFrameHeaders(resourceRoot?: string): Headers {
  const sources = resourceRoot ?? "'none'";
  const inline = resourceRoot ? `${resourceRoot} 'unsafe-inline'` : "'none'";
  return new Headers({
    "cache-control": "private, no-store",
    "content-type": "text/plain; charset=utf-8",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "access-control-allow-origin": "null",
    "permissions-policy": "autoplay=(), camera=(), geolocation=(), microphone=(), payment=(), usb=()",
    "content-security-policy": [
      `sandbox ${LIVE_SANDBOX}`, "default-src 'none'", "base-uri 'none'", "object-src 'none'",
      `script-src ${inline}`, `style-src ${inline}`, `img-src ${sources}${resourceRoot ? " data: blob:" : ""}`,
      `font-src ${sources}${resourceRoot ? " data:" : ""}`, `media-src ${sources}${resourceRoot ? " blob:" : ""}`,
      `connect-src ${sources}`, `frame-src ${sources}`, `worker-src ${sources}`, `form-action ${sources}`,
    ].join("; "),
  });
}

export function liveFrameRefusal(status: number) {
  return new Response(null, { status, headers: liveFrameHeaders() });
}
