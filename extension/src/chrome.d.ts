// The parts of the Chrome extension API this extension uses, as Chrome 125+ documents them. Hand-written so the project
// takes no new dependency; add to it only what the code calls.
declare namespace chrome {
  export type Listener<A extends unknown[]> = { addListener(listener: (...args: A) => void): void };

  export namespace runtime {
    const id: string;
    const lastError: { message?: string } | undefined;
    const onInstalled: Listener<[]>;
    const onStartup: Listener<[]>;
    const onMessage: { addListener(listener: (message: unknown, sender: { id?: string; url?: string; tab?: unknown }, sendResponse: (response: unknown) => void) => boolean | void): void };
    function sendMessage(message: unknown): Promise<unknown>;
    function getPlatformInfo(): Promise<{ os: string }>;
    function getManifest(): { version: string };
    function openOptionsPage(): Promise<void>;
    function getURL(path: string): string;
  }
  export namespace storage {
    interface Area {
      get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    }
    const local: Area;
    const session: Area;
  }
  export namespace alarms {
    function create(name: string, info: { periodInMinutes: number }): void;
    const onAlarm: Listener<[{ name: string }]>;
  }
  export namespace action {
    function setBadgeText(details: { text: string; tabId?: number }): Promise<void>;
    function setBadgeBackgroundColor(details: { color: string }): Promise<void>;
    function setTitle(details: { title: string; tabId?: number }): Promise<void>;
  }
  export namespace commands {
    const onCommand: Listener<[string]>;
  }
  export namespace tabs {
    interface Tab { id?: number; windowId: number; active: boolean; openerTabId?: number; url?: string }
    function get(tabId: number): Promise<Tab>;
    function query(query: { active: boolean; lastFocusedWindow: boolean }): Promise<Tab[]>;
    const onRemoved: Listener<[number]>;
    const onCreated: Listener<[Tab]>;
  }
  export namespace scripting {
    function executeScript<T>(injection: { target: { tabId: number }; func: () => T; world?: "ISOLATED" }): Promise<Array<{ result?: T }>>;
  }
  export namespace windows {
    function get(windowId: number): Promise<{ focused: boolean; state: string }>;
  }
  // `debugger` is a reserved word: declared under another name and exported as chrome.debugger.
  export namespace _debugger {
    interface Debuggee { tabId?: number }
    interface TargetInfo { type: string; id: string; tabId?: number; extensionId?: string; attached: boolean; url: string; title: string }
    function attach(target: Debuggee, requiredVersion: string): Promise<void>;
    function detach(target: Debuggee): Promise<void>;
    function sendCommand(target: Debuggee, method: string, params?: Record<string, unknown>): Promise<unknown>;
    function getTargets(): Promise<TargetInfo[]>;
    const onEvent: Listener<[Debuggee, string, Record<string, unknown> | undefined]>;
    const onDetach: Listener<[Debuggee, string]>;
  }
  export { _debugger as debugger };
}

/** True only in a build made with --test, which adds the hooks the end-to-end tests drive. Never in a build people install. */
declare const CCE_TEST: boolean;
