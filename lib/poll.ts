import { randomUUID } from "node:crypto";
import type { Api, TelegramClient } from "telegram";
import type { EntityLike } from "telegram/define";
import { NewMessage, type NewMessageEvent } from "telegram/events";
import { acquireRunLock, log, releaseRunLock } from "./db";
import {
  ALWAYS_BLOCKED_CHAT_ID,
  getPollConfig,
  type PollConfig,
} from "./env";
import {
  closeTelegramClient,
  getAgentClient,
  getPersonalClient,
  type ReadOnlyPersonalClient,
} from "./telegram";
import {
  sendGuestForwardToOwnerViaClient,
  sendOwnerMessageToGuestViaClient,
  type ForwardToGuestParams,
  type GuestForwardToOwnerParams,
} from "./guest";
import { formatTelegramHtml } from "./telegram-format";
import {
  sendChannelPostViaClient,
  type ChannelPostSender,
} from "./tools/channel";
import { ringUserViaTelegramClient } from "./urgent-call";

export type PollMessageContext = {
  personalClient: ReadOnlyPersonalClient | null;
  notifyOwner: (noteText: string) => Promise<void>;
  forwardGuestToOwner: (params: GuestForwardToOwnerParams) => Promise<number[]>;
  sendToGuest: (params: ForwardToGuestParams) => Promise<void>;
  postToChannel: ChannelPostSender;
  ringOwner: () => Promise<void>;
};

export type PollMessageHandler = (
  message: Api.Message,
  context?: PollMessageContext,
) => Promise<void> | void;

const CATCHUP_LIMIT_PER_CHAT = 20;
const GUEST_CATCHUP_MAX_DIALOGS = 10;
const GUEST_CATCHUP_MAX_AGE_SECONDS = 2 * 60 * 60;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function formatError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

/**
 * Runs one wake-up poll cycle: acquires run_lock so only one Telegram session runs at a time,
 * connects GramJS, catches up allowed chats, listens live for RUN_SECONDS, and disconnects cleanly in try/finally.
 */
export async function runPollCycle(
  config: PollConfig = getPollConfig(),
  onMessage?: PollMessageHandler,
): Promise<{ runId: string; durationMs: number; skipped?: boolean }> {
  const startedAt = Date.now();
  const runId = randomUUID().slice(0, 8);
  const lockTtlSeconds = Math.max(config.RUN_SECONDS + 25, 60);

  const lock = await acquireRunLock(runId, lockTtlSeconds);
  if (!lock.acquired) {
    await log(
      "run_skipped",
      `run=${runId} reason=locked activeRun=${lock.activeRunId ?? "unknown"}`,
    ).catch(() => {});
    return {
      runId,
      durationMs: Date.now() - startedAt,
      skipped: true,
    };
  }

  await log("run_start", `run=${runId} runSeconds=${config.RUN_SECONDS}`);

  let client: TelegramClient | undefined;
  let personalClient: ReadOnlyPersonalClient | null = null;
  let ownerNotifyPeer: EntityLike | undefined;
  let dialogById = new Map<string, EntityLike>();
  let handlerAttached = false;
  const pendingHandlers = new Set<Promise<void>>();
  const eventBuilder = new NewMessage({});

  const notifyOwner = async (noteText: string): Promise<void> => {
    if (!client || !ownerNotifyPeer) {
      return;
    }
    await client.sendMessage(ownerNotifyPeer, {
      message: formatTelegramHtml(noteText),
      parseMode: "html",
      linkPreview: false,
    });
  };

  const forwardGuestToOwner = async (
    params: GuestForwardToOwnerParams,
  ): Promise<number[]> => {
    if (!client || !ownerNotifyPeer) {
      throw new Error("Owner chat target is not available.");
    }
    return sendGuestForwardToOwnerViaClient(client, ownerNotifyPeer, {
      ...params,
      fromPeer:
        dialogById.get(params.chatId) ??
        params.message.inputChat ??
        params.chatId,
    });
  };

  const sendToGuest = async (params: ForwardToGuestParams): Promise<void> => {
    if (!client) {
      throw new Error("Telegram client is not connected.");
    }
    const target = dialogById.get(params.guestId) ?? params.guestId;
    await sendOwnerMessageToGuestViaClient(client, target, {
      ...params,
      fallbackFromPeer: dialogById.get(params.fromChatId ?? ""),
    });
  };

  const postToChannel: ChannelPostSender = async ({ channelId, text }) => {
    if (!client) {
      throw new Error("Telegram client is not connected.");
    }
    const target = dialogById.get(channelId) ?? channelId;
    return sendChannelPostViaClient(client, channelId, target, text);
  };

  const ringOwner = async (): Promise<void> => {
    if (!client || !ownerNotifyPeer) {
      throw new Error("Owner target is not available to ring.");
    }
    const seconds =
      (config as { URGENT_CALL_RING_SECONDS?: number }).URGENT_CALL_RING_SECONDS ?? 8;
    await ringUserViaTelegramClient(client, ownerNotifyPeer, seconds);
  };

  const dispatchMessage = async (message: Api.Message) => {
    if (!onMessage) {
      return;
    }
    await onMessage(message, {
      personalClient,
      notifyOwner,
      forwardGuestToOwner,
      sendToGuest,
      postToChannel,
      ringOwner,
    });
  };

  const onNewMessage = (event: NewMessageEvent) => {
    const task = Promise.resolve()
      .then(() => dispatchMessage(event.message))
      .catch((err) =>
        log("error", `run=${runId} handler: ${formatError(err)}`).catch(() => {}),
      )
      .finally(() => {
        pendingHandlers.delete(task);
      });
    pendingHandlers.add(task);
  };

  try {
    const [agentSettled, personalSettled] = await Promise.allSettled([
      getAgentClient(),
      config.ENABLE_PERSONAL
        ? getPersonalClient(config)
        : Promise.resolve(null),
    ]);

    if (personalSettled.status === "fulfilled") {
      personalClient = personalSettled.value;
    } else {
      await log(
        "error",
        `run=${runId} personal_client: ${formatError(personalSettled.reason)}`,
      ).catch(() => {});
    }

    if (agentSettled.status === "rejected") {
      throw agentSettled.reason;
    }
    client = agentSettled.value;

    // Populate agent dialog entity cache for numeric chat IDs (including -100... discussion groups).
    const dialogs = await client.getDialogs({ limit: 200 });
    dialogById = new Map(
      dialogs
        .filter((dialog) => dialog.id !== undefined)
        .map((dialog) => [dialog.id!.toString(), dialog.inputEntity]),
    );
    const configuredChannels =
      (config as { OWNER_CHANNEL_IDS?: readonly string[] }).OWNER_CHANNEL_IDS ?? [];
    for (const chatId of [...config.ALLOWED_CHAT_IDS, ...configuredChannels]) {
      if (!dialogById.has(chatId)) {
        try {
          const entity = await client.getInputEntity(chatId);
          dialogById.set(chatId, entity);
        } catch {
          // Will retry by raw chatId below if needed
        }
      }
    }

    const configuredOwnerId =
      (config as { OWNER_ID?: string }).OWNER_ID?.trim() ||
      process.env.OWNER_ID?.trim() ||
      config.ALLOWED_CHAT_IDS.find((id) => !id.startsWith("-"));
    if (configuredOwnerId) {
      ownerNotifyPeer = dialogById.get(configuredOwnerId) ?? configuredOwnerId;
    }

    // Attach live listener before catch-up so boundary messages aren't missed;
    // processed-table deduplication prevents double handling.
    client.addEventHandler(onNewMessage, eventBuilder);
    handlerAttached = true;

    for (const chatId of config.ALLOWED_CHAT_IDS) {
      try {
        const target = dialogById.get(chatId) ?? chatId;
        const recent = await client.getMessages(target, {
          limit: CATCHUP_LIMIT_PER_CHAT,
        });
        for (const msg of [...recent].reverse()) {
          if (msg) {
            await dispatchMessage(msg);
          }
        }
      } catch (err) {
        await log(
          "error",
          `run=${runId} catchup chat=${chatId}: ${formatError(err)}`,
        );
      }
    }

    // Catch up recent non-owner private user DMs (unread or active within 2 hours)
    const allowedSet = new Set(config.ALLOWED_CHAT_IDS);
    const blockedSet = new Set([ALWAYS_BLOCKED_CHAT_ID, ...config.BLOCKED_CHAT_IDS]);
    const nowSeconds = Math.floor(Date.now() / 1000);
    let guestCatchups = 0;

    for (const dialog of dialogs) {
      if (guestCatchups >= GUEST_CATCHUP_MAX_DIALOGS) {
        break;
      }
      const chatId = dialog.id?.toString();
      if (
        !chatId ||
        !dialog.isUser ||
        allowedSet.has(chatId) ||
        blockedSet.has(chatId) ||
        (dialog.entity as { bot?: boolean } | undefined)?.bot
      ) {
        continue;
      }

      const isRecent =
        typeof dialog.date === "number" &&
        nowSeconds - dialog.date <= GUEST_CATCHUP_MAX_AGE_SECONDS;
      if (dialog.unreadCount <= 0 && !isRecent) {
        if (!dialog.pinned) {
          break;
        }
        continue;
      }

      guestCatchups += 1;
      try {
        const recent = await client.getMessages(dialog.inputEntity ?? chatId, {
          limit: Math.min(Math.max(dialog.unreadCount + 3, 5), 10),
        });
        for (const msg of [...recent].reverse()) {
          if (
            msg &&
            typeof msg.date === "number" &&
            nowSeconds - msg.date <= GUEST_CATCHUP_MAX_AGE_SECONDS
          ) {
            await dispatchMessage(msg);
          }
        }
      } catch (err) {
        await log(
          "error",
          `run=${runId} guest_catchup chat=${chatId}: ${formatError(err)}`,
        );
      }
    }

    const remainingMs = Math.max(0, startedAt + config.RUN_SECONDS * 1000 - Date.now());
    if (remainingMs > 0) {
      await sleep(remainingMs);
    }

    return {
      runId,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    await log("error", `run=${runId}: ${formatError(err)}`).catch(() => {});
    throw err;
  } finally {
    if (client && handlerAttached) {
      client.removeEventHandler(onNewMessage, eventBuilder);
    }
    if (pendingHandlers.size > 0) {
      await Promise.allSettled(pendingHandlers);
    }
    await Promise.allSettled([
      client ? closeTelegramClient(client) : Promise.resolve(),
      personalClient ? personalClient.disconnect() : Promise.resolve(),
    ]);
    await releaseRunLock(runId).catch(() => {});
    await log(
      "run_end",
      `run=${runId} durationMs=${Date.now() - startedAt} personal=${Boolean(personalClient)}`,
    ).catch(() => {});
  }
}
