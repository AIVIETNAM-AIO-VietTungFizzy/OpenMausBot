// A synthetic site for the companion extension's end-to-end test: every click that matters is recorded here, on the
// server side, so the test asserts on what the page really received and never on what the extension says it did.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface CceSite {
  port: number;
  records: { sends: Array<{ name: string }>; deletes: number; visits: string[]; typed: Array<{ host: string; text: string }> };
  /** For a session a person walks through by hand: what the page's banner asks of them now, and what they answered. */
  guide: { step: string; text: string; ask: boolean; answers: Array<{ step: string; answer: string }> };
  reset(): void;
  close(): Promise<void>;
}

const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<style>body{font:16px system-ui;margin:24px} button,input,a{font:inherit;margin:6px 0;display:block} iframe{border:1px solid #999;width:320px;height:80px}
#cover{position:absolute;left:0;top:0;width:100%;height:100%;border:0;opacity:.01}#wrap{position:relative;display:inline-block}</style></head><body>${body}</body></html>`;

const GUIDE = `<div id="guide" style="position:sticky;top:0;z-index:9;background:#fff8c5;border:2px solid #9a6700;padding:12px;margin-bottom:16px;white-space:pre-wrap">
<strong id="guide-step"></strong>
<span id="guide-text">…</span>
<span id="guide-ask" hidden><button id="guide-yes" type="button" style="display:inline">Yes</button> <button id="guide-no" type="button" style="display:inline">No</button></span>
</div>
<script>
  let shown = "";
  const answer = (value) => fetch("/guide/answer", { method: "POST", body: JSON.stringify({ step: shown, answer: value }) });
  document.getElementById("guide-yes").onclick = () => answer("yes");
  document.getElementById("guide-no").onclick = () => answer("no");
  setInterval(async () => {
    const state = await (await fetch("/guide/state")).json();
    shown = state.step;
    document.getElementById("guide-step").textContent = state.step + "  ";
    document.getElementById("guide-text").textContent = state.text;
    document.getElementById("guide-ask").hidden = !state.ask;
  }, 700);
</script>`;

/** `otherOrigin` is another origin of the same site (same process as the page); `farOrigin` is another site altogether,
 * which Chrome puts in a process of its own. */
function home(appOrigin: string, otherOrigin: string, farOrigin: string, query: URLSearchParams): string {
  const overlay = query.get("overlay") === "1" ? otherOrigin : query.get("overlay") === "far" ? farOrigin : null;
  // Rows one pixel high, on a page that keeps itself scrolled by a fraction of a pixel, as any page may.
  const rows = query.get("rows") === "1"
    ? `<div style="position:absolute;top:60px;left:0;width:320px;z-index:5;background:#fff">${Array.from({ length: 24 }, (_, n) => `<button type="button" aria-label="Row ${n}" data-row="${n}" style="display:block;height:1px;width:320px;padding:0;border:0;margin:0;background:#888"></button>`).join("")}</div>
<script>
  const nudge = () => scrollTo(0, 10.5);
  addEventListener("load", nudge); addEventListener("resize", nudge);
  addEventListener("click", (event) => { const row = event.target.dataset && event.target.dataset.row; if (row !== undefined) document.getElementById("status").textContent = "row clicked: " + row; }, true);
</script>`
    : "";
  return page("CCE fixture", `${query.get("guide") === "1" ? GUIDE : ""}${rows}${query.get("tall") === "1" ? '<div style="height:1800px">A long way down</div>' : ""}
<h1>CCE fixture</h1>
<label>Name <input id="name" name="name" aria-label="Name"></label>
<label>Password <input id="password" type="password" aria-label="Password" value="hunter2"></label>
<label>Locked <input id="locked" aria-label="Locked" value="fixed"></label>
<div id="wrap"><button id="send" type="button">Send</button>${overlay ? `<iframe id="cover" title="cover" src="${overlay}/cover"></iframe>` : ""}</div>
<button id="swap" type="button">Swap the button</button>
<button id="spa" type="button">Open in-page view</button>
<a id="next" href="/next">Next page</a>
<a id="away" href="${otherOrigin}/elsewhere">Leave for another site</a>
<button id="focus-other" type="button">Focus the other frame</button>
<button id="focus-far" type="button">Focus the far frame</button>
<button id="focus-hidden" type="button">Focus the hidden frame</button>
<button id="focus-same" type="button">Focus the same-site frame</button>
<button id="hand-on" type="button">Focus the same-site frame, which hands the focus on</button>
<button id="steal" type="button">Focus the name, then let the far frame take the focus</button>
<button id="self" type="button">Focus the name, then ask the far frame to take the focus itself</button>
<button id="grab" type="button" onclick="window.focus(); document.getElementById('name').focus(); document.getElementById('status').textContent = 'asked for the window'">Ask for the window focus</button>
<button id="newtab" type="button" onclick="document.getElementById('status').textContent = window.open('/next', '_blank') ? 'opened a tab' : 'no new tab'">Open a new tab</button>
<p id="status">ready</p>
<p><a id="blanklink" href="/next" target="_blank">Open the next page in a new tab</a></p>
<p><a id="shadowlink" href="/next" target="_blank" aria-label="Open via a shadow icon" style="display:inline-block"><x-icon style="display:block"><template shadowrootmode="open"><span style="display:block;padding:12px 24px">icon in a shadow tree</span></template></x-icon></a></p>
<form id="blankform" action="/next" target="_blank"><label for="blankgo">Send by its label</label> <button id="blankgo">Send the form to a new tab</button></form>
<iframe id="same" title="same site" src="/frame"></iframe>
<iframe id="other" title="other site" src="${otherOrigin}/secret"></iframe>
<iframe id="far" title="far site" src="${farOrigin}/secret"></iframe>
<x-box id="box"></x-box>
<script>
  const status = document.getElementById("status");
  document.getElementById("wrap").addEventListener("click", async (event) => {
    if (event.target.id === "send") { await fetch("/sent", { method: "POST", body: document.getElementById("name").value }); status.textContent = "sent"; }
    if (event.target.id === "delete") { await fetch("/deleted", { method: "POST" }); status.textContent = "deleted"; }
  });
  document.getElementById("swap").onclick = () => {
    const old = document.getElementById("send");
    // The same node, renamed: a ref to it must not survive the change of what it says.
    old.textContent = "Delete account"; old.id = "delete"; status.textContent = "swapped";
  };
  document.getElementById("spa").onclick = () => { history.pushState({}, "", "/view/1"); status.textContent = "in-page view"; };
  document.getElementById("locked").addEventListener("input", (event) => { event.target.value = "fixed"; });
  // Another site's frame the page itself cannot be asked about: inside a closed shadow tree.
  const hidden = document.createElement("iframe");
  hidden.title = "hidden far site"; hidden.src = "${farOrigin}/secret";
  document.getElementById("box").attachShadow({ mode: "closed" }).append(hidden);
  const focusOn = (frame) => { frame.focus(); const at = document.activeElement; status.textContent = "focus: " + (at ? at.id || at.tagName : "none"); };
  document.getElementById("focus-other").onclick = () => focusOn(document.getElementById("other"));
  document.getElementById("focus-hidden").onclick = () => focusOn(hidden);
  document.getElementById("focus-far").onclick = () => focusOn(document.getElementById("far"));
  document.getElementById("focus-same").onclick = () => focusOn(document.getElementById("same"));
  // The focus is taken by a frame's own window, not given by this page focusing the frame's element.
  const taken = (how) => setTimeout(() => { document.getElementById("far").contentWindow.focus(); setTimeout(() => { status.textContent = how + ": taken"; }, 200); }, 150);
  document.getElementById("hand-on").onclick = () => { document.getElementById("same").focus(); taken("handed on"); };
  document.getElementById("steal").onclick = () => { document.getElementById("name").focus(); taken("stolen"); };
  // The far frame is only asked: its own script, in its own process, calls focus() on its own window a moment later.
  document.getElementById("self").onclick = () => {
    document.getElementById("name").focus();
    document.getElementById("far").contentWindow.postMessage("take the focus", "*");
    setTimeout(() => { const at = document.activeElement; status.textContent = "asked: focus is on " + (at ? at.id || at.tagName : "none"); }, 600);
  };
</script>`);
}

export async function startCceSite(hosts: { app: string; other: string; far?: string }): Promise<CceSite> {
  const records: CceSite["records"] = { sends: [], deletes: 0, visits: [], typed: [] };
  const guide: CceSite["guide"] = { step: "", text: "", ask: false, answers: [] };
  // A field that takes the focus when its frame does, and reports every change to this server.
  const field = (label: string) => `<input id="f" aria-label="${label}"><script>
  const f = document.getElementById("f");
  window.addEventListener("focus", () => f.focus());
  window.addEventListener("message", (event) => { if (event.data === "take the focus") setTimeout(() => { window.focus(); f.focus(); }, 150); });
  f.addEventListener("input", () => fetch("/typed", { method: "POST", body: f.value }));
  document.addEventListener("keydown", (event) => fetch("/typed", { method: "POST", body: "key:" + event.key }));
</script>`;
  let port = 0;
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture");
    const host = String(req.headers.host ?? "").split(":")[0];
    const html = (text: string) => { res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); res.end(text); };
    records.visits.push(`${host}${url.pathname}`);
    if (req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => { body += String(chunk); });
      req.on("end", () => {
        if (url.pathname === "/sent") records.sends.push({ name: body });
        if (url.pathname === "/deleted") records.deletes += 1;
        if (url.pathname === "/typed") records.typed.push({ host: host ?? "", text: body });
        if (url.pathname === "/guide/answer") { try { guide.answers.push(JSON.parse(body) as { step: string; answer: string }); } catch { /* not an answer */ } }
        res.writeHead(204).end();
      });
      return;
    }
    if (url.pathname === "/guide/state") { res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify({ step: guide.step, text: guide.text, ask: guide.ask })); return; }
    if (host === hosts.other || host === hosts.far) return html(page("Other site", url.pathname === "/cover" ? "<p>cover</p>" : `<h1>Other site</h1><p>SECRET-OTHER-SITE</p><button>Other button</button>${field("Other field")}`));
    if (url.pathname === "/frame") return html(page("Inner", `<p>Inside the same site</p><button>Inner button</button>${field("Inner field")}`));
    if (url.pathname === "/next") return html(page("Next page", "<h1>Next page</h1><a href=\"/\">Back</a>"));
    return html(home(`http://${hosts.app}:${port}`, `http://${hosts.other}:${port}`, `http://${hosts.far ?? hosts.other}:${port}`, url.searchParams));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  return {
    port, records, guide,
    reset: () => { records.sends.length = 0; records.deletes = 0; records.visits.length = 0; records.typed.length = 0; },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
