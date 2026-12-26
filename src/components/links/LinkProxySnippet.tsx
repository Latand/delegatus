"use client";

import { useState } from "react";

import { useLocale } from "@/lib/i18n";
import { proxySnippets, snippetHost } from "@/lib/links/proxySnippet";

import { LinkCopyButton } from "./LinkCopyButton";

const NAMES = ["Caddy", "nginx"] as const;

/** The corrected reverse-proxy configuration beside a blocking address check,
    one server at a time, ready to copy. */
export function LinkProxySnippet({ address, port }: { address: string; port: number }) {
  const { t } = useLocale();
  const [server, setServer] = useState<(typeof NAMES)[number]>("Caddy");
  const snippets = proxySnippets(address, port);
  const text = server === "Caddy" ? snippets.caddy : snippets.nginx;
  return (
    <div className="space-y-2 rounded-[8px] border border-border bg-sunken p-3" data-linked-proxy-snippet={server}>
      <p className="text-ui font-semibold text-primary">{t("links.proxy.title", { host: snippetHost(address) })}</p>
      <p className="text-ui text-muted">{t("links.proxy.body", { port })}</p>
      <div className="flex flex-wrap items-center gap-2">
        <div role="radiogroup" aria-label={t("links.proxy.server")} className="flex gap-2">
          {NAMES.map((name) => (
            <button key={name} type="button" role="radio" aria-checked={server === name} data-linked-proxy-server={name} onClick={() => setServer(name)}
              className={`min-h-11 rounded-[8px] border px-3 text-ui font-semibold text-primary ${server === name ? "border-accent bg-accent/5" : "border-border"}`}>{name}</button>
          ))}
        </div>
        <span className="flex-1" />
        <LinkCopyButton text={text} label={t("links.proxy.copy", { name: server })} />
      </div>
      <pre data-linked-proxy-text="" tabIndex={0} aria-label={t("links.proxy.copy", { name: server })}
        className="whitespace-pre-wrap rounded-[8px] border border-border bg-raised p-3 font-mono text-label leading-[1.5] text-primary [overflow-wrap:anywhere]">{text}</pre>
    </div>
  );
}
