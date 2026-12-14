import { randomUUID } from "node:crypto";
import type { Api, TelegramClient } from "telegram";
import type { EntityLike } from "telegram/define";
import { NewMessage, type NewMessageEvent } from "telegram/events";
import { log } from "./db";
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
  formatOwnerRelayText,
  type ForwardToGuestParams,
  type GuestForwardToOwnerParams,
} from "./guest";
import { formatTelegramHtml } from "./telegram-format";

export type PollMessageContext = {
  personalClient: ReadOnlyPersonalClient | null;
  notifyOwner: (noteText: string) => Promise<void>;
  forwardGuestToOwner: (params: GuestForwardToOwnerParams) => Promise<number[]>;
  sendToGuest: (params: ForwardToGuestParams) => Promise<void>;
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
 * Runs one wake-up poll cycle: connects GramJS, catches up allowed chats,
 * listens live for RUN_SECONDS, and disconnects cleanly in try/finally.
 */
export async function runPollCycle(
  config: PollConfig = getPollConfig(),
  onMessage?: PollMessageHandler,
): Promise<{ runId: string; durationMs: number }> {
  const startedAt = Date.now();
  const runId = randomUUID().slice(0, 8);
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
    const ids: number[] = [];
    const labelText = `From ${params.displayName} [${params.senderId}]:`;
    const labelSent = await client.sendMessage(ownerNotifyPeer, {
      message: formatTelegramHtml(labelText),
      parseMode: "html",
      linkPreview: false,
    });
    if (labelSent?.id) {
      ids.push(labelSent.id);
    }

    try {
      const fromPeer =
        dialogById.get(params.chatId) ??
        params.message.inputChat ??
        params.chatId;
      const forwarded = await client.forwardMessages(ownerNotifyPeer, {
        messages: [params.message.id],
        fromPeer,
      });
      for (const fwd of forwarded) {
        if (fwd?.id) {
          ids.push(fwd.id);
        }
      }
    } catch {
      const fallbackText = formatOwnerRelayText(
        params.displayName,
        params.senderId,
        params.text,
      );
      const sent = await client.sendMessage(ownerNotifyPeer, {
        message: formatTelegramHtml(fallbackText),
        parseMode: "html",
        linkPreview: false,
      });
      if (sent?.id) {
        ids.push(sent.id);
      }
    }

    return ids;
  };

  const sendToGuest = async (params: ForwardToGuestParams): Promise<void> => {
    if (!client) {
      throw new Error("Telegram client is not connected.");
    }
    const target = dialogById.get(params.guestId) ?? params.guestId;
    if (
      params.sourceMessage &&
      (params.sourceMessage as { media?: unknown }).media &&
      !params.text
    ) {
      const fromPeer =
        dialogById.get(params.fromChatId ?? "") ??
        params.fromChatId ??
        params.sourceMessage.inputChat ??
        "";
      await client.forwardMessages(target, {
        messages: [params.sourceMessage.id],
        fromPeer,
      });
      return;
    }

    const outboundText =
      params.text ??
      (params.sourceMessage?.message ?? params.sourceMessage?.text ?? "").trim();
    if (!outboundText) {
      throw new Error("Cannot send an empty message to guest.");
    }

    await client.sendMessage(target, {
      message: formatTelegramHtml(outboundText),
      parseMode: "html",
      linkPreview: false,
    });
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

    // Populate agent dialog entity cache for numeric chat IDs.
    const dialogs = await client.getDialogs({ limit: 100 });
    dialogById = new Map(
      dialogs
        .filter((dialog) => dialog.id !== undefined)
        .map((dialog) => [dialog.id!.toString(), dialog.inputEntity]),
    );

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

    // Catch up recent unread non-owner private user DMs (e.g. guests messaging between runs)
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
        dialog.unreadCount <= 0 ||
        allowedSet.has(chatId) ||
        blockedSet.has(chatId) ||
        (dialog.entity as { bot?: boolean } | undefined)?.bot
      ) {
        continue;
      }

      guestCatchups += 1;
      try {
        const recent = await client.getMessages(dialog.inputEntity ?? chatId, {
          limit: Math.min(dialog.unreadCount + 2, 10),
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
    await log(
      "run_end",
      `run=${runId} durationMs=${Date.now() - startedAt} personal=${Boolean(personalClient)}`,
    ).catch(() => {});
  }
}
