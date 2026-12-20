/**
 * The reverse-proxy configuration that passes the address check
 * (docs/design/linked-installs.md §3.1): forward to the public entry, which
 * never vouches, and pass `Host` and `Origin` as the caller sent them. Shown
 * beside a blocking check, ready to copy. Client-safe.
 */

/** Checks a corrected proxy configuration can clear. */
const PROXY_FAULTS: ReadonlySet<string> = new Set(["host-rewritten", "open-to-internet", "http-public", "tls-failure", "unverified"]);
export const proxyCanFix = (code: string) => PROXY_FAULTS.has(code);

const NAME = /^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::\d{1,5})?$/i;
/** The host a snippet is written for, or the placeholder when the address
    holds nothing a configuration file can name safely. */
export function snippetHost(address: string): string {
  try {
    const host = new URL(address.includes("://") ? address : `https://${address}`).host;
    return NAME.test(host) ? host : "delegatus.example.com";
  } catch { return "delegatus.example.com"; }
}

export function proxySnippets(address: string, port: number): { caddy: string; nginx: string } {
  const host = snippetHost(address);
  const name = host.replace(/:\d+$/, "");
  const caddy = [
    `# Caddyfile: use this block for ${name}.`,
    "# Host and Origin pass as the browser sent them: add no header_up lines for either.",
    `${host} {`,
    `\treverse_proxy 127.0.0.1:${port}`,
    "}",
  ].join("\n");
  const nginx = [
    "# nginx: inside the http block. Names this server does not serve are closed.",
    "map $http_upgrade $connection_upgrade {",
    "\tdefault upgrade;",
    "\t''      close;",
    "}",
    "server {",
    "\tlisten 443 ssl default_server;",
    "\tssl_reject_handshake on;",
    "}",
    "server {",
    "\tlisten 443 ssl;",
    `\tserver_name ${name};`,
    `\tssl_certificate     /etc/letsencrypt/live/${name}/fullchain.pem;`,
    `\tssl_certificate_key /etc/letsencrypt/live/${name}/privkey.pem;`,
    "\tlocation / {",
    `\t\tproxy_pass http://127.0.0.1:${port};`,
    "\t\tproxy_http_version 1.1;",
    "\t\t# Pass Host as the caller sent it, and set no Origin header.",
    "\t\tproxy_set_header Host $http_host;",
    "\t\tproxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;",
    "\t\tproxy_set_header X-Forwarded-Proto $scheme;",
    "\t\tproxy_set_header Upgrade $http_upgrade;",
    "\t\tproxy_set_header Connection $connection_upgrade;",
    "\t\tproxy_buffering off;",
    "\t\tproxy_read_timeout 1h;",
    "\t\tclient_max_body_size 64m;",
    "\t}",
    "}",
  ].join("\n");
  return { caddy, nginx };
}

/** What an agent is told beside a failed check; null when no proxy change helps. */
export function proxyAdvice(code: string, address: string, entry?: { port: number; publishable: boolean }): { target: string; caddy: string; nginx: string } | null {
  if (!proxyCanFix(code) || !entry?.publishable) return null;
  return { target: `127.0.0.1:${entry.port}`, ...proxySnippets(address, entry.port) };
}
