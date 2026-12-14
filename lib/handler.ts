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
import {
  generateReply,
  transcribeVoiceForCommand,
  type MediaAttachment,
} from "./llm";
import { detectMessageMedia, downloadMediaWithinLimit } from "./media";
import { webSearch, type SearchResult } from "./search";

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

async function getReplyMessageSafe(
  message: Api.Message,
): Promise<Api.Message | undefined> {
  if (!message.isReply) {
    return undefined;
  }
  try {
    return await message.getReplyMessage();
  } catch {
    return undefined;
  }
}

function extractTextFromReply(
  message: Api.Message,
  replyMsg: Api.Message | undefined,
): string | undefined {
  const replyText = (replyMsg?.message ?? replyMsg?.text ?? "").trim();
  if (replyText) {
    return replyText;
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

async function isUnderGeminiDailyCap(
  message: Api.Message,
  chatId: string,
  config: EnvConfig,
): Promise<boolean> {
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
    return false;
  }
  return true;
}

async function checkSearchAllowed(
  message: Api.Message,
  chatId: string,
  config: EnvConfig,
): Promise<boolean> {
  if (!config.ENABLE_SEARCH) {
    await log("search_disabled", `chat=${chatId} msg=${message.id}`);
    await sendChunkedReply(
      message,
      chatId,
      "Web search is currently disabled.",
      "search_disabled",
    );
    return false;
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
    return false;
  }

  return true;
}

async function runLlmAndReply(params: {
  message: Api.Message;
  chatId: string;
  question: string;
  contextText?: string;
  useSearch: boolean;
  media?: MediaAttachment;
  config: EnvConfig;
}): Promise<void> {
  const { message, chatId, question, contextText, useSearch, media, config } = params;

  if (useSearch && !(await checkSearchAllowed(message, chatId, config))) {
    return;
  }

  if (!question && !contextText && !media) {
    const promptMsg = useSearch
      ? `Usage: ${config.TRIGGER_WORD} search <query>`
      : `Send a question after "${config.TRIGGER_WORD}", or reply to a message with it.`;
    await sendChunkedReply(message, chatId, promptMsg, "empty_prompt");
    return;
  }

  const effectiveSearchQuery = question.trim() || contextText?.trim() || "";
  if (useSearch && !effectiveSearchQuery) {
    await sendChunkedReply(
      message,
      chatId,
      `Usage: ${config.TRIGGER_WORD} search <query>`,
      "empty_prompt",
    );
    return;
  }

  if (!(await isUnderGeminiDailyCap(message, chatId, config))) {
    return;
  }

  let searchResults: SearchResult[] | undefined;
  if (useSearch) {
    try {
      searchResults = await webSearch(effectiveSearchQuery, config);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await log(
        "error",
        `chat=${chatId} msg=${message.id} search provider=${config.SEARCH_PROVIDER}: ${errMsg}`,
      );
      await sendChunkedReply(
        message,
        chatId,
        "Search is unavailable right now",
        "search_error",
      );
      return;
    }

    await incrementCounterToday("search");
    await log(
      "search",
      `chat=${chatId} msg=${message.id} provider=${config.SEARCH_PROVIDER} results=${searchResults.length} query=${effectiveSearchQuery.slice(0, 120)}`,
    );
  }

  const memories = await listMemory();
  const mediaDetail = media
    ? ` mediaKind=${media.kind} mimeType=${media.mimeType} bytes=${media.buffer.length}`
    : "";
  await log(
    "gemini_call",
    `chat=${chatId} msg=${message.id} model=${config.GEMINI_MODEL} hasContext=${Boolean(contextText)} useSearch=${useSearch}${mediaDetail}`,
  );

  let answer: string;
  try {
    answer = await generateReply({
      question:
        useSearch && !question.trim() && contextText
          ? "Summarize the search results relevant to the quoted context."
          : question,
      contextText,
      memories,
      searchResults,
      media,
      config,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await log("error", `chat=${chatId} msg=${message.id} llm: ${errMsg}`);
    throw err;
  }

  await sendChunkedReply(
    message,
    chatId,
    answer,
    `chars=${answer.length}${useSearch ? " search=true" : ""}${media ? ` media=${media.kind}` : ""}`,
  );
}

/**
 * Handles an incoming Telegram message with owner/allowlist/kill-switch checks,
 * zero-cost owner commands, media (photos and voice notes), deduplication,
 * reply-context extraction, rate limits, Gemini generation, and logging.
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

  // 4. Match trigger word or captionless voice command when enabled
  const rawText = (message.message ?? message.text ?? "").trim();
  const directMedia = detectMessageMedia(message);
  const isCaptionlessVoice = Boolean(directMedia?.isVoice && !rawText);

  let trigger: TriggerMatch | null = null;
  if (directMedia) {
    if (isCaptionlessVoice) {
      if (!config.VOICE_COMMANDS) {
        return;
      }
      trigger = { promptText: "", commandText: "" };
    } else {
      trigger = matchTrigger(rawText, config.TRIGGER_WORD);
      if (!trigger || trigger.commandText === null) {
        return;
      }
    }
  } else {
    trigger = matchTrigger(rawText, config.TRIGGER_WORD);
    if (!trigger) {
      return;
    }
  }

  const searchQuery = !directMedia ? extractSearchQuery(trigger.commandText) : null;
  const useSearch = searchQuery !== null;
  const question = useSearch ? searchQuery : trigger.promptText;
  const command =
    !directMedia && !useSearch && trigger.commandText
      ? parseCommand(trigger.commandText)
      : null;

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

  // 7. Handle owner-only text commands before calling Gemini (zero LLM cost)
  if (command) {
    const replyText = await executeCommand(command, config);
    if (!(await isUnderReplyRateLimit(chatId, message.id, config))) {
      return;
    }
    await sendChunkedReply(message, chatId, replyText, `command=${command.name}`);
    return;
  }

  // 8. Enforce per-minute reply limit before spending a Gemini/media/search call
  if (!(await isUnderReplyRateLimit(chatId, message.id, config))) {
    return;
  }

  // 9. Extract reply context and any replied-to media (when reply text starts with trigger word)
  const replyMsg = !directMedia ? await getReplyMessageSafe(message) : undefined;
  const replyMedia =
    replyMsg && trigger.commandText !== null ? detectMessageMedia(replyMsg) : null;
  const contextText = replyMsg ? extractTextFromReply(message, replyMsg) : undefined;
  const activeMedia = directMedia ?? replyMedia;

  if (activeMedia) {
    if (!config.ENABLE_MEDIA) {
      await log("media_disabled", `chat=${chatId} msg=${message.id}`);
      if (!isCaptionlessVoice) {
        await sendChunkedReply(
          message,
          chatId,
          "Media processing is currently disabled.",
          "media_disabled",
        );
      }
      return;
    }

    const downloaded = await downloadMediaWithinLimit(activeMedia, config.MAX_MEDIA_MB);
    if (!downloaded.ok) {
      await log(
        "media_rejected",
        `chat=${chatId} msg=${message.id} reason=${downloaded.reason}`,
      );
      await sendChunkedReply(
        message,
        chatId,
        downloaded.replyMessage,
        `media_rejected=${downloaded.reason}`,
      );
      return;
    }

    const mediaAttachment: MediaAttachment = {
      kind: downloaded.kind,
      mimeType: downloaded.mimeType,
      buffer: downloaded.buffer,
    };

    if (isCaptionlessVoice) {
      if (!(await isUnderGeminiDailyCap(message, chatId, config))) {
        return;
      }

      await log(
        "gemini_call",
        `chat=${chatId} msg=${message.id} model=${config.GEMINI_MODEL} mediaKind=audio voiceCommand=true mimeType=${mediaAttachment.mimeType} bytes=${mediaAttachment.buffer.length}`,
      );
      const transcript = await transcribeVoiceForCommand(mediaAttachment, config);
      const voiceTrigger = matchTrigger(transcript, config.TRIGGER_WORD);

      if (!voiceTrigger || voiceTrigger.commandText === null) {
        await log("voice_command_ignored", `chat=${chatId} msg=${message.id}`);
        return;
      }

      const voiceCommand = parseCommand(voiceTrigger.commandText);
      if (voiceCommand) {
        const cmdReply = await executeCommand(voiceCommand, config);
        await sendChunkedReply(
          message,
          chatId,
          cmdReply,
          `voiceCommand=${voiceCommand.name}`,
        );
        return;
      }

      const voiceSearch = extractSearchQuery(voiceTrigger.commandText);
      await runLlmAndReply({
        message,
        chatId,
        question: voiceSearch ?? voiceTrigger.commandText,
        useSearch: voiceSearch !== null,
        config,
      });
      return;
    }

    await runLlmAndReply({
      message,
      chatId,
      question,
      contextText,
      useSearch: false,
      media: mediaAttachment,
      config,
    });
    return;
  }

  await runLlmAndReply({
    message,
    chatId,
    question,
    contextText,
    useSearch,
    config,
  });
}
