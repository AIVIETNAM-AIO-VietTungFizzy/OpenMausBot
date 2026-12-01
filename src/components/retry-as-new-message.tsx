import { createContext, use, useCallback } from "react";

import { t } from "@/lib/i18n";
import { randomUuid } from "@/lib/random-uuid";
import { useStoreSelector } from "@/state/store-select";
import { OWNER_RULE_REFUSAL } from "../../shared/browser-device/protocol";

/**
 * True in a conversation with a bot whose browser is the person's own Chrome. An edited or tried-again line can never be
 * shown to be the person's own typing, so it ends that conversation's use of their Chrome: a failed turn is sent again as
 * a new message instead, and an edit says what it costs first.
 */
export const RetryAsNewMessage = createContext(false);

export function useRetryLabel(): string {
  return use(RetryAsNewMessage) ? t("chat.sendAgain") : t("chat.retry");
}

export function RetryLabel() {
  return useRetryLabel();
}

/** Whether the bot's browser profile is a tab in the person's own Chrome. */
export function useUsesOwnChrome(browserProfile: string | null | undefined): boolean {
  return useStoreSelector((state) => Boolean(browserProfile) && state.config?.browserEngine?.extension?.profiles.includes(browserProfile!) === true);
}

/** Offers a new conversation once the bot was told this one can no longer use the person's Chrome. */
export function ChromeEndedNotice({ messages, shown, onNew }: { messages: Parameters<typeof ownerRuleRefused>[0]; shown: boolean; onNew: () => void }) {
  if (!shown || !ownerRuleRefused(messages)) return null;
  return (
    <div role="note" className="pointer-events-auto mx-5 mb-2 flex items-center justify-between gap-3 rounded-2xl border border-hairline/60 bg-raised px-4 py-3" data-testid="chrome-ended">
      <p className="text-[13px] text-ink-secondary">{t("chat.chromeEnded")}</p>
      <button type="button" onClick={onNew} className="shrink-0 rounded-full bg-accent px-3 py-1 text-[13px] font-medium text-white">{t("chat.cloudGuest.newConversation")}</button>
    </div>
  );
}

type Line = { id: string; text?: string } | undefined;
/** How a failed turn is tried again: where an edited line would end the conversation's use of their Chrome, as a new
 * message with the person's own last typed words (never an automated line, which a typed send would make theirs);
 * else by running the line the turn answered again. Null when there is nothing to send. */
export function retryTurn(usesOwnChrome: boolean, at: { botId: string; threadId: string }, lines: { answered: Line; typed: Line }, newSendId: () => string = randomUuid) {
  const line = usesOwnChrome ? lines.typed : lines.answered;
  if (!line?.text || line.id.startsWith("optimistic-")) return null;
  return usesOwnChrome
    ? { type: "send" as const, botId: at.botId, threadId: at.threadId, text: line.text, sendId: newSendId() }
    : { type: "editMessage" as const, botId: at.botId, threadId: at.threadId, messageId: line.id, text: line.text };
}

/** The bot's retry of its last failed turn, and whether its browser is the person's own Chrome. */
export function useRetryTurn(bot: { id: string; threadId: string; busy?: boolean; browserProfile?: string | null }, lines: { answered: Line; typed: Line }, dispatch: (action: NonNullable<ReturnType<typeof retryTurn>>) => void) {
  const usesOwnChrome = useUsesOwnChrome(bot.browserProfile);
  const { answered, typed } = lines;
  const regenerate = useCallback(() => {
    const again = bot.busy ? null : retryTurn(usesOwnChrome, { botId: bot.id, threadId: bot.threadId }, { answered, typed });
    if (again) dispatch(again);
  }, [answered, typed, bot.busy, bot.id, bot.threadId, usesOwnChrome, dispatch]);
  return { usesOwnChrome, regenerate };
}

/** Whether the bot was told, in this conversation, that only a conversation the pairing person writes can use their
 * Chrome: a failed browser tool whose answer is that refusal. Page text a tool read comes back as a success. */
export function ownerRuleRefused(messages: ReadonlyArray<{ tool?: { name: string; ok?: boolean; output?: string } }>): boolean {
  return messages.some((message) => message.tool?.name.startsWith("agent_browser_") === true && message.tool.ok === false && (message.tool.output ?? "").trimStart().startsWith(OWNER_RULE_REFUSAL));
}
