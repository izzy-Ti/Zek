import type { Api } from "telegram";
import { executeCommand, parseCommand } from "./commands";
import {
  countLogsSince,
  countLogsToday,
  getCounterToday,
  incrementCounterToday,
  isKillSwitchOn,
  listMemory,
  log,
  markProcessed,
} from "./db";
import { getEnv, type EnvConfig } from "./env";
import { generateReply } from "./llm";

export const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;

export type TriggerMatch = {
  promptText: string;
  commandText: string | null;
};

/**
 * Matches when message text contains the trigger word anywhere as a whole word (case-insensitive).
 * When the message starts with the trigger word, commandText holds the trailing text for owner commands.
 */
export function matchTrigger(
  text: string,
  triggerWord: string,
): TriggerMatch | null {
  const trimmed = text.trim();
  const escaped = triggerWord.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!escaped || !trimmed) {
    return null;
  }

  const startMatch = trimmed.match(
    new RegExp(`^${escaped}(?:$|[\\s,:;.!?]+([\\s\\S]*))$`, "i"),
  );
  if (startMatch) {
    const trailing = (startMatch[1] ?? "").trim();
    return {
      promptText: trailing,
      commandText: trailing,
    };
  }

  const anywhereRegex = new RegExp(
    `(?:^|[^\\p{L}\\p{N}_])${escaped}(?=$|[^\\p{L}\\p{N}_])`,
    "iu",
  );
  if (!anywhereRegex.test(trimmed)) {
    return null;
  }

  return {
    promptText: trimmed,
    commandText: null,
  };
}

/**
 * Checks whether the commandText (after leading trigger word) starts with "search" or "google"
 * on a word boundary and returns the query text with that keyword stripped, or null otherwise.
 */
export function extractSearchQuery(commandText: string | null): string | null {
  if (!commandText) {
    return null;
  }
  const trimmed = commandText.trim();
  const match = trimmed.match(/^(?:search|google)(?:$|[\s,:;.!?]+([\s\S]*))$/i);
  if (!match) {
    return null;
  }
  return (match[1] ?? "").trim();
}

/**
 * Checks whether message text contains the trigger word (case-insensitive)
 * on a word boundary and returns the prompt text, or null if unmatched.
 */
export function extractTriggeredPrompt(
  text: string,
  triggerWord: string,
): string | null {
  return matchTrigger(text, triggerWord)?.promptText ?? null;
}

/**
 * Splits a reply into chunks within Telegram's 4096-character limit,
 * preferring newline or space boundaries when available.
 */
export function splitTelegramMessage(
  text: string,
  maxLength: number = TELEGRAM_MAX_MESSAGE_LENGTH,
): string[] {
  const normalized = text.trim();
  if (!normalized) {
    return [];
  }
  if (normalized.length <= maxLength) {
    return [normalized];
  }

  const chunks: string[] = [];
  let remaining = normalized;
  const minSplitPoint = Math.floor(maxLength / 2);

  while (remaining.length > maxLength) {
    const window = remaining.slice(0, maxLength);
    let splitAt = window.lastIndexOf("\n");
    if (splitAt < minSplitPoint) {
      splitAt = window.lastIndexOf(" ");
    }
    if (splitAt < minSplitPoint) {
      splitAt = maxLength;
    }

    const chunk = remaining.slice(0, splitAt).trimEnd();
    if (chunk) {
      chunks.push(chunk);
    }
    remaining = remaining.slice(splitAt).trimStart();
  }

  if (remaining) {
    chunks.push(remaining);
  }

  return chunks;
}

async function extractReplyContext(message: Api.Message): Promise<string | undefined> {
  try {
    const replyMsg = await message.getReplyMessage();
    const replyText = (replyMsg?.message ?? replyMsg?.text ?? "").trim();
    if (replyText) {
      return replyText;
    }
  } catch {
    // Replied-to message may be deleted or unavailable; fall back to quoteText if present.
  }

  const replyHeader = message.replyTo as { quoteText?: string } | undefined;
  const quoteText = replyHeader?.quoteText?.trim();
  return quoteText || undefined;
}

async function sendReplyChunks(message: Api.Message, chunks: string[]): Promise<void> {
  for (const chunk of chunks) {
    await message.reply({ message: chunk });
  }
}

async function isUnderReplyRateLimit(
  chatId: string,
  messageId: number,
  config: EnvConfig,
): Promise<boolean> {
  const repliesLastMinute = await countLogsSince("reply", 60);
  if (repliesLastMinute >= config.MAX_REPLIES_PER_MIN) {
    await log(
      "rate_limit",
      `chat=${chatId} msg=${messageId} repliesLastMin=${repliesLastMinute}`,
    );
    return false;
  }
  return true;
}

async function sendChunkedReply(
  message: Api.Message,
  chatId: string,
  text: string,
  logDetailSuffix: string,
): Promise<void> {
  const chunks = splitTelegramMessage(text);
  if (chunks.length === 0) {
    return;
  }
  await sendReplyChunks(message, chunks);
  await log(
    "reply",
    `chat=${chatId} msg=${message.id} chunks=${chunks.length} ${logDetailSuffix}`,
  );
}

/**
 * Handles an incoming Telegram message with owner/allowlist/kill-switch checks,
 * zero-cost owner commands, deduplication, reply-context extraction, rate limits,
 * Gemini generation, and logging.
 */
export async function handleMessage(
  message: Api.Message,
  config: EnvConfig = getEnv(),
): Promise<void> {
  // 1. Not its own message
  if (!message || !message.id || message.out) {
    return;
  }

  // 2. Chat is in ALLOWED_CHAT_IDS
  const chatId = message.chatId?.toString();
  if (!chatId || !config.ALLOWED_CHAT_IDS.includes(chatId)) {
    return;
  }

  // 3. Sender ID equals OWNER_ID
  const senderId = message.senderId?.toString();
  if (!senderId || senderId !== config.OWNER_ID) {
    return;
  }

  // 4. Text contains trigger word as a whole word (case-insensitive)
  const rawText = (message.message ?? message.text ?? "").trim();
  const trigger = matchTrigger(rawText, config.TRIGGER_WORD);
  if (!trigger) {
    return;
  }

  const searchQuery = extractSearchQuery(trigger.commandText);
  const useSearch = searchQuery !== null;
  const question = useSearch ? searchQuery : trigger.promptText;
  const command = !useSearch && trigger.commandText ? parseCommand(trigger.commandText) : null;

  // 5. Kill switch is not on (still allow "zek start" and "zek status" when stopped)
  if (await isKillSwitchOn()) {
    if (command?.name !== "start" && command?.name !== "status") {
      return;
    }
  }

  // 6. Deduplicate atomically in processed table
  const isNew = await markProcessed(chatId, message.id);
  if (!isNew) {
    return;
  }

  // 7. Handle owner-only commands before calling Gemini (zero LLM cost)
  if (command) {
    const replyText = await executeCommand(command, config);
    if (!(await isUnderReplyRateLimit(chatId, message.id, config))) {
      return;
    }
    await sendChunkedReply(message, chatId, replyText, `command=${command.name}`);
    return;
  }

  // 8. Enforce per-minute reply limit before spending a Gemini/search call
  if (!(await isUnderReplyRateLimit(chatId, message.id, config))) {
    return;
  }

  // 9. Enforce search switch and daily search limit before calling Gemini
  if (useSearch) {
    if (!config.ENABLE_SEARCH) {
      await log("search_disabled", `chat=${chatId} msg=${message.id}`);
      await sendChunkedReply(
        message,
        chatId,
        "Web search is currently disabled.",
        "search_disabled",
      );
      return;
    }

    const searchesToday = await getCounterToday("search");
    if (searchesToday >= config.MAX_SEARCHES_PER_DAY) {
      await log(
        "search_limit",
        `chat=${chatId} msg=${message.id} searchesToday=${searchesToday}`,
      );
      await sendChunkedReply(
        message,
        chatId,
        "Search limit reached for today",
        "search_limit",
      );
      return;
    }
  }

  // 10. Fetch replied-to message context if present
  const contextText = message.isReply
    ? await extractReplyContext(message)
    : undefined;

  if (!question && !contextText) {
    const promptMsg = useSearch
      ? `Usage: ${config.TRIGGER_WORD} search <query>`
      : `Send a question after "${config.TRIGGER_WORD}", or reply to a message with it.`;
    await sendChunkedReply(message, chatId, promptMsg, "empty_prompt");
    return;
  }

  // 11. Enforce daily Gemini call cap
  const geminiCallsToday = await countLogsToday("gemini_call");
  if (geminiCallsToday >= config.MAX_GEMINI_CALLS_PER_DAY) {
    await log(
      "spend_cap",
      `chat=${chatId} msg=${message.id} geminiCallsToday=${geminiCallsToday}`,
    );
    await sendChunkedReply(
      message,
      chatId,
      `Daily Gemini call cap (${config.MAX_GEMINI_CALLS_PER_DAY}) reached.`,
      "spend_cap_notice",
    );
    return;
  }

  const memories = await listMemory();
  await log(
    "gemini_call",
    `chat=${chatId} msg=${message.id} model=${config.GEMINI_MODEL} hasContext=${Boolean(contextText)} useSearch=${useSearch}`,
  );

  let answer: string;
  try {
    answer = await generateReply({
      question,
      contextText,
      memories,
      useSearch,
      config,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await log("error", `chat=${chatId} msg=${message.id} llm: ${msg}`);
    if (useSearch && (msg.includes("429") || msg.includes("RESOURCE_EXHAUSTED"))) {
      await sendChunkedReply(
        message,
        chatId,
        "Web search is unavailable right now (Gemini API billing/quota is required for Google Search grounding).",
        "search_quota_error",
      );
      return;
    }
    throw err;
  }

  if (useSearch) {
    await incrementCounterToday("search");
    await log(
      "search",
      `chat=${chatId} msg=${message.id} query=${question.slice(0, 120)}`,
    );
  }

  await sendChunkedReply(
    message,
    chatId,
    answer,
    `chars=${answer.length}${useSearch ? " search=true" : ""}`,
  );
}
