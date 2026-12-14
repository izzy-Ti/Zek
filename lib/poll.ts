import { randomUUID } from "node:crypto";
import type { Api, TelegramClient } from "telegram";
import { NewMessage, type NewMessageEvent } from "telegram/events";
import { log } from "./db";
import { getPollConfig, type PollConfig } from "./env";
import {
  closeTelegramClient,
  createTelegramClient,
  resolveSessionString,
} from "./telegram";

export type PollMessageHandler = (message: Api.Message) => Promise<void> | void;

const CATCHUP_LIMIT_PER_CHAT = 20;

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
  let handlerAttached = false;
  const pendingHandlers = new Set<Promise<void>>();
  const eventBuilder = new NewMessage({});

  const dispatchMessage = async (message: Api.Message) => {
    if (!onMessage) {
      return;
    }
    await onMessage(message);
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
    const sessionString = await resolveSessionString();
    client = createTelegramClient(sessionString);
    await client.connect();

    if (!(await client.checkAuthorization())) {
      throw new Error("Telegram session is not authorized. Run npm run tg:login again.");
    }

    // Initialize self peer and populate dialog entity cache for numeric chat IDs.
    await client.getMe();
    const dialogs = await client.getDialogs({ limit: 100 });
    const dialogById = new Map(
      dialogs
        .filter((dialog) => dialog.id !== undefined)
        .map((dialog) => [dialog.id!.toString(), dialog.inputEntity]),
    );

    // Attach live listener before catch-up so boundary messages aren't missed;
    // processed-table deduplication in Task 5 prevents double handling.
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
    if (client) {
      await closeTelegramClient(client);
    }
    await log(
      "run_end",
      `run=${runId} durationMs=${Date.now() - startedAt}`,
    ).catch(() => {});
  }
}
