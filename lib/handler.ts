import type { Api, TelegramClient } from "telegram";
import {
  executeCommand,
  parseCommand,
  type OwnerTextCommand,
  type ParsedCommand,
} from "./commands";
import {
  cancelPendingAction,
  claimPendingAction,
  countLogsSince,
  countLogsToday,
  getCounterToday,
  getKV,
  getLatestPendingAction,
  getPendingActionById,
  hasLogSince,
  incrementCounterToday,
  isKillSwitchOn,
  listMemory,
  log,
  markProcessed,
  updatePendingActionStatus,
} from "./db";
import { ALWAYS_BLOCKED_CHAT_ID, getEnv, type EnvConfig } from "./env";
import {
  sendEmail as gmailSendEmail,
  type EmailAttachment,
  type GmailConfig,
} from "./gmail";
import { handleGuestMessage, tryHandleOwnerGuestRelay, type GuestHandlerOptions } from "./guest";
import {
  generateReply,
  transcribeVoiceForCommand,
  type AgentMode,
  type ChatHistoryTurn,
  type MediaAttachment,
} from "./llm";
import {
  detectMessageFile,
  detectMessageMedia,
  downloadMediaWithinLimit,
  downloadMessageFileWithinLimit,
} from "./media";
import { webSearch, type SearchResult } from "./search";
import type { ReadOnlyPersonalClient } from "./telegram";
import {
  sendChunkedTelegramReply as sendChunkedReply,
  splitTelegramMessage,
  TELEGRAM_MAX_MESSAGE_LENGTH,
} from "./telegram-format";
import {
  hasChannelPublishPhrase,
  isSelfChannelSignaturePost,
  SELF_CHANNEL_POST_KV_PREFIX,
  type ChannelPostSender,
} from "./tools/channel";
import {
  formatEmailAttachmentSummary,
  PENDING_EMAIL_TYPE,
  type EmailToolGmailService,
  type PendingEmailAttachment,
  type PendingEmailPayload,
} from "./tools/email";

export { splitTelegramMessage, TELEGRAM_MAX_MESSAGE_LENGTH };

export type EmailSender = (
  to: string,
  subject: string,
  body: string,
  options?: { replyToId?: string; attachments?: readonly EmailAttachment[] },
  config?: GmailConfig,
) => Promise<{ id: string; threadId?: string }>;

export type HandleMessageOptions = GuestHandlerOptions & {
  gmailService?: EmailToolGmailService;
  emailSender?: EmailSender;
  personalClient?: ReadOnlyPersonalClient | null;
  postToChannel?: ChannelPostSender;
  recentMessages?: readonly Api.Message[];
};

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

async function getReplyMessageSafe(
  message: Api.Message,
): Promise<Api.Message | undefined> {
  if (!message.isReply && !message.replyTo) {
    return undefined;
  }
  try {
    return await message.getReplyMessage();
  } catch {
    return undefined;
  }
}

async function getThreadRootMessageSafe(
  message: Api.Message,
  replyMsg: Api.Message | undefined,
): Promise<Api.Message | undefined> {
  const replyHeader = message.replyTo as
    | { replyToTopId?: number; replyToMsgId?: number }
    | undefined;
  const topId = replyHeader?.replyToTopId;
  const replyId = replyMsg?.id ?? replyHeader?.replyToMsgId;
  if (!topId || !replyId || topId === replyId) {
    return undefined;
  }

  const customGetter = (
    message as { getThreadRootMessage?: () => Promise<Api.Message | undefined> }
  ).getThreadRootMessage;
  if (typeof customGetter === "function") {
    try {
      return await customGetter.call(message);
    } catch {
      return undefined;
    }
  }

  const client = (message as { client?: TelegramClient }).client;
  if (!client || typeof client.getMessages !== "function") {
    return undefined;
  }

  try {
    const chatTarget =
      typeof message.getInputChat === "function"
        ? await message.getInputChat()
        : (message.inputChat ?? message.chatId);
    if (!chatTarget) {
      return undefined;
    }
    const fetched = await client.getMessages(chatTarget, { ids: topId });
    return fetched?.[0];
  } catch {
    return undefined;
  }
}

export function extractTextFromReply(
  message: Api.Message,
  replyMsg: Api.Message | undefined,
  threadRootMsg?: Api.Message,
): string | undefined {
  const directBody = (replyMsg?.message ?? replyMsg?.text ?? "").trim();
  const replyHeader = message.replyTo as { quoteText?: string } | undefined;
  const directText = directBody || replyHeader?.quoteText?.trim() || "";
  const rootText = (threadRootMsg?.message ?? threadRootMsg?.text ?? "").trim();

  if (rootText && directText && rootText !== directText) {
    return `Channel post / thread root:\n${rootText}\n\nReplied message:\n${directText}`;
  }

  return directText || rootText || undefined;
}

/**
 * Returns true when a message belongs to a group, supergroup, or channel (not a 1-on-1 DM).
 */
export function isGroupOrChannelChat(
  message: Pick<Api.Message, "isGroup" | "isChannel">,
  chatId: string,
): boolean {
  return Boolean(message.isGroup || message.isChannel || chatId.startsWith("-"));
}

/**
 * Returns true when senderId is OWNER_ID or an explicitly allowed owner channel in a group chat.
 */
export function isAuthorizedOwnerSender(
  senderId: string,
  isGroupChat: boolean,
  config: Pick<EnvConfig, "OWNER_ID" | "OWNER_CHANNEL_IDS">,
): boolean {
  if (senderId === config.OWNER_ID) {
    return true;
  }
  return Boolean(isGroupChat && config.OWNER_CHANNEL_IDS?.includes(senderId));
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

function createGeminiCallGuard(params: {
  chatId: string;
  messageId: number;
  config: EnvConfig;
  hasContext: boolean;
  useSearch: boolean;
  media?: MediaAttachment;
}): () => Promise<boolean> {
  const { chatId, messageId, config, hasContext, useSearch, media } = params;
  const mediaDetail = media
    ? ` mediaKind=${media.kind} mimeType=${media.mimeType} bytes=${media.buffer.length}`
    : "";

  return async () => {
    const geminiCallsToday = await countLogsToday("gemini_call");
    if (geminiCallsToday >= config.MAX_GEMINI_CALLS_PER_DAY) {
      await log(
        "spend_cap",
        `chat=${chatId} msg=${messageId} geminiCallsToday=${geminiCallsToday}`,
      );
      return false;
    }

    await log(
      "gemini_call",
      `chat=${chatId} msg=${messageId} model=${config.GEMINI_MODEL} hasContext=${hasContext} useSearch=${useSearch}${mediaDetail}`,
    );
    return true;
  };
}

type EmailApprovalCommand = Extract<
  ParsedCommand,
  { name: "email_yes" } | { name: "email_no" } | { name: "email_edit" }
>;

function isEmailApprovalCommand(
  command: ParsedCommand,
): command is EmailApprovalCommand {
  return (
    command.name === "email_yes" ||
    command.name === "email_no" ||
    command.name === "email_edit"
  );
}

async function handleEmailApprovalCommand(params: {
  command: EmailApprovalCommand;
  message: Api.Message;
  chatId: string;
  config: EnvConfig;
  options?: HandleMessageOptions;
}): Promise<void> {
  const { command, message, chatId, config, options } = params;
  const ttl = config.PENDING_TTL_MINUTES;

  if (command.name === "email_yes") {
    const sentToday = await getCounterToday("email");
    if (sentToday >= config.MAX_EMAILS_PER_DAY) {
      await log("email_limit", `chat=${chatId} msg=${message.id} sentToday=${sentToday}`);
      await sendChunkedReply(
        message,
        chatId,
        `Daily email limit reached (${config.MAX_EMAILS_PER_DAY}).`,
        "email_limit",
      );
      return;
    }

    const draft = command.draftId
      ? await getPendingActionById<PendingEmailPayload>(
          command.draftId,
          PENDING_EMAIL_TYPE,
          ttl,
        )
      : await getLatestPendingAction<PendingEmailPayload>(PENDING_EMAIL_TYPE, ttl);

    if (!draft) {
      await sendChunkedReply(
        message,
        chatId,
        "No pending email draft found (it may have expired or already been handled).",
        "email_no_pending",
      );
      return;
    }

    const claimed = await claimPendingAction(draft.id, PENDING_EMAIL_TYPE, ttl);
    if (!claimed) {
      await sendChunkedReply(
        message,
        chatId,
        `Draft email #${draft.id} was already handled or expired.`,
        "email_claim_failed",
      );
      return;
    }

    const sender: EmailSender = options?.emailSender ?? gmailSendEmail;
    const attachments = draft.payload.attachments;
    try {
      await sender(
        draft.payload.to,
        draft.payload.subject,
        draft.payload.body,
        {
          replyToId: draft.payload.replyToId,
          ...(attachments?.length ? { attachments } : {}),
        },
        config,
      );
    } catch (err) {
      await updatePendingActionStatus(draft.id, "pending");
      const errMsg = err instanceof Error ? err.message : String(err);
      await log(
        "error",
        `chat=${chatId} msg=${message.id} email_send draftId=${draft.id}: ${errMsg}`,
      );
      await sendChunkedReply(
        message,
        chatId,
        `Failed to send email #${draft.id}: ${errMsg}`,
        `email_send_error=${draft.id}`,
      );
      return;
    }

    await updatePendingActionStatus(draft.id, "sent");
    await incrementCounterToday("email");
    const attCount = attachments?.length ?? 0;
    const attDetail = attCount > 0 ? ` attachments=${attCount}` : "";
    const attSummary =
      attCount > 0
        ? ` with ${attCount} attachment${attCount === 1 ? "" : "s"} (${attachments!.map((a) => a.filename).join(", ")})`
        : "";
    await log(
      "email_sent",
      `chat=${chatId} msg=${message.id} draftId=${draft.id} to=${draft.payload.to.slice(0, 80)} subject=${draft.payload.subject.slice(0, 80)}${attDetail}`,
    );
    await sendChunkedReply(
      message,
      chatId,
      `Email #${draft.id} sent to ${draft.payload.to} ("${draft.payload.subject}")${attSummary}.`,
      `email_sent=${draft.id}`,
    );
    return;
  }

  if (command.name === "email_no") {
    const draft = command.draftId
      ? await getPendingActionById<PendingEmailPayload>(
          command.draftId,
          PENDING_EMAIL_TYPE,
          ttl,
        )
      : await getLatestPendingAction<PendingEmailPayload>(PENDING_EMAIL_TYPE, ttl);

    if (!draft) {
      await sendChunkedReply(
        message,
        chatId,
        "No pending email draft found to cancel.",
        "email_no_pending",
      );
      return;
    }

    const cancelled = await cancelPendingAction(draft.id);
    if (!cancelled) {
      await sendChunkedReply(
        message,
        chatId,
        `Draft email #${draft.id} was already handled.`,
        "email_cancel_noop",
      );
      return;
    }

    await log("email_cancelled", `chat=${chatId} msg=${message.id} draftId=${draft.id}`);
    await sendChunkedReply(
      message,
      chatId,
      `Cancelled draft email #${draft.id}.`,
      `email_cancelled=${draft.id}`,
    );
    return;
  }

  // command.name === "email_edit"
  if (!command.instruction) {
    await sendChunkedReply(
      message,
      chatId,
      `Usage: ${config.TRIGGER_WORD} edit <changes to make>`,
      "email_edit_usage",
    );
    return;
  }

  const draft = await getLatestPendingAction<PendingEmailPayload>(PENDING_EMAIL_TYPE, ttl);
  if (!draft) {
    await sendChunkedReply(
      message,
      chatId,
      "No pending email draft found to edit (it may have expired or been cancelled).",
      "email_no_pending",
    );
    return;
  }

  const sentToday = await getCounterToday("email");
  if (sentToday >= config.MAX_EMAILS_PER_DAY) {
    await log("email_limit", `chat=${chatId} msg=${message.id} sentToday=${sentToday}`);
    await sendChunkedReply(
      message,
      chatId,
      `Daily email limit reached (${config.MAX_EMAILS_PER_DAY}).`,
      "email_limit",
    );
    return;
  }

  if (!(await isUnderGeminiDailyCap(message, chatId, config))) {
    return;
  }

  const cancelled = await cancelPendingAction(draft.id);
  if (!cancelled) {
    await sendChunkedReply(
      message,
      chatId,
      `Draft email #${draft.id} was already handled.`,
      "email_edit_noop",
    );
    return;
  }

  await log(
    "email_cancelled",
    `chat=${chatId} msg=${message.id} draftId=${draft.id} reason=edit`,
  );

  const memories = await listMemory();
  const preservedAttachments = draft.payload.attachments;
  const existingDraftContext = [
    `Previous pending email draft #${draft.id}:`,
    `To: ${draft.payload.to}`,
    `Subject: ${draft.payload.subject}`,
    ...(draft.payload.replyToId ? [`Reply-To ID: ${draft.payload.replyToId}`] : []),
    ...(preservedAttachments ?? []).map(
      (att) => `Attachment: ${formatEmailAttachmentSummary(att)}`,
    ),
    "Body:",
    draft.payload.body,
  ].join("\n");

  const answer = await generateReply({
    question: `Revise the pending email draft according to this instruction: ${command.instruction}. Keep To, Subject, Reply-To ID, and attachments unchanged unless requested, and do NOT add a signature unless asked. Call proposeEmail with the revised email.`,
    contextText: existingDraftContext,
    memories,
    emailAttachments: preservedAttachments,
    mode: "owner",
    enableEmailTools: true,
    forceProposeEmail: true,
    gmailService: options?.gmailService,
    chatId,
    messageId: message.id,
    beforeGeminiCall: createGeminiCallGuard({
      chatId,
      messageId: message.id,
      config,
      hasContext: true,
      useSearch: false,
    }),
    config,
  });

  await sendChunkedReply(message, chatId, answer, `email_edit=${draft.id}`);
}

function extractGroupWriteBlockCode(err: unknown): string | null {
  const msg = err instanceof Error ? err.message : String(err);
  const match = msg.match(
    /\b(USER_BANNED_IN_CHANNEL|CHAT_WRITE_FORBIDDEN|CHAT_SEND_PLAIN_FORBIDDEN)\b/i,
  );
  return match ? match[1].toUpperCase() : null;
}

async function sendChunkedReplyWithGroupAlert(params: {
  message: Api.Message;
  chatId: string;
  isGroupChat: boolean;
  answer: string;
  suffix: string;
  options?: HandleMessageOptions;
}): Promise<void> {
  const { message, chatId, isGroupChat, answer, suffix, options } = params;
  try {
    await sendChunkedReply(message, chatId, answer, suffix);
  } catch (err) {
    const blockCode = isGroupChat ? extractGroupWriteBlockCode(err) : null;
    if (blockCode) {
      const recentlyNotified = await hasLogSince(
        "group_write_blocked",
        `chat=${chatId}`,
        1800,
      ).catch(() => false);
      await log("group_write_blocked", `chat=${chatId} msg=${message.id} code=${blockCode}`).catch(
        () => {},
      );
      if (!recentlyNotified && options?.notifyOwner) {
        await options
          .notifyOwner(
            `I couldn't reply in your group chat (${chatId}) because Telegram returned ${blockCode}. Make Zek a minimal admin in the discussion group or check @SpamBot on Zek's account.`,
          )
          .catch(() => {});
      }
    }
    throw err;
  }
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

const RECENT_CHAT_FETCH_LIMIT = 18;
const RECENT_CHAT_MAX_TURNS = 12;
const RECENT_CHAT_TURN_MAX_CHARS = 600;
const RECENT_CHAT_TOTAL_MAX_CHARS = 3500;

async function fetchRecentChatHistory(params: {
  message: Api.Message;
  chatId: string;
  isGroupChat: boolean;
  excludeIds?: ReadonlySet<number>;
  config: EnvConfig;
  options?: HandleMessageOptions;
}): Promise<ChatHistoryTurn[]> {
  const { message, chatId, isGroupChat, excludeIds, config, options } = params;
  if (!Number.isFinite(message.id) || message.id <= 1) {
    return [];
  }

  let rawMessages: readonly Api.Message[] = [];
  if (options?.recentMessages) {
    rawMessages = options.recentMessages;
  } else {
    const client = (message as { client?: TelegramClient }).client;
    if (!client || typeof client.getMessages !== "function") {
      return [];
    }
    try {
      const chatTarget =
        typeof message.getInputChat === "function"
          ? await message.getInputChat()
          : (message.inputChat ?? message.chatId ?? chatId);
      if (!chatTarget) {
        return [];
      }
      rawMessages = await client.getMessages(chatTarget, {
        limit: RECENT_CHAT_FETCH_LIMIT,
        offsetId: message.id,
      });
    } catch {
      return [];
    }
  }

  const candidates: Array<{ id: number; role: ChatHistoryTurn["role"]; text: string }> = [];
  for (const item of rawMessages) {
    if (!item || typeof item.id !== "number" || item.id >= message.id) {
      continue;
    }
    if (excludeIds?.has(item.id)) {
      continue;
    }

    const isOut = Boolean(item.out);
    const itemSenderId = item.senderId?.toString() ?? "";
    let role: ChatHistoryTurn["role"] | null = null;
    if (isOut) {
      role = "zek";
    } else if (isGroupChat) {
      if (itemSenderId && isAuthorizedOwnerSender(itemSenderId, true, config)) {
        role = "owner";
      }
    } else if (!itemSenderId || itemSenderId === config.OWNER_ID) {
      role = "owner";
    }

    if (!role) {
      continue;
    }

    const rawBody = (item.message ?? item.text ?? "").trim();
    const hasAttachment = Boolean((item as { media?: unknown }).media);
    const body = rawBody || (hasAttachment ? "[media attachment]" : "");
    if (!body) {
      continue;
    }

    const clipped =
      body.length <= RECENT_CHAT_TURN_MAX_CHARS
        ? body
        : `${body.slice(0, RECENT_CHAT_TURN_MAX_CHARS - 3).trimEnd()}...`;
    candidates.push({ id: item.id, role, text: clipped });
  }

  candidates.sort((a, b) => b.id - a.id);
  const selectedNewestFirst: ChatHistoryTurn[] = [];
  let totalChars = 0;
  for (const turn of candidates.slice(0, RECENT_CHAT_MAX_TURNS)) {
    if (totalChars + turn.text.length > RECENT_CHAT_TOTAL_MAX_CHARS) {
      break;
    }
    selectedNewestFirst.push({ role: turn.role, text: turn.text });
    totalChars += turn.text.length;
  }

  return selectedNewestFirst.reverse();
}

const MAX_EMAIL_ATTACHMENT_MB = 12;

function toPendingEmailAttachment(params: {
  filename: string;
  mimeType: string;
  buffer: Buffer;
}): PendingEmailAttachment {
  return {
    filename: params.filename,
    mimeType: params.mimeType,
    sizeBytes: params.buffer.length,
    contentBase64: params.buffer.toString("base64"),
  };
}

function looksLikeEmailAttachmentReference(text: string): boolean {
  const hasEmailVerb = /\b(?:email|mail|gmail|send)\b/i.test(text);
  const hasFileCue =
    /\b(?:file|pdf|doc(?:ument)?|attachment|attach|resume|cv|sheet|spreadsheet|zip|image|photo|pic|screenshot|audio|voice|recording|report)\b/i.test(
      text,
    ) || /\b(?:the|this|that)\s+(?:one|above)\b/i.test(text);
  return hasEmailVerb && hasFileCue;
}

async function resolveRecentOwnerEmailAttachment(params: {
  message: Api.Message;
  chatId: string;
  config: EnvConfig;
  options?: HandleMessageOptions;
}): Promise<{ attachment?: PendingEmailAttachment; errorReply?: string }> {
  const { message, chatId, config, options } = params;
  if (!Number.isFinite(message.id) || message.id <= 1 || !config.ENABLE_MEDIA) {
    return {};
  }

  let recentMessages: readonly Api.Message[] = [];
  if (options?.recentMessages) {
    recentMessages = options.recentMessages;
  } else {
    const client = (message as { client?: TelegramClient }).client;
    if (!client || typeof client.getMessages !== "function") {
      return {};
    }
    try {
      const chatTarget =
        typeof message.getInputChat === "function"
          ? await message.getInputChat()
          : (message.inputChat ?? message.chatId ?? chatId);
      if (!chatTarget) {
        return {};
      }
      recentMessages = await client.getMessages(chatTarget, {
        limit: 8,
        offsetId: message.id,
      });
    } catch {
      return {};
    }
  }

  const ordered = [...recentMessages]
    .filter((item) => item && typeof item.id === "number" && item.id < message.id && !item.out)
    .sort((a, b) => b.id - a.id);

  for (const item of ordered) {
    const itemSender = item.senderId?.toString() ?? "";
    if (itemSender && itemSender !== config.OWNER_ID) {
      continue;
    }
    const detected = detectMessageFile(item);
    if (!detected) {
      continue;
    }
    const maxAttachMb = Math.min(config.MAX_MEDIA_MB, MAX_EMAIL_ATTACHMENT_MB);
    const downloaded = await downloadMessageFileWithinLimit(detected, maxAttachMb);
    if (!downloaded.ok) {
      return { errorReply: downloaded.replyMessage };
    }
    return {
      attachment: toPendingEmailAttachment(downloaded),
    };
  }

  return {};
}

async function runLlmAndReply(params: {
  message: Api.Message;
  chatId: string;
  question: string;
  contextText?: string;
  historyExcludeIds?: ReadonlySet<number>;
  useSearch: boolean;
  allowChannelPublish?: boolean;
  media?: MediaAttachment;
  emailAttachments?: readonly PendingEmailAttachment[];
  mode: AgentMode;
  config: EnvConfig;
  options?: HandleMessageOptions;
}): Promise<void> {
  const {
    message,
    chatId,
    question,
    contextText,
    historyExcludeIds,
    useSearch,
    allowChannelPublish,
    media,
    emailAttachments,
    mode,
    config,
    options,
  } = params;

  if (useSearch && !(await checkSearchAllowed(message, chatId, config))) {
    return;
  }

  if (!question && !contextText && !media && !emailAttachments?.length) {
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

  const isGroupChat = isGroupOrChannelChat(message, chatId);
  const [memories, chatHistory] = await Promise.all([
    listMemory(),
    mode === "owner"
      ? fetchRecentChatHistory({
          message,
          chatId,
          isGroupChat,
          excludeIds: historyExcludeIds,
          config,
          options,
        })
      : Promise.resolve([]),
  ]);

  let answer: string;
  try {
    answer = await generateReply({
      question:
        useSearch && !question.trim() && contextText
          ? "Summarize the search results relevant to the quoted context."
          : question,
      contextText,
      chatHistory,
      memories,
      searchResults,
      media,
      emailAttachments,
      mode,
      enableEmailTools: mode === "owner" && !useSearch,
      enableDmTools: mode === "owner" && !useSearch,
      enableChannelTools: mode === "owner" && !useSearch && Boolean(allowChannelPublish),
      enableSearchTool: mode === "owner" && !useSearch && config.ENABLE_SEARCH,
      gmailService: options?.gmailService,
      personalClient: options?.personalClient,
      postToChannel: options?.postToChannel,
      telegramClient: (message as { client?: TelegramClient }).client,
      chatId,
      messageId: message.id,
      beforeGeminiCall: createGeminiCallGuard({
        chatId,
        messageId: message.id,
        config,
        hasContext: Boolean(contextText),
        useSearch,
        media,
      }),
      config,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await log("error", `chat=${chatId} msg=${message.id} llm: ${errMsg}`);
    throw err;
  }

  await sendChunkedReplyWithGroupAlert({
    message,
    chatId,
    isGroupChat,
    answer,
    suffix: `chars=${answer.length}${useSearch ? " search=true" : ""}${media ? ` media=${media.kind}` : ""}`,
    options,
  });
}

/**
 * Handles an incoming Telegram message with owner/allowlist/kill-switch checks,
 * zero-cost owner commands, media (photos and voice notes), deduplication,
 * reply-context extraction, rate limits, Gemini generation, and logging.
 */
export async function handleMessage(
  message: Api.Message,
  config: EnvConfig = getEnv(),
  options?: HandleMessageOptions,
): Promise<void> {
  // 1. Not its own message, and never reply directly inside broadcast channels
  if (!message || !message.id || message.out || message.post) {
    return;
  }

  const chatId = message.chatId?.toString();
  const senderId = message.senderId?.toString();
  if (!chatId || !senderId) {
    return;
  }

  // Never interact with blocked chats (including Telegram service chat 777000)
  const blockedSet = new Set([
    ALWAYS_BLOCKED_CHAT_ID,
    ...config.BLOCKED_CHAT_IDS,
  ]);
  if (blockedSet.has(chatId) || blockedSet.has(senderId)) {
    return;
  }

  const isGroupChat = isGroupOrChannelChat(message, chatId);

  // 2. Route private messages from non-owners to guest handler (never groups/channels)
  if (!isAuthorizedOwnerSender(senderId, isGroupChat, config)) {
    const isPrivateDm =
      message.isPrivate === true &&
      !isGroupChat &&
      chatId === senderId;

    if (!isPrivateDm) {
      return;
    }

    await handleGuestMessage({
      message,
      chatId,
      senderId,
      config,
      options,
    });
    return;
  }

  // 3. Owner messages must be in ALLOWED_CHAT_IDS
  if (!config.ALLOWED_CHAT_IDS.includes(chatId)) {
    return;
  }
  const mode: AgentMode = "owner";

  // 4. Match trigger word or captionless voice command when enabled
  const rawText = (message.message ?? message.text ?? "").trim();

  // Guard against Zek replying to its own auto-forwarded (~From Zek) channel posts in the discussion group
  if (
    isGroupChat &&
    message.fwdFrom &&
    config.OWNER_CHANNEL_IDS?.includes(senderId)
  ) {
    const fwdChannelPost = (message.fwdFrom as { channelPost?: number }).channelPost;
    if (
      fwdChannelPost !== undefined &&
      (await getKV(`${SELF_CHANNEL_POST_KV_PREFIX}${senderId}:${fwdChannelPost}`))
    ) {
      return;
    }
    if (isSelfChannelSignaturePost(rawText, config.SIGNATURE)) {
      return;
    }
  }

  const directMedia = detectMessageMedia(message);
  const directFile = detectMessageFile(message);
  const isCaptionlessVoice = Boolean(directMedia?.isVoice && !rawText);

  let trigger: TriggerMatch | null = null;
  if (directMedia || directFile) {
    if (isCaptionlessVoice) {
      if (!config.VOICE_COMMANDS) {
        return;
      }
      trigger = { promptText: "", commandText: "" };
    } else {
      trigger = matchTrigger(rawText, config.TRIGGER_WORD);
      if (!trigger) {
        return;
      }
    }
  } else {
    trigger = matchTrigger(rawText, config.TRIGGER_WORD);
    if (!trigger) {
      return;
    }
  }

  const searchQuery = !directMedia && !directFile ? extractSearchQuery(trigger.commandText) : null;
  const useSearch = searchQuery !== null;
  const question = useSearch ? searchQuery : trigger.promptText;
  const command =
    !directMedia && !directFile && !useSearch && trigger.commandText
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

  // 7. Handle owner-only commands and email approvals before calling Gemini (zero LLM cost when no LLM needed)
  if (command) {
    if (!(await isUnderReplyRateLimit(chatId, message.id, config))) {
      return;
    }
    if (isEmailApprovalCommand(command)) {
      await handleEmailApprovalCommand({
        command,
        message,
        chatId,
        config,
        options,
      });
      return;
    }
    const replyText = await executeCommand(command as OwnerTextCommand, config);
    await sendChunkedReply(message, chatId, replyText, `command=${command.name}`);
    return;
  }

  // 8. Enforce per-minute reply limit before spending a Gemini/media/search call
  if (!(await isUnderReplyRateLimit(chatId, message.id, config))) {
    return;
  }

  // 9. Extract reply/thread context and handle owner->guest forwarding relays in private chat only (0 Gemini calls)
  const replyMsg = !directMedia && !directFile ? await getReplyMessageSafe(message) : undefined;
  if (
    !isGroupChat &&
    !hasChannelPublishPhrase(rawText) &&
    (await tryHandleOwnerGuestRelay({
      message,
      chatId,
      commandText: trigger.commandText,
      replyMsg,
      config,
      options,
    }))
  ) {
    return;
  }

  const threadRootMsg = !directMedia && !directFile
    ? await getThreadRootMessageSafe(message, replyMsg)
    : undefined;
  const replyMedia =
    (replyMsg ? detectMessageMedia(replyMsg) : null) ??
    (threadRootMsg ? detectMessageMedia(threadRootMsg) : null);
  const replyFile =
    (replyMsg ? detectMessageFile(replyMsg) : null) ??
    (threadRootMsg ? detectMessageFile(threadRootMsg) : null);
  const contextText =
    replyMsg || threadRootMsg
      ? extractTextFromReply(message, replyMsg, threadRootMsg)
      : undefined;
  const activeMedia = directMedia ?? replyMedia;
  const activeFile = directFile ?? replyFile;

  const historyExcludeIds = new Set<number>();
  if (typeof replyMsg?.id === "number") {
    historyExcludeIds.add(replyMsg.id);
  }
  if (typeof threadRootMsg?.id === "number") {
    historyExcludeIds.add(threadRootMsg.id);
  }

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
        if (isEmailApprovalCommand(voiceCommand)) {
          await handleEmailApprovalCommand({
            command: voiceCommand,
            message,
            chatId,
            config,
            options,
          });
          return;
        }
        const cmdReply = await executeCommand(voiceCommand as OwnerTextCommand, config);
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
        allowChannelPublish: hasChannelPublishPhrase(voiceTrigger.commandText),
        mode,
        config,
        options,
      });
      return;
    }

    const mediaEmailAttachments =
      !isCaptionlessVoice &&
      downloaded.buffer.length <= MAX_EMAIL_ATTACHMENT_MB * 1024 * 1024
        ? [
            toPendingEmailAttachment({
              filename:
                activeFile?.filename ??
                (downloaded.kind === "image" ? "photo.jpg" : "audio.ogg"),
              mimeType: downloaded.mimeType,
              buffer: downloaded.buffer,
            }),
          ]
        : undefined;

    await runLlmAndReply({
      message,
      chatId,
      question,
      contextText,
      historyExcludeIds,
      useSearch: false,
      allowChannelPublish: hasChannelPublishPhrase(rawText),
      media: mediaAttachment,
      emailAttachments: mediaEmailAttachments,
      mode,
      config,
      options,
    });
    return;
  }

  let emailAttachments: PendingEmailAttachment[] | undefined;
  if (activeFile) {
    if (!config.ENABLE_MEDIA) {
      await log("media_disabled", `chat=${chatId} msg=${message.id}`);
      await sendChunkedReply(
        message,
        chatId,
        "Media processing is currently disabled.",
        "media_disabled",
      );
      return;
    }

    const maxAttachMb = Math.min(config.MAX_MEDIA_MB, MAX_EMAIL_ATTACHMENT_MB);
    const downloadedFile = await downloadMessageFileWithinLimit(activeFile, maxAttachMb);
    if (!downloadedFile.ok) {
      await log(
        "media_rejected",
        `chat=${chatId} msg=${message.id} reason=${downloadedFile.reason}`,
      );
      await sendChunkedReply(
        message,
        chatId,
        downloadedFile.replyMessage,
        `file_rejected=${downloadedFile.reason}`,
      );
      return;
    }
    emailAttachments = [toPendingEmailAttachment(downloadedFile)];
  } else if (!useSearch && !isGroupChat && looksLikeEmailAttachmentReference(question)) {
    const recentFile = await resolveRecentOwnerEmailAttachment({
      message,
      chatId,
      config,
      options,
    });
    if (recentFile.errorReply) {
      await sendChunkedReply(
        message,
        chatId,
        recentFile.errorReply,
        "recent_file_rejected",
      );
      return;
    }
    if (recentFile.attachment) {
      emailAttachments = [recentFile.attachment];
    }
  }

  await runLlmAndReply({
    message,
    chatId,
    question,
    contextText,
    historyExcludeIds,
    useSearch,
    allowChannelPublish: hasChannelPublishPhrase(rawText),
    emailAttachments,
    mode,
    config,
    options,
  });
}
