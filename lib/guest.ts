import type { Api, TelegramClient } from "telegram";
import {
  AWAY_OVERRIDE_KV_KEY,
  countGuestMessagesLastHour,
  countLogsToday,
  getCounterToday,
  getKV,
  GUEST_OVERRIDE_KV_KEY,
  hasLogSince,
  incrementCounterToday,
  isKillSwitchOn,
  LAST_OWNER_ACTIVITY_KV_KEY,
  log,
  markProcessed,
  recordGuestMessage,
} from "./db";
import type { EnvConfig } from "./env";
import {
  formatGuestReplyWithSignature,
  generateGuestReply,
} from "./llm";
import {
  formatTelegramHtml,
  sendChunkedTelegramReply,
} from "./telegram-format";

const GUEST_NOTIFY_COOLDOWN_SECONDS = 30 * 60;
const AWAY_FALLBACK_MINUTES = 30;
const MAX_NOTIFICATION_SNIPPET_CHARS = 140;

export type GuestHandlerOptions = {
  notifyOwner?: (noteText: string) => Promise<void>;
};

async function isOwnerAwayForGuestMode(): Promise<boolean> {
  const awayOverride = (await getKV(AWAY_OVERRIDE_KV_KEY))?.trim().toLowerCase();
  if (awayOverride === "on") {
    return true;
  }
  if (awayOverride === "off") {
    return false;
  }
  if (awayOverride?.startsWith("until:")) {
    const untilMs = Number(awayOverride.slice("until:".length));
    if (Number.isFinite(untilMs)) {
      return untilMs > Date.now();
    }
  }

  const lastActivityRaw = (await getKV(LAST_OWNER_ACTIVITY_KV_KEY))?.trim();
  if (!lastActivityRaw) {
    return false;
  }
  const numericTs = Number(lastActivityRaw);
  const lastActivityMs = Number.isFinite(numericTs)
    ? numericTs
    : Date.parse(lastActivityRaw);
  if (!Number.isFinite(lastActivityMs)) {
    return false;
  }

  return Date.now() - lastActivityMs >= AWAY_FALLBACK_MINUTES * 60 * 1000;
}

/**
 * Determines whether guest replies are currently active given GUEST_MODE and kv overrides.
 */
export async function isGuestModeActive(
  config: Pick<EnvConfig, "GUEST_MODE">,
): Promise<boolean> {
  const override = (await getKV(GUEST_OVERRIDE_KV_KEY))?.trim().toLowerCase();
  if (override === "on") {
    return true;
  }
  if (override === "off") {
    return false;
  }

  if (config.GUEST_MODE === "always") {
    return true;
  }
  if (config.GUEST_MODE === "off") {
    return false;
  }

  return isOwnerAwayForGuestMode();
}

type SenderLike = {
  bot?: boolean;
  firstName?: string;
  lastName?: string;
  username?: string;
};

async function resolveSenderMeta(message: Api.Message): Promise<SenderLike | undefined> {
  const direct = message.sender as SenderLike | undefined;
  if (direct) {
    return direct;
  }
  if (typeof message.getSender === "function") {
    try {
      return (await message.getSender()) as SenderLike | undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Builds a clean single-line display label for a guest sender.
 */
export function formatGuestDisplayName(
  sender: SenderLike | undefined,
  senderId: string,
): string {
  if (!sender) {
    return `User ${senderId}`;
  }
  const fullName = [sender.firstName, sender.lastName]
    .filter((part): part is string => typeof part === "string" && Boolean(part.trim()))
    .map((part) => part.replace(/\s+/g, " ").trim())
    .join(" ");
  const username =
    typeof sender.username === "string" && sender.username.trim()
      ? `@${sender.username.trim().replace(/^@/, "")}`
      : "";

  if (fullName && username) {
    return `${fullName} (${username})`;
  }
  return fullName || username || `User ${senderId}`;
}

/**
 * Formats a single-line owner notification noting who wrote and what they want.
 */
export function buildOwnerGuestNotification(
  displayName: string,
  senderId: string,
  messageText: string,
): string {
  const cleanName = displayName.replace(/\s+/g, " ").trim();
  const cleanMsg = messageText.replace(/\s+/g, " ").trim();
  const clippedMsg =
    cleanMsg.length <= MAX_NOTIFICATION_SNIPPET_CHARS
      ? cleanMsg
      : `${cleanMsg.slice(0, MAX_NOTIFICATION_SNIPPET_CHARS - 3).trimEnd()}...`;
  return `Guest DM from ${cleanName} (${senderId}): "${clippedMsg}"`;
}

async function deliverOwnerNote(
  message: Api.Message,
  config: Pick<EnvConfig, "OWNER_ID">,
  note: string,
  options?: GuestHandlerOptions,
): Promise<void> {
  if (options?.notifyOwner) {
    await options.notifyOwner(note);
    return;
  }

  const client = (message as { client?: TelegramClient }).client;
  if (!client) {
    throw new Error("No Telegram client available to notify owner.");
  }

  await client.sendMessage(config.OWNER_ID, {
    message: formatTelegramHtml(note),
    parseMode: "html",
    linkPreview: false,
  });
}

/**
 * Handles private non-owner messages sent to Zek's own account:
 * skips bots, enforces GUEST_MODE & rate limits, replies with SIGNATURE using
 * a restricted guest prompt, and sends at most 1 owner note per person per 30 min.
 */
export async function handleGuestMessage(params: {
  message: Api.Message;
  chatId: string;
  senderId: string;
  config: EnvConfig;
  options?: GuestHandlerOptions;
}): Promise<void> {
  const { message, chatId, senderId, config, options } = params;

  if (await isKillSwitchOn()) {
    return;
  }

  const sender = await resolveSenderMeta(message);
  if (sender?.bot) {
    return;
  }

  if (!(await isGuestModeActive(config))) {
    return;
  }

  const rawText = (message.message ?? message.text ?? "").trim();
  if (!rawText) {
    return;
  }

  const isNew = await markProcessed(chatId, message.id);
  if (!isNew) {
    return;
  }

  const [hourlyCount, dailyCount, geminiCallsToday] = await Promise.all([
    countGuestMessagesLastHour(senderId),
    getCounterToday("guest"),
    countLogsToday("gemini_call"),
  ]);

  if (hourlyCount >= config.GUEST_MAX_PER_HOUR) {
    await log(
      "guest_rate_limit",
      `user=${senderId} msg=${message.id} hourly=${hourlyCount}`,
    );
    return;
  }

  if (dailyCount >= config.GUEST_MAX_PER_DAY) {
    await log(
      "guest_daily_limit",
      `user=${senderId} msg=${message.id} daily=${dailyCount}`,
    );
    return;
  }

  if (geminiCallsToday >= config.MAX_GEMINI_CALLS_PER_DAY) {
    await log(
      "spend_cap",
      `mode=guest user=${senderId} msg=${message.id} geminiCallsToday=${geminiCallsToday}`,
    );
    return;
  }

  const displayName = formatGuestDisplayName(sender, senderId);

  const rawReply = await generateGuestReply({
    senderName: displayName,
    messageText: rawText,
    beforeGeminiCall: async () => {
      const current = await countLogsToday("gemini_call");
      if (current >= config.MAX_GEMINI_CALLS_PER_DAY) {
        return false;
      }
      await log(
        "gemini_call",
        `mode=guest chat=${chatId} user=${senderId} msg=${message.id} model=${config.GEMINI_MODEL}`,
      );
      return true;
    },
    config,
  });

  if (!rawReply) {
    return;
  }

  const signedReply = formatGuestReplyWithSignature(rawReply, config.SIGNATURE);
  await sendChunkedTelegramReply(
    message,
    chatId,
    signedReply,
    `mode=guest user=${senderId}`,
  );

  await recordGuestMessage(senderId);
  await incrementCounterToday("guest");
  await log(
    "guest_reply",
    `user=${senderId} msg=${message.id} chars=${signedReply.length}`,
  );

  const recentlyNotified = await hasLogSince(
    "guest_notify",
    `user=${senderId} `,
    GUEST_NOTIFY_COOLDOWN_SECONDS,
  );

  if (!recentlyNotified) {
    const note = buildOwnerGuestNotification(displayName, senderId, rawText);
    try {
      await deliverOwnerNote(message, config, note, options);
      await log("guest_notify", `user=${senderId} msg=${message.id}`);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await log("error", `guest_notify user=${senderId} msg=${message.id}: ${errMsg}`);
    }
  }
}
