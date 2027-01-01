# Link computers without typing an address or code

The December 2026 design covers a home computer (A) and a reachable HTTPS server (B).
The agent finds the route. The owner checks the address on A and presses **Allow and
continue**, then **Link** on B. Each site checks its own owner session. Before Allow, even a willing
foreign server receives no request from an agent preview (#4650).
One press would require prior delegation on B. No browser extension is needed.

## What already works at d4f39325

[M.14](linked-installs.md#m14-one-click-linking) supports two-way sync with only A calling.
In `src/lib/links/`, `ensureSelf` creates A’s identity without an address. The seat or
operator’s session can check a saved local address, propose to a supplied address or share
separately. Stages and member agents cannot (`agentLinksHttp.ts`).
`linkProposalSeat.ts` holds collection for new addresses until a local answer, and all
team proposals for an active owner. Solo retains an exception for revoked peers.
The original seat path could send the request before that answer. Owners can also start
directly in the dialog. A keeps a verifier and sends its digest. Both sides show a short
match. A collects the pairing code once (`handoff.ts`, `handoff.http.test.ts`).

## Find the route

Use a browser on A signed in to both. Use `link_check_address` to try this machine’s
configured public origin, saved HTTPS address and phone access origin. Check without saving.
Strip paths, queries and fragments locally, especially the phone sign-in link. For the other
machine use a Delegatus link in its deployment notes or prior owner instructions. Never guess,
scan the network or inspect browser history. Stop on ambiguous matches.

**Home and HTTPS server.** Home calls. The agent passes the server origin to `link_propose`
in preview mode. If unknown, say “Ask the server agent in your home computer’s browser.”
Only a fresh preview result in the initiating owner’s active conversation opens A’s dialog.
Ignore prose and history. On B use “accept here” in preview. B cannot dial home, so its
desktop page checks whether the launcher’s default local entry answers before navigating
there in place (`bin/cli.mjs`). Pass only
the page’s HTTPS origin in the fragment. Clear it on arrival. This gives A its first hint.
On phones, blocked navigation or custom ports say “Ask in Delegatus on the home computer.”
If neither path finds the site, report the missing route. Never ask for an address.

**LAN (later).** Use an existing HTTPS site or resolve its advertised name and port via local DNS
service discovery. If both accept, the asked side calls. If only one accepts, ask on the
other. On isolated Wi-Fi, duplicate names, plain HTTP or two local-only listeners, offer
SSH or a private network. Keep the HTTPS rule in `peerTarget`.

**Tailscale (later).** Same direction and screens. Match one online device in
[client status](https://tailscale.com/docs/reference/tailscale-cli).
Use its full DNS name. Check HTTPS and B’s Serve mapping to the safe entry. Report an
offline device, missing mapping or access denial there. Membership grants no link rights.

**SSH (later).** Use an owner-approved SSH alias on A to reach B (PR 3). A shell login alone
confers no right to link. If delegation is missing, say so and offer HTTPS where available.

**Separate homes.** “Neither computer can reach the other. I can help set up a private
network.” No confirmation yet. They need a third party or a network change. A linked third
machine needs a separate tunnel and permission. A directory can introduce peers but some
routers still need a relay. Recommend Tailscale. An authorized agent on each side can prepare
it. Finish enrollment and any admin approval first. Then use the Tailscale flow.
The provider may [relay traffic](https://tailscale.com/docs/reference/connection-types).

## Two screens in the same tab

**A · LinkedSettingsDialog.** Show A’s local label and the name supplied in the request.
B has received no HTTP request yet. Label that name “Name from the request · unverified”
or “Назва з прохання · не перевірена”. Directly below it, emphasize the complete HTTPS
origin including any non-default port. Isolate its direction and wrap it.

> Delegatus verified this address. Do you recognize it? Check this code on the next screen.
> **Allow and continue** · **Cancel**
>
> Delegatus перевірив цю адресу. Ви її впізнаєте? Звірте цей код на наступному екрані.
> **Дозволити й продовжити** · **Скасувати**

**B · LinkAuthorize.** Open `/links/authorize?request=…` automatically in place. Team sign-in
keeps the path and query. Open a key-protected solo site in a signed-in browser. Show A’s reported label and B’s own label. When the request
named B differently, show the two names side by side with their sources. If they agree,
show the name once. Use isolated plain text for every name. A accepts up to 400 input
units. Normalize controls and whitespace and display at most 100 UTF-16 units.

> Does this code match the one you just saw? Link only if both codes match and you started
> the request. **Link** · **Refuse**
>
> Цей код збігається з попереднім? З’єднуйте, лише якщо коди збігаються й запит
> надіслали ви. **З’єднати** · **Відхилити**

## What Allow trusts

Allow trusts the exact HTTPS address on the home screen. Delegatus checks the
certificate and shows whether this address has been linked before. A first
meeting gives it no independent way to identify the person at that site.
A site can claim that its owner pressed Link and supply the matching code.
**If you allow a wrong address, that site gets the projects listed on your
screen until you disconnect it.** Disconnecting cannot recall copies it received.

Each screen lists the projects visible from that computer by name, including any
explicit project choice. A changed list requires another review. Each computer
stores its own list. It sends names only for projects still shared locally and
on that list. Boards, tasks, agents and project seat messages require the project
on both computers. Telegram history receipts have no project key in v1, so a
limited link leaves them with the sender. A project shared later stays off until
the owner selects it for this machine in Linked installs. Removing the connection
ends local access before any attempt to contact the other computer.

The home owner can turn off direct messages between Legatus seats on the first
screen. The receiving page shows the choice. Allow records it on the proposal
and Link accepts it for the grant. The optional `legatus` flag defaults to off
when absent. Seat messaging enforces this flag separately.

Existing links and manual codes keep the install-wide policy. Limited records
use separate arrays in the same version-one files. On rollback an older reader
skips these links and credentials. It can still use ordinary links. Upgrade both
computers for both limits. An older endpoint applies its own sharing policy.

## Signing in on a solo install

When an access key protects the site, run `delegatus team link-owner` in the
install’s terminal. Use `--origin` for a different browser origin. Open the private
link in a separate tab of the browser that already has access to Delegatus.
It works once within 15 minutes. Return to the request tab and reload it to
continue with the same request. The linking session lasts up to 30 days and
rotating the access key invalidates it. The access key and the normal session
issued on navigation cannot authorize a link or a manual code on their own.

## What changes behind the buttons

1. A fresh tool result signals the focused conversation through `useLogTail`.
   `linkPreview.ts` holds the target and name under a random ticket for one minute.
   The owner’s browser exchanges it once for a review in that conversation. A fragment
   carries only the HTTPS origin. In this direction the hostname supplies the initial
   name. Neither path accepts approval through a URL. Ignore framed previews.
2. Preview and start use `/api/links/connect`. Both presses require `linkOwner` in
   `browser.ts`, including `operatorBrowserRequest`, same origin and active team ownership.
   Reject services and agent capabilities even alongside a cookie. The manual code and
   direct proposal routes require the same browser authority.
3. Before enabling Allow, verify the certificate and hostname without sending HTTP.
   Use only public DNS answers for the HTTPS preview. Pin the resolved address for each
   call, repeat the address checks on subsequent calls and never follow redirects.
   The existing explicit project path also supports literal IPv4 loopback locally.
4. Filing a request discloses A’s identity. To show the match first, draw the same verifier
   early. Use `ensureSelf` on A. Hold the verifier, origin, owner session, label and install
   in A’s Viewer under a separate random preview id. Recheck these bindings before use.
   Previews expire after ten minutes, on cancellation or on restart. Tickets and previews share a five-slot
   limit. Expired entries leave on access. No agent receives a verifier or approval URL
   in the tool reply.
5. Allow consumes that id once. Start the existing operator proposal for exactly that
   target and verifier without projects. Never reuse another match. Explicit project
   proposals still need their existing sharing decision. Even the older agent command
   must wait for Allow before contacting an unfamiliar address. Open the returned
   confirmation URL in this tab. The review sets the limit for this link. Shared boards can sync after redemption.
6. Carry the optional `requestedName` in M.14’s request. B stores it on the request
   alongside the challenge and A’s label. A repeat cannot change the name or install.
   B’s page reads the selected request only. A URL parameter cannot replace the name.
7. For unsaved B require the access key and publishable entry. Call `ensureSelf`.
   Bind the admitted HTTPS origin (`browserOriginForRequest`) to request and code.
   Require that origin on the approval page, claim and pair. Require `checkAddress`
   to pass at approval and mint. Recheck key and safe entry after waits, at pair and
   on grant use. Keep unsafe proxy refusals. Never call `saveAddress` or change allowed
   hosts. Ignore any origin supplied in the public request body.
8. Keep three-second polling and restart recovery. Refusal, cancellation or expiry ends
   polling. Show blocked checks on B. On a lost Allow reply look for the matching proposal
   and peer before retrying. Keep pairing and first sync errors separate on A.

## Security tests

| Attempt | Expected result |
| --- | --- |
| Stranger copies a name | Requests stay hidden and limited. B’s owner checks the match. |
| Misled agent picks a foreign server | Even a willing server gets no request before Allow. |
| Wrong or changed site | Show full origin. Recheck TLS each call. Stop on mismatch. |
| Replay or swap | Expiry, verifier, install binding and single-use code allow one grant at most. |
| Forged press | Refuse framed, cross-site, agent, service, key-only and non-owner actions. |
| Wrong site claims approval | It sees only reviewed projects, even if it advertises every key. |
| A later project becomes shared | Each owner must enable it separately for this link. |

## Deferred

Keep [§5.2](linked-installs.md#52-direct-peers-and-the-separate-install-ping). No Delegatus
relay, rendezvous, automatic network changes or new board sync format.

## Build order

1. **Home and HTTPS in two presses.** Reuse the existing dialog, approval page, request,
   verifier, pairing, polling and recovery. The test server already supports
   `--no-address`. Use it for fresh installs with a fixture TLS proxy. Cover both starts,
   the security table, restart, withdrawal, duplicate clicks, unsafe proxy, one grant,
   sync and unchanged settings in the HTTP, consent, address and MCP tests. Exercise
   live results and names in DOM tests. In the kanban browser driver use two origins,
   long differing labels, both languages and themes, phone and desktop. Assert two presses
   with no typing or popup. Keep old forms, project proposals and code tests green.
2. **Optional private discovery** (~200 lines plus tests). Extend `agentLinksHttp.ts`,
   `bin/tailscale.mjs` and `src/lib/access/phoneAccess.ts`. Test fake DNS and CLI replies, stale
   devices and both directions in MCP integration. Link over LAN or Tailscale in two presses.
3. **Optional delegated SSH** (~400 lines plus tests). Reuse A’s preview and owner press.
   Show “Link {A} with {B} over SSH?” and the pinned destination. Extend `client.ts`,
   `linkRequests.ts` and `bin/cli.mjs`. A’s Viewer uses a restricted SSH command to learn B’s
   identity and safe entry and carry peer calls. B checks its prior grant to the SSH principal
   for A and an active owner before approving that exact request. Keep credentials outside
   agent access. Save the pinned route with the peer so sync never dials a reused local port.
   Fail on changed host key or lost delegation. Exercise both failures, reconnect, sync
   and revoke in `handoff.http.test.ts`. The owner presses Link once on A.

**Updates.** Update both for the full flow. Existing links need neither update. An older B with
a saved address can accept the current request. Test both upgrade orders. Explain missing
support without silently switching to a code.
