# My Chrome (Extension)

A companion Chrome extension that lets a bot on **your own, self-hosted** OpenMausBot server act in **one tab you
allow**, on **a site you approved**, **while that tab is shown in its window and visible**. It is off by default, it exists only
on a self-hosted server (never on MausBot Cloud, a team's Cloud or a hosted workspace), and it is not on the Chrome
Web Store.

> **Status: built and tested for development use. Not approved for production.** See
> [Before production](#before-production). Until those gates are closed, keep `browserEngine.extension.enabled` off on
> any server that holds real data.

The extension's own install notes are in [`extension/README.md`](../extension/README.md).

## What it is for, and what it is not

Some sites refuse a browser the server starts. This lets a bot work in the Chrome you are already signed in to,
without handing the server your cookies or a debugging port. It is your real, signed-in browser, so it is built to do
little:

- Ten tools: status, snapshot, read, click, fill, type, press, scroll, navigate (inside the allowed site only), wait.
- No screenshots, uploads, downloads, scripts, other tabs, other sites, incognito windows, or frames from another site.
- A bot's clicks and typing look the same to a site as yours. Use it on low-risk sites.

A browser profile listed for the extension means "a tab I allow in my own Chrome" and nothing else. A bot on such a
profile **never** gets another browser: with the feature off, the browser not connected, or the turn not allowed, its
browser tools answer with the reason and stop.

## Set it up

1. **The server needs an `https` address of its own.** The extension dials `wss://` at the address in the server's
   settings (the public URL) and at no other. It refuses an address without TLS, on the same computer, or on a private
   network.
2. **Build and load the extension** (Chrome 125 or newer): `pnpm build:extension`, then `chrome://extensions` →
   Developer mode → Load unpacked → `extension/dist`. The id shown must be `lebhlimicfcoajncppdddfdmhlnadecf`.
3. **Turn the feature on** in the server's `config.json` (stop the server, edit, start it again):

   ```json
   {
     "browserEngine": {
       "extension": { "enabled": true, "allowedExtensionIds": ["lebhlimicfcoajncppdddfdmhlnadecf"], "profiles": [] }
     }
   }
   ```

4. **Give a bot the profile.** In Settings → Desktops & browser → Browser profiles, set a profile's browser to
   **My Chrome (Extension)**, then choose that profile for the bot.
5. **Pair the browser.** In Settings → Devices → **My Chrome (Extension)** choose **Pair a browser**. With that dialog
   open, click the extension's button in the same Chrome window. It shows the server's address as Chrome reports it for
   the tab (never an address the page writes) and the code the dialog shows. Check the address is your own server's;
   the first time a server is used, also tick that it is your own server. Then press **Pair**. A page made to look like
   this dialog on another site shows that other site's address. You can instead type the address and the code into
   the popup. Only ever use a code you made there yourself; it works once and stops working after ten minutes.
6. **Approve sites.** On a site where a bot may act, click the extension's button and choose **Allow bots on this
   site**. The extension's options list approved sites and remove them. A tab can be allowed only on a site on that
   list.

## Use it

- Open the tab, click the extension, pick the bot and how long (thirty minutes unless you say otherwise, two hours at
  most), **Allow this tab**. Chrome shows a notice bar on the tab while it is allowed.
- Ask the bot in a conversation, and keep the allowed tab visible: the tab shown in its window, the window not
  minimized or covered. Put it beside the window you chat in; you keep typing there, and the bot never takes your
  keyboard focus. Reading works with the tab in the background; anything that changes the page does not.
- **Stop** at any time: the popup's Stop, `Alt+Shift+S`, Cancel on Chrome's notice bar, or closing the tab. Stop works
  with the server unreachable.

One tab is allowed per bot, and one bot per tab. The first conversation that uses an allowed tab keeps it: another
conversation of the same bot is told that no tab is allowed for it.

## Who can use a paired browser

Only a turn that the server can show was asked by the very sign-in that paired the browser:

- A one-on-one conversation with the bot. Never a group chat, a routine, a webhook, work another bot handed in, or a
  conversation a bot opened.
- The request, every line that went into the turn with it, and every line added while the turn runs were **typed**
  by the sign-in that paired the browser, and stored by the server while it was handling that very message. A button
  press, an app's message, an edited or tried-again line, a goal, a line from another device of yours, and a line
  placed by a program do not count.
- A message that had to wait in the queue because the bot was busy does not count either. Send it again once the bot
  is free. A message that reaches the running turn at once does count.
- A turn that is also shown an earlier message the bot had not read yet, sent from another device or by other means
  while it was busy, cannot use the tab. Your next message can. This holds only while the server keeps a record of
  what the bot's engine has already read. It keeps one for Claude Code (recent versions), Codex, Muse Code and ACP
  engines, and loses it when the conversation is compacted or rewound, the bot's folder changes, or the bot moves to
  another engine. It keeps none for a model reached over an OpenAI-compatible address, such as a local model server:
  there the whole conversation is shown again every turn. Wherever there is no record, earlier lines are checked as
  the next point says.
- Only the turn your message itself started. After you answer a question card, or when a hand-off comes back, send a
  new message to let the bot use the tab again.
- Every earlier line in the conversation is yours, and every answered card was answered by you. For these the server
  checks who the sender is, not which sign-in typed the line: a line you sent from another device counts as yours once
  the bot has answered it.
- The sign-in that paired the browser is still signed in with full access. Signing it out removes the paired browser.

What this means in practice:

- Pair from the browser you will chat from, and chat from there. Your phone cannot ask for your laptop's Chrome.
- **After the server restarts, send a new message.** Which sign-in typed which line is kept in memory only, so a
  conversation's earlier request no longer counts. Tabs must also be allowed again (see below).
- A conversation that someone else or an automation has written in cannot use the tab. Start a new conversation.
- A line from another device of yours that sits right before your request, or arrives while the turn runs, stops that
  turn from using the tab.

## What the checks do and do not prove

**Visible** means: the tab is the selected tab of its window, Chrome reports that window as not minimized, and the
page reports itself visible (Chrome reports a page hidden when another tab is shown, its window is minimized, or
another window covers it completely). The window does **not** need the keyboard focus: your typing stays in the
window you are using, and what the bot sends goes only to its tab. The extension never selects a tab, raises a window
or pretends a page has the focus. "Visible" does not prove that no other window partly covers the tab, or that you
are looking.

**Nothing the bot does counts as your input.** Clicks, typing and keys reach the page as the page's own events
and editing commands, made by a few fixed scripts in the extension; none of them gives the page the "user activation"
that Chrome requires before a page may open a tab or window, go fullscreen or take the focus. So a page cannot turn
a bot action into a window that takes your keyboard, now or seconds later. While the page still holds the activation
of your own last click or key there (about 5 seconds), the bot waits before acting.

What this costs, accepted for this version: menus that open only while the mouse hovers do not open; controls that
ignore script events do not react; links and buttons that open a new tab or window are refused (the bot can
navigate the tab to an address on the allowed site instead); Tab and shortcuts are not available.

**A click** goes only where a hit test finds the element the bot named (or something inside it) in that element's
own frame, at the middle of what you see of it. It never lands on an element that holds another site's frame. A
covering element stops the click. It does not detect an element that is drawn to look like another. Nothing is
clicked or scrolled if the page was scrolled after the test, if it is scrolled further than about 260,000 pixels, or
while it is pinched in: zoom back out first.

**Typing and keys** go to the field that has the focus inside the page, so the extension first follows that focus from
the page down through frames and shadow trees. It types only when the focus ends on a field of a frame of the allowed
site, and `fill` only on the field the bot named (a list takes the option with that text). Keys are Enter, Escape,
Backspace, Delete, Space, the arrows, Home, End, PageUp, PageDown and single characters; Enter submits a form or
starts a new line as Chrome would. Copy, cut, paste and shortcuts stay with you. The wheel is turned only over the
allowed site, never over another site's frame.

**Covered windows:** Chrome reports a page hidden about a second after another window covers it (seen on macOS); an
action sent in that second still reaches the page.

**Reading** covers the main page and frames of the allowed site. A frame from another site prints as
`[not readable: other site]`. Password fields, one-time codes, card and account numbers are masked, by the field's
type, its attributes and the name it is announced by. A page that changes while it is read is not returned.

**"Dispatched" is not proof.** After anything that changes the page the bot is told to take a snapshot and check.

**When an answer is lost** (the link dropped, or the browser did not answer in time), the bot is told the action may
or may not have happened and must not repeat it. Nothing else that changes a page is sent for that bot in that
browser until the browser has said how far the action got and a snapshot has been taken after that. This holds across
a reconnect, and also if you stop the tab and allow it again. The server keeps the hold in memory for a little over
two hours and then drops it, even if you have allowed a tab again in the meantime; a server restart drops it too, and
every tab must then be allowed again.

**Look before acting.** On a tab you have just allowed, nothing that changes the page is sent until the bot has taken
a snapshot of it. So after a server restart, and on a tab allowed after a hold was dropped for its age, the bot sees
the page before it types, presses, scrolls or goes anywhere. A snapshot taken while a hold still stood counts as that
look.

**Which pages can never be allowed:** anything but `http` and `https`; browser pages, extension pages, local files;
the Chrome Web Store; addresses on this computer or a private network, written as a number or as a name like
`localhost`, `*.local`, `*.internal`.

What that filter does **not** do:

- It does not stop a public name that resolves to a private address, or a site whose address is later pointed
  elsewhere. The extension cannot look names up.
- It does not stop requests the page makes by itself.
- It does not stop a bot from typing what it knows into the allowed site. That is what allowing the site means.

The real control is the exact site a tab is allowed on, and the list of approved sites you keep in the extension.

## When things end

| What happens | Effect |
|---|---|
| You press Stop, close the tab, or cancel Chrome's notice bar | That tab is no longer allowed. The bot is told you stopped it. |
| The allowed time runs out | The same. |
| The tab leaves the allowed site | The bot's use is paused. Go back to the site and press Resume in the extension. |
| Chrome or the extension restarts | Every tab must be allowed again. |
| The server restarts | Every tab must be allowed again, and you send a new message. |
| The feature is turned off on the server | Every link closes, every tab is released, and bots are told it is off. |
| The pairing sign-in signs out, or you press Remove in Settings | The browser is unpaired. Pair it again to use it. |

## Settings

Settings → Desktops & browser shows **My Chrome (Extension)** while the feature is on: each paired browser, whether
it is connected, and which sign-in paired it. Any signed-in person with full access sees every paired browser and can
remove one. A program on the server cannot make a pairing code or change which profiles are listed: those routes take
a signed-in session only.

Taking a profile off the extension is refused while a bot still uses it, so that no bot is moved to a browser of the
server's without anyone choosing that. Give the bot another profile first.

## Going back to a release without this feature

**Mandatory, in this order.** An older release does not know `browserEngine.extension`. It would drop the key and
treat a listed profile as an ordinary built-in browser profile, so a bot left on one would quietly start working in a
browser of the server's.

1. Turn the flag off (`"enabled": false`). Links close and tabs are released.
2. Give every bot on an extension profile another browser profile.
3. Empty `browserEngine.extension.profiles`.
4. Run the rollback check and keep its output. It reads the stored settings and bots, so it also works with the
   server stopped:

   ```bash
   node dist-server/browser/extension/rollback-check.js --data=/path/to/data
   ```

   It must print `rollback check passed for /path/to/data: no extension profile is in use` and exit with 0. While
   anything is left it exits with 1 and names each item, for example:

   ```text
   rollback check FAILED for /path/to/data: do not start an older release on this data yet
   - browserEngine.extension.enabled is on: turn it off
   - browser profile mine is still listed in browserEngine.extension.profiles: remove it
   - bot bot-a is still assigned to extension profile mine: give it another browser profile
   ```

5. Only after a passing check, switch to the older release.

## Before production

These are owner gates outside this work. The feature must stay off in production until each is closed.

| Gate | What must be true |
|---|---|
| G-PROD-L | The server does not trust requests from its own machine as the owner: `OMB_LOOPBACK_TRUST` is not `owner`. |
| G-PROD-B | Bot shells run boxed (bot-box on), apart from the server's own files and memory. |
| G-PROD-R | The production rollback tool runs the rollback check above and refuses to switch releases when it fails. |
| G-PROD-B3 | Checked on production: lines from the device that will pair carry the owner as sender, and whether that device signed in by email or by pairing code. |

Known and accepted limits that stay after those gates: what a page shows can steer a bot (keep to low-risk sites);
content placed in a conversation by other means can reach a bot's context even though it can never ask for the tab;
and earlier lines of a conversation are checked by sender, so a sign-in that can pass as you (with email sign-in,
anyone who can read that mailbox) can leave lines that a later turn of yours is shown.

## What a bot is told, and what to do

| The bot says | Do this |
|---|---|
| It is turned off on this server | Turn it on in `config.json`, or give the bot another browser profile. |
| Your Chrome is not connected | Open Chrome with the extension; check the popup shows it paired and connected. |
| You have not allowed a tab for it in this conversation | Allow the tab from the popup. A tab allowed for another conversation stays with that one. |
| Only a conversation you write yourself, from the device you paired on, can use your Chrome | Start a new conversation from that device and ask there. After a server restart, send a new message. |
| The allowed tab cannot be seen | Show that tab in its window and keep the window visible (not minimized or covered). You can keep typing in another window. |
| The keyboard focus is in a part of the page that belongs to another site | Nothing was typed. The bot should click or fill a field of the allowed site first. |
| You were just using the tab yourself | Nothing to do: the bot waits a few seconds after your own click or key there, then acts. |
| That link or button opens a new tab | Open it yourself, or let the bot navigate the tab to the address. |
| Something else covers that element | Close the dialog or overlay, or let the bot take a new snapshot. |
| The page is pinched in | Zoom the page back out with two fingers. Chrome's own zoom (larger or smaller text) is fine. |
| The page was still moving | Nothing to do: the bot takes a snapshot when the page has come to rest and acts again. |
| The page is scrolled too far | Scroll back up, or open what you need in a shorter page. |
| It has not looked at this tab since you allowed it | Nothing to do: the bot takes a snapshot first. |
| The tab left the site you allowed | Go back and press Resume in the extension. |
| Its last action may or may not have happened | Let it take a snapshot. It will not repeat the action blindly. |
