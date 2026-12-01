import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { OWNER_RULE_REFUSAL } from "../../shared/browser-device/protocol";

vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
});
vi.mock("@/lib/cloud-guest", () => ({ useReactor: () => "me" }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => true }));
vi.mock("@/lib/send-key", () => ({ useSendKey: () => "enter", sendsMessage: () => false }));

const { RetryAsNewMessage, ownerRuleRefused, retryTurn } = await import("./retry-as-new-message");
const { PartlyDoneRow } = await import("./PartlyDoneRow");
const { CancelledTurnRow } = await import("./CancelledTurnRow");
const { BubbleEditor } = await import("./BubbleEditor");

const within = (ownChrome: boolean, element: ReturnType<typeof createElement>) => renderToStaticMarkup(createElement(RetryAsNewMessage, { value: ownChrome }, element));

beforeEach(() => setLocale("en"));

describe("trying a failed turn again with a bot that uses the person's own Chrome", () => {
  it("offers Send again, not Retry, in the failed and stopped turn rows", () => {
    for (const row of [createElement(PartlyDoneRow, { cause: "x", onRetry: () => {} }), createElement(CancelledTurnRow, { onRetry: () => {} })]) {
      expect(within(true, row)).toContain("Send again");
      expect(within(true, row)).not.toContain("Retry");
      expect(within(false, row)).toContain("Retry");
    }
  });

  it("sends the same words as a new message with a new send id, and keeps editing for other bots", () => {
    const at = { botId: "b1", threadId: "t1" }, typed = { id: "m1", text: "book the room" }, automated = { id: "m2", text: "routine follow-up" };
    expect(retryTurn(true, at, { answered: typed, typed }, () => "s-new")).toEqual({ type: "send", botId: "b1", threadId: "t1", text: "book the room", sendId: "s-new" });
    expect(retryTurn(false, at, { answered: typed, typed }, () => "s-new")).toEqual({ type: "editMessage", botId: "b1", threadId: "t1", messageId: "m1", text: "book the room" });
    // The turn answered an automated line: only the person's own last typed words are sent again.
    expect(retryTurn(true, at, { answered: automated, typed }, () => "s-new")).toMatchObject({ type: "send", text: "book the room" });
    expect(retryTurn(true, at, { answered: automated, typed: undefined }, () => "s-new")).toBeNull();
    expect(retryTurn(true, at, { answered: typed, typed: { id: "optimistic-1", text: "x" } }, () => "s-new")).toBeNull();
  });

  it("says before an edit that it ends the conversation's use of their Chrome, and only for such a bot", () => {
    const editor = createElement(BubbleEditor, { initial: "hi", onCancel: () => {}, onSubmit: () => {} });
    expect(within(true, editor)).toContain("can no longer use your Chrome");
    expect(within(false, editor)).not.toContain("Chrome");
  });

  it("recognises the owner-rule refusal in the bot's browser tool answers only", () => {
    expect(ownerRuleRefused([{ tool: { name: "agent_browser_click", ok: false, output: `${OWNER_RULE_REFUSAL}, from the device…` } }])).toBe(true);
    expect(ownerRuleRefused([{ tool: { name: "read_file", ok: false, output: OWNER_RULE_REFUSAL } }, { tool: { name: "agent_browser_click", ok: false, output: "done" } }, {}])).toBe(false);
    // A page that shows the sentence, read by the bot, is not the refusal.
    expect(ownerRuleRefused([{ tool: { name: "agent_browser_read", ok: true, output: `Welcome. ${OWNER_RULE_REFUSAL}` } }, { tool: { name: "agent_browser_snapshot", output: OWNER_RULE_REFUSAL } }])).toBe(false);
  });
});
