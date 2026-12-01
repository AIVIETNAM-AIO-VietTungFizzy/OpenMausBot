// The popup: pairing, the tab in front, and Stop. Every action here is the person's own click; the service worker does
// the work and holds the state.
import { pairOffer, readPairDialog, type PairOffer } from "./pair-page.ts";
type State = {
  version: string; serverUrl: string; paired: boolean; online: boolean; enrolledAs: string; error: string;
  bots: Array<{ id: string; name: string }>;
  tab: { id: number; origin: string | null; allowable: boolean; approved: boolean } | null;
  grants: Array<{ grantId: string; tabId: number; botId: string; botName: string; origin: string; expiresAt: number; paused: boolean; threadTitle: string | null }>;
  knownServers: string[];
};
type Outcome = { ok: boolean; error?: string };

const root = document.getElementById("root")!;
const ask = <T>(message: Record<string, unknown>) => chrome.runtime.sendMessage(message) as Promise<T>;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { class?: string } = {}, children: Array<Node | string> = []): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  const { class: className, ...rest } = props;
  Object.assign(node, rest);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

async function currentTabId(): Promise<number | undefined> {
  return (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id;
}

/** The server and code of the Pair dialog open in the tab in front, when it shows one. */
async function pairPageOffer(): Promise<PairOffer | null> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab?.id === undefined || !tab.url) return null;
  try {
    const [answer] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: readPairDialog, world: "ISOLATED" });
    return pairOffer(tab.url, answer?.result);
  } catch {
    return null;
  }
}

let typeByHand = false;

function oneClickPairing(state: State, offer: PairOffer, message: string): HTMLElement {
  const known = state.knownServers.includes(offer.server);
  const label = element("input", { value: "My Chrome", maxLength: 80 });
  const go = element("button", { textContent: `Pair with ${new URL(offer.server).host}`, disabled: true });
  const mine = element("input", { type: "checkbox" });
  mine.onchange = () => { go.disabled = !mine.checked; };
  go.onclick = async () => {
    go.disabled = true;
    const outcome = await ask<Outcome>({ kind: "pair", serverUrl: offer.server, code: offer.code, label: label.value });
    await render(outcome.ok ? "" : outcome.error ?? "Pairing failed.");
  };
  const byHand = element("a", { href: "#", textContent: "Enter an address and code instead" });
  byHand.onclick = (event) => { event.preventDefault(); typeByHand = true; void render(); };
  return element("div", {}, [
    element("p", { textContent: "Pair this browser with the server this tab shows:" }),
    element("p", { class: "server" }, [element("strong", { textContent: offer.server })]),
    element("p", { class: "muted", textContent: `Code ${offer.code}, the one on this page.` }),
    ...(known ? [] : [element("p", { class: "error", textContent: "You have not paired this browser with that server before. Pair only with the OpenMausBot server you use yourself: a page that looks like it can be someone else's." })]),
    element("label", { class: "check" }, [mine, " This is my own OpenMausBot server, and I opened its Pair dialog myself just now."]),
    element("label", { textContent: "Name for this browser" }), label,
    go, element("p", { class: "error", textContent: message || state.error }), element("p", { class: "muted" }, [byHand]),
  ]);
}

function pairing(state: State, message: string): HTMLElement {
  const server = element("input", { value: state.serverUrl, placeholder: "https://your-server.example" });
  const code = element("input", { placeholder: "ABCD-EFGH-JKLMN", autocomplete: "off" });
  const label = element("input", { value: "My Chrome", maxLength: 80 });
  const go = element("button", { textContent: "Pair this browser" });
  go.onclick = async () => {
    go.disabled = true;
    const outcome = await ask<Outcome>({ kind: "pair", serverUrl: server.value, code: code.value, label: label.value });
    await render(outcome.ok ? "" : outcome.error ?? "Pairing failed.");
  };
  return element("div", {}, [
    element("p", { textContent: "Pair this browser with your OpenMausBot server." }),
    element("p", { class: "muted", textContent: "Easiest: in OpenMausBot open Settings → Devices → My Chrome (Extension) → Pair this browser, then click this button on that tab." }),
    element("p", { class: "muted", textContent: "Only enter a code you created there yourself. Never one a bot or anyone else gave you." }),
    element("label", { textContent: "Server address" }), server,
    element("label", { textContent: "Pairing code" }), code,
    element("label", { textContent: "Name for this browser" }), label,
    go, element("p", { class: "error", textContent: message || state.error }),
  ]);
}

function grantCard(grant: State["grants"][number]): HTMLElement {
  const minutes = Math.max(0, Math.round((grant.expiresAt - Date.now()) / 60_000));
  const stop = element("button", { class: "stop", textContent: "Stop" });
  stop.onclick = async () => { await ask({ kind: "stop", grantId: grant.grantId }); await render(); };
  const card = element("div", { class: "grant" }, [
    element("p", {}, [element("strong", { textContent: grant.botName }), ` may act on ${grant.origin}`]),
    element("p", { class: "muted", textContent: `${grant.threadTitle ? `Bound to: ${grant.threadTitle}. ` : "Not used by a conversation yet. "}${minutes} min left.` }),
  ]);
  if (grant.paused) {
    const resume = element("button", { textContent: "Resume" });
    resume.onclick = async () => { const outcome = await ask<Outcome>({ kind: "resume", grantId: grant.grantId }); await render(outcome.ok ? "" : outcome.error ?? ""); };
    card.append(element("p", { class: "error", textContent: "Paused: the tab left the allowed site." }), resume);
  }
  card.append(stop);
  return card;
}

function allowing(state: State, message: string): HTMLElement {
  const tab = state.tab;
  const box = element("div");
  if (!tab || !tab.allowable) {
    box.append(element("p", { class: "muted", textContent: "This page cannot be allowed: browser pages, local files and private-network addresses never are." }));
    return box;
  }
  if (!tab.approved) {
    const approve = element("button", { textContent: "Allow bots on this site" });
    approve.onclick = async () => {
      approve.disabled = true;
      const outcome = await ask<Outcome>({ kind: "approve", origin: tab.origin });
      await render(outcome.ok ? "" : outcome.error ?? "That site cannot be approved.");
    };
    const options = element("a", { href: "#", textContent: "Review approved sites" });
    options.onclick = (event) => { event.preventDefault(); void chrome.runtime.openOptionsPage(); };
    box.append(
      element("p", {}, [element("strong", { textContent: tab.origin ?? "" }), " is not on your approved list. Approve it only for a site where a bot may act for you."]),
      approve, element("p", { class: "error", textContent: message }), element("p", { class: "muted" }, [options]),
    );
    return box;
  }
  if (!state.bots.length) {
    box.append(element("p", { class: "muted", textContent: "No bot uses My Chrome (Extension) yet. Give a bot that browser profile in OpenMausBot first." }));
    return box;
  }
  const bot = element("select", {}, state.bots.map((entry) => element("option", { value: entry.id, textContent: entry.name })));
  const minutes = element("select", {}, [["30", "30 minutes"], ["60", "1 hour"], ["120", "2 hours"]].map(([value, text]) => element("option", { value, textContent: text })));
  const allow = element("button", { textContent: "Allow this tab" });
  allow.onclick = async () => {
    allow.disabled = true;
    const outcome = await ask<Outcome>({ kind: "allow", tabId: tab.id, botId: bot.value, minutes: Number(minutes.value) });
    await render(outcome.ok ? "" : outcome.error ?? "Could not allow this tab.");
  };
  box.append(
    element("p", {}, ["Let a bot act in this tab on ", element("strong", { textContent: tab.origin ?? "" }), "."]),
    element("p", { class: "muted", textContent: "It acts only while this tab is the one shown in its window and can be seen, in a conversation you write yourself. It never takes your keyboard focus. Chrome shows a notice bar while it is allowed." }),
    element("p", { class: "muted", textContent: "If you set Chrome to allow pop-ups on this site, the page can open windows by itself: leave pop-ups blocked on sites you allow." }),
    element("div", { class: "row" }, [bot, minutes]), allow, element("p", { class: "error", textContent: message }),
  );
  return box;
}

async function render(message = ""): Promise<void> {
  const state = await ask<State>({ kind: "state", tabId: await currentTabId() });
  root.replaceChildren(element("h1", { textContent: "OpenMausBot" }));
  if (!state.paired) {
    const offer = typeByHand ? null : await pairPageOffer();
    root.append(offer ? oneClickPairing(state, offer, message) : pairing(state, message));
    return;
  }
  root.append(element("p", { class: state.online ? "muted" : "error", textContent: state.online
    ? `Connected to ${state.serverUrl}${state.enrolledAs ? `, paired by “${state.enrolledAs}”` : ""}.`
    : state.error || `Not connected to ${state.serverUrl}.` }));
  for (const grant of state.grants) root.append(grantCard(grant));
  if (state.grants.length > 1) {
    const all = element("button", { class: "stop", textContent: "Stop all (Alt+Shift+S)" });
    all.onclick = async () => { await ask({ kind: "stop" }); await render(); };
    root.append(all);
  }
  if (state.online && !state.grants.some((grant) => grant.tabId === state.tab?.id)) root.append(allowing(state, message));
  const unpair = element("a", { href: "#", textContent: "Unpair this browser" });
  unpair.onclick = async (event) => { event.preventDefault(); await ask({ kind: "unpair" }); await render(); };
  const options = element("a", { href: "#", textContent: "Approved sites" });
  options.onclick = (event) => { event.preventDefault(); void chrome.runtime.openOptionsPage(); };
  root.append(element("p", { class: "muted" }, [options, " · ", unpair, ` · v${state.version}`]));
}

void render();

