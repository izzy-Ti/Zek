import { Type, type FunctionDeclaration } from "@google/genai";
import type { TelegramClient } from "telegram";
import type { EntityLike } from "telegram/define";
import { getCounterToday, incrementCounterToday, log, setKV } from "../db";
import { ALWAYS_BLOCKED_CHAT_ID, type EnvConfig } from "../env";
import { formatTelegramHtml, splitTelegramMessage } from "../telegram-format";

export const SELF_CHANNEL_POST_KV_PREFIX = "self_channel_post:";

const CHANNEL_PUBLISH_PATTERNS = [
  /\btell\s+us\b[\s\S]*?\bhere\b/i,
  /\bsend(?:ing)?\s+(?:it|this)\b[\s\S]*?\bhere\b/i,
  /\b(?:tell\s+us|send(?:ing)?\s+(?:it|this)|send(?:ing)?\s+(?:a\s+)?message)\b[\s\S]*?\b(?:in|on|to)\s+(?:my|the)\s+channel\b/i,
];

/**
 * Returns true only when the owner's own message explicitly uses a channel-publish phrase
 * such as "tell us ... here", "send it ... here", or "send it in/on the channel".
 */
export function hasChannelPublishPhrase(text?: string): boolean {
  if (!text) {
    return false;
  }
  return CHANNEL_PUBLISH_PATTERNS.some((pattern) => pattern.test(text));
}

export type ChannelPostSender = (params: {
  channelId: string;
  text: string;
}) => Promise<{ channelId: string; messageId?: number }>;

export type ChannelPostResult = {
  channelId: string;
  messageId?: number;
  text: string;
};

export type ChannelToolContext = {
  chatId?: string;
  messageId?: number;
  config: Pick<
    EnvConfig,
    "OWNER_CHANNEL_IDS" | "BLOCKED_CHAT_IDS" | "SIGNATURE" | "MAX_CHANNEL_POSTS_PER_DAY"
  >;
  postToChannel?: ChannelPostSender;
  telegramClient?: TelegramClient;
  postedResults: ChannelPostResult[];
};

export const CHANNEL_FUNCTION_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: "postToChannel",
    description:
      "Publish a post directly to Israel's Telegram channel (@Atomic_izzy). ONLY use this when Israel explicitly writes 'tell us ... here' or 'send it/this ... here' in <owner_question>. Omit routing words like 'tell us', 'send it here', 'here in the channel', and '~From Zek' from the post text (~From Zek is appended automatically). Otherwise, reply only in the comments/chat without calling this tool.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        text: {
          type: Type.STRING,
          description:
            "The channel post text to publish. Write clean Telegram markdown (**bold**, bullets) without adding a trailing ~From Zek sign-off.",
        },
        channelId: {
          type: Type.STRING,
          description:
            "Optional numeric channel ID from OWNER_CHANNEL_IDS (omit to post to Israel's default channel).",
        },
      },
      required: ["text"],
    },
  },
];

function normalizeSignature(signature?: string): string {
  return signature?.trim() || "~From Zek";
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Formats a channel post and guarantees SIGNATURE (~From Zek) appears once at the end.
 */
export function formatChannelPostText(body: string, signature?: string): string {
  const sig = normalizeSignature(signature);
  const sigPattern = new RegExp(`(?:\\r?\\n|[ \\t])*${escapeRegExp(sig)}[ \\t]*$`, "i");
  const stripped = body.trim().replace(sigPattern, "").trimEnd();
  if (!stripped) {
    throw new Error("Channel post text cannot be empty.");
  }
  return `${stripped}\n\n${sig}`;
}

/**
 * Returns true when an auto-forwarded channel post ends with Zek's own signature (self-post guard).
 */
export function isSelfChannelSignaturePost(
  text: string,
  signature?: string,
): boolean {
  const sig = normalizeSignature(signature);
  const trimmed = text.trim();
  if (!trimmed) {
    return false;
  }
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const lastLine = lines.at(-1) ?? "";
  return lastLine.toLowerCase() === sig.toLowerCase();
}

function resolveTargetChannelId(
  requestedChannelId: string,
  config: Pick<EnvConfig, "OWNER_CHANNEL_IDS" | "BLOCKED_CHAT_IDS">,
): string {
  const allowed = (config.OWNER_CHANNEL_IDS ?? [])
    .map((id) => id.trim())
    .filter(Boolean);
  if (allowed.length === 0) {
    throw new Error(
      "No channel is configured in OWNER_CHANNEL_IDS. Add your channel ID (e.g. -100...) to OWNER_CHANNEL_IDS.",
    );
  }

  const blocked = new Set([
    ALWAYS_BLOCKED_CHAT_ID,
    ...(config.BLOCKED_CHAT_IDS ?? []).map((id) => id.trim()).filter(Boolean),
  ]);

  const requested = requestedChannelId.trim();
  let targetId: string;
  if (!requested) {
    targetId = allowed[0];
  } else if (allowed.includes(requested)) {
    targetId = requested;
  } else if (requested.startsWith("@") && allowed.length === 1) {
    targetId = allowed[0];
  } else {
    throw new Error(
      `Target channel "${requested}" is not allowed. Allowed channels: ${allowed.join(", ")}.`,
    );
  }

  if (blocked.has(targetId)) {
    throw new Error("Cannot publish to a blocked channel ID.");
  }

  return targetId;
}

/**
 * Sends a formatted channel post via GramJS TelegramClient and returns the final sent message ID.
 */
export async function sendChannelPostViaClient(
  client: TelegramClient,
  channelId: string,
  targetPeer: EntityLike,
  formattedText: string,
): Promise<{ channelId: string; messageId?: number }> {
  const chunks = splitTelegramMessage(formattedText);
  if (chunks.length === 0) {
    throw new Error("Channel post text cannot be empty.");
  }

  let lastMessageId: number | undefined;
  for (const chunk of chunks) {
    const sent = await client.sendMessage(targetPeer, {
      message: formatTelegramHtml(chunk),
      parseMode: "html",
      linkPreview: false,
    });
    if (sent?.id !== undefined) {
      lastMessageId = sent.id;
    }
  }

  return { channelId, messageId: lastMessageId };
}

/**
 * Executes an owner-only channel publishing tool call.
 */
export async function executeChannelTool(
  name: string,
  args: Record<string, unknown>,
  context: ChannelToolContext,
): Promise<Record<string, unknown>> {
  if (name !== "postToChannel") {
    throw new Error(`Unknown channel tool "${name}".`);
  }

  if (context.postedResults.length > 0) {
    return {
      error: "A channel post was already published in this reply.",
    };
  }

  const maxPerDay = context.config.MAX_CHANNEL_POSTS_PER_DAY ?? 20;
  const postedToday = await getCounterToday("channel_post");
  if (postedToday >= maxPerDay) {
    await log(
      "channel_post_limit",
      `chat=${context.chatId ?? "unknown"} msg=${context.messageId ?? 0} postedToday=${postedToday}`,
    );
    return {
      error: `Daily channel post limit reached (${maxPerDay}).`,
    };
  }

  const rawBody = typeof args.text === "string" ? args.text : "";
  const requestedChannel = typeof args.channelId === "string" ? args.channelId : "";
  const targetChannelId = resolveTargetChannelId(requestedChannel, context.config);
  const postedText = formatChannelPostText(rawBody, context.config.SIGNATURE);

  let sent: { channelId: string; messageId?: number };
  if (context.postToChannel) {
    sent = await context.postToChannel({
      channelId: targetChannelId,
      text: postedText,
    });
  } else if (context.telegramClient) {
    sent = await sendChannelPostViaClient(
      context.telegramClient,
      targetChannelId,
      targetChannelId,
      postedText,
    );
  } else {
    throw new Error("No Telegram client available to publish to channel.");
  }

  if (sent.messageId !== undefined) {
    await setKV(`${SELF_CHANNEL_POST_KV_PREFIX}${sent.channelId}:${sent.messageId}`, "1").catch(
      () => {},
    );
  }

  await incrementCounterToday("channel_post");
  await log(
    "channel_post",
    `chat=${context.chatId ?? "unknown"} msg=${context.messageId ?? 0} channel=${sent.channelId} channelMsg=${sent.messageId ?? "none"} chars=${postedText.length}`,
  );

  context.postedResults.push({
    channelId: sent.channelId,
    messageId: sent.messageId,
    text: postedText,
  });

  return {
    status: "posted",
    channelId: sent.channelId,
    messageId: sent.messageId ?? null,
    postedText,
  };
}
