# OpenMausBot: My Chrome (companion extension)

Lets a bot on **your own, self-hosted** OpenMausBot server act in **one tab you allow**, on a **site you approved**,
**while that tab is shown in its window and visible**. Off by default on the server. Not on the Chrome Web Store: it is loaded
unpacked.

Extension id: `lebhlimicfcoajncppdddfdmhlnadecf` (fixed by `key` in `manifest.json`; the private half of that key was
discarded, so nobody can publish under this id).

## Build

```bash
pnpm build:extension
```

The unpacked extension is in `extension/dist`. `node extension/build.mjs --test` writes `extension/dist-test`, which
adds hooks for the end-to-end tests: never install that one.

## Install (Chrome 125 or newer)

1. Open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked**, pick `extension/dist`.
2. Check the id shown equals the one above.
3. On the server, in `config.json`:
   `"browserEngine": { "extension": { "enabled": true, "allowedExtensionIds": ["lebhlimicfcoajncppdddfdmhlnadecf"], "profiles": ["<a browser profile id>"] } }`
   and give a bot that browser profile.
4. In OpenMausBot **Settings → Devices → My Chrome (Extension)**, choose **Pair**. With that dialog open, click the
   extension's button in the same window: it shows the server's address, read from the tab by Chrome, and the code.
   Check the address is your server's (the first time, also tick that it is your own server) and press **Pair**. You can
   instead type the `https://` address and the code into the popup. Only ever use a code you made there yourself.
5. On a site where a bot may act, click the extension's button and choose **Allow bots on this site** (the extension's
   **options** list and remove approved sites).

## Use

- Open the tab, click the extension, pick the bot and how long, **Allow this tab**. Chrome shows a notice bar while a
  tab is allowed; closing that bar stops the bot.
- Ask the bot in a conversation you write yourself, from the device you paired on, and keep the allowed tab visible
  (beside the window you chat in is fine; the bot never takes your keyboard focus).
- **Stop:** the popup's Stop button, `Alt+Shift+S`, the notice bar's Cancel, or closing the tab. Stop works with the
  server unreachable.

## What it can and cannot do

- Ten browser tools: status, snapshot, read, click, fill, type, press, scroll, navigate (same site only), wait.
- No screenshots, uploads, downloads, scripts, other tabs, other sites, incognito, or frames from another site.
- It never opens browser pages, local files, private-network addresses or the Chrome Web Store.
- A bot acts in your signed-in session, so a site takes its actions as made from your browser. Use it on low-risk sites.
- Its clicks, typing and keys reach the page as the page's own events, never as your input, so a page cannot use them
  to open a tab or window or take your keyboard. Menus that open only on hover, Tab, shortcuts and links that open a
  new tab do not work. It waits a few seconds after your own click or key in the tab before acting.
- After the browser restarts, or the extension's worker does, every tab must be allowed again.

## Permissions

`debugger` (to read and act in the tab you allow), `storage` (your server address, device id, approved sites),
`alarms` (to keep the link alive), `activeTab` and `scripting` (only when you click the extension's button: its address,
and on your server's Pair dialog the code it shows). No host permissions, no `tabs` permission, no content scripts.
