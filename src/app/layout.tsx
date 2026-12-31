import type { Metadata, Viewport } from "next";
import "./globals.css";
import { PRODUCT_NAME } from "@/lib/brand";

import { roleAvatarDarkCss } from "@/components/brand/roleAvatarDarkCss";
import { LanguageFailure } from "@/components/LanguageGate";
import { TeamSessionGuard } from "@/components/team/TeamSessionGuard";
import { ROLE_FRAME_BOOT_SCRIPT } from "@/lib/roleFrames";
import { EARLY_READER_BOOT_SCRIPT } from "@/lib/client/earlyReader";

const ROLE_AVATAR_DARK_CSS = roleAvatarDarkCss();

export const metadata: Metadata = {
  title: PRODUCT_NAME,
  description: `${PRODUCT_NAME}: run and watch Codex and Claude agents from one board`,
};

/* The on-screen keyboard shrinks the layout instead of covering it, so the
   composer of the focused pane stays visible while typing on a phone. */
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    /* The role frame variant is an attribute the boot script sets on <html>
       before hydration (src/lib/roleFrames.ts). */
    <html lang="en" className="h-full antialiased" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: ROLE_FRAME_BOOT_SCRIPT }} />
        {/* Who is reading, asked before the scripts arrive: a saved board waits for it (src/lib/client/earlyReader.ts). */}
        <script dangerouslySetInnerHTML={{ __html: EARLY_READER_BOOT_SCRIPT }} />
        {/* The dark theme's role avatars: the costumes without the light drawing's keyline. */}
        <style dangerouslySetInnerHTML={{ __html: ROLE_AVATAR_DARK_CSS }} />
        {/* This document is the app itself, served by a Viewer that has the stream route: over plain HTTP
            its live streams share one connection (src/lib/streamMux/protocol.ts). */}
        <meta name="llv-stream-mux" content="1" />
        {/* The web app manifest (src/app/manifest.webmanifest/route.ts). Its request carries the page's
            credentials, so it is reachable where the page is, with the access key on too. */}
        <link rel="manifest" href="/manifest.webmanifest" crossOrigin="use-credentials" />
      </head>
      <body className="h-dvh overflow-hidden font-sans text-[15px]">
        {children}
        <TeamSessionGuard />
        <LanguageFailure />
      </body>
    </html>
  );
}
