import { randomUUID } from "node:crypto";
import type { Api, TelegramClient } from "telegram";
import type { EntityLike } from "telegram/define";
import { NewMessage, type NewMessageEvent } from "telegram/events";
import { acquireRunLock, log, releaseRunLock, renewRunLock } from "./db";
import {
  ALWAYS_BLOCKED_CHAT_ID,
  getPollConfig,
  type PollConfig,
} from "./env";
import {
  AGENT_AUTH_PAUSED_KV_KEY,
  SESSION_KV_KEY,
  TelegramFatalAuthError,
  closeTelegramClient,
  extractTelegramAuthErrorCode,
  getAgentAuthPausedState,
  getAgentClient,
  getPersonalClient,
  markAuthPaused,
  resolveSessionString,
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

export type WorkerStatus =
  | "starting"
  | "waiting_lock"
  | "auth_paused"
  | "running"
  | "reconnecting"
  | "stopped";

const CATCHUP_LIMIT_PER_CHAT = 20;
const GUEST_CATCHUP_MAX_DIALOGS = 10;
const GUEST_CATCHUP_MAX_AGE_SECONDS = 2 * 60 * 60;

const WORKER_LOCK_TTL_SECONDS = 180;
const WORKER_LOCK_RENEW_INTERVAL_MS = 45_000;
const WORKER_LOCK_GRACE_MS = 120_000;
const WORKER_AUTH_PAUSED_CHECK_MS = 60_000;
const WORKER_LOCK_WAIT_MS = 15_000;
const WORKER_MIN_BACKOFF_MS = 10_000;
const WORKER_MAX_BACKOFF_MS = 300_000;
const HANDLER_DRAIN_TIMEOUT_MS = 10_000;

function formatError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

function sleepAbortable(
  ms: number,
  signals: Array<AbortSignal | undefined>,
): Promise<boolean> {
  const activeSignals = signals.filter((s): s is AbortSignal => Boolean(s));
  if (activeSignals.some((s) => s.aborted)) {
    return Promise.resolve(true);
  }
  if (ms <= 0) {
    return Promise.resolve(false);
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (aborted: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      for (const s of activeSignals) {
        s.removeEventListener("abort", onAbort);
      }
      resolve(aborted);
    };
    const onAbort = () => finish(true);
    const timer = setTimeout(() => finish(false), ms);
    for (const s of activeSignals) {
      s.addEventListener("abort", onAbort, { once: true });
    }
  });
}

async function waitForPendingHandlers(
  pendingHandlers: Set<Promise<void>>,
  timeoutMs = HANDLER_DRAIN_TIMEOUT_MS,
): Promise<void> {
  if (pendingHandlers.size === 0) {
    return;
  }
  await Promise.race([
    Promise.allSettled(pendingHandlers),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

function createMessageContext(params: {
  client: TelegramClient;
  personalClient: ReadOnlyPersonalClient | null;
  getDialogById: () => Map<string, EntityLike>;
  getOwnerNotifyPeer: () => EntityLike | undefined;
  config: PollConfig;
}): PollMessageContext {
  const { client, personalClient, getDialogById, getOwnerNotifyPeer, config } =
    params;

  const notifyOwner = async (noteText: string): Promise<void> => {
    const ownerNotifyPeer = getOwnerNotifyPeer();
    if (!ownerNotifyPeer) {
      return;
    }
    await client.sendMessage(ownerNotifyPeer, {
      message: formatTelegramHtml(noteText),
      parseMode: "html",
      linkPreview: false,
    });
  };

  const forwardGuestToOwner = async (
    forwardParams: GuestForwardToOwnerParams,
  ): Promise<number[]> => {
    const ownerNotifyPeer = getOwnerNotifyPeer();
    if (!ownerNotifyPeer) {
      throw new Error("Owner chat target is not available.");
    }
    const dialogById = getDialogById();
    return sendGuestForwardToOwnerViaClient(client, ownerNotifyPeer, {
      ...forwardParams,
      fromPeer:
        dialogById.get(forwardParams.chatId) ??
        forwardParams.message.inputChat ??
        forwardParams.chatId,
    });
  };

  const sendToGuest = async (guestParams: ForwardToGuestParams): Promise<void> => {
    const dialogById = getDialogById();
    const target = dialogById.get(guestParams.guestId) ?? guestParams.guestId;
    await sendOwnerMessageToGuestViaClient(client, target, {
      ...guestParams,
      fallbackFromPeer: dialogById.get(guestParams.fromChatId ?? ""),
    });
  };

  const postToChannel: ChannelPostSender = async ({ channelId, text }) => {
    const dialogById = getDialogById();
    const target = dialogById.get(channelId) ?? channelId;
    return sendChannelPostViaClient(client, channelId, target, text);
  };

  const ringOwner = async (): Promise<void> => {
    const ownerNotifyPeer = getOwnerNotifyPeer();
    if (!ownerNotifyPeer) {
      throw new Error("Owner target is not available to ring.");
    }
    const seconds =
      (config as { URGENT_CALL_RING_SECONDS?: number }).URGENT_CALL_RING_SECONDS ?? 8;
    await ringUserViaTelegramClient(client, ownerNotifyPeer, seconds);
  };

  return {
    personalClient,
    notifyOwner,
    forwardGuestToOwner,
    sendToGuest,
    postToChannel,
    ringOwner,
  };
}

type AgentDialogSnapshot = {
  dialogs: Awaited<ReturnType<TelegramClient["getDialogs"]>>;
  dialogById: Map<string, EntityLike>;
  ownerNotifyPeer: EntityLike | undefined;
};

async function refreshAgentDialogs(
  client: TelegramClient,
  config: PollConfig,
): Promise<AgentDialogSnapshot> {
  const dialogs = await client.getDialogs({ limit: 200 });
  const dialogById = new Map<string, EntityLike>(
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
  const ownerNotifyPeer = configuredOwnerId
    ? (dialogById.get(configuredOwnerId) ?? configuredOwnerId)
    : undefined;

  return { dialogs, dialogById, ownerNotifyPeer };
}

async function runAgentCatchUp(params: {
  client: TelegramClient;
  snapshot: AgentDialogSnapshot;
  config: PollConfig;
  runId: string;
  dispatchMessage: (message: Api.Message) => Promise<void>;
  onFatalAuthError: (code: string, err: unknown) => Promise<void>;
  abortSignals?: Array<AbortSignal | undefined>;
}): Promise<void> {
  const {
    client,
    snapshot,
    config,
    runId,
    dispatchMessage,
    onFatalAuthError,
    abortSignals = [],
  } = params;
  const isAborted = () => abortSignals.some((s) => s?.aborted);

  for (const chatId of config.ALLOWED_CHAT_IDS) {
    if (isAborted()) {
      return;
    }
    try {
      const target = snapshot.dialogById.get(chatId) ?? chatId;
      const recent = await client.getMessages(target, {
        limit: CATCHUP_LIMIT_PER_CHAT,
      });
      for (const msg of [...recent].reverse()) {
        if (isAborted()) {
          return;
        }
        if (msg) {
          await dispatchMessage(msg);
        }
      }
    } catch (err) {
      const fatalCode = extractTelegramAuthErrorCode(err);
      if (fatalCode) {
        await onFatalAuthError(fatalCode, err);
        return;
      }
      await log(
        "error",
        `run=${runId} catchup chat=${chatId}: ${formatError(err)}`,
      ).catch(() => {});
    }
  }

  // Catch up recent non-owner private user DMs (unread or active within 2 hours)
  const allowedSet = new Set(config.ALLOWED_CHAT_IDS);
  const blockedSet = new Set([ALWAYS_BLOCKED_CHAT_ID, ...config.BLOCKED_CHAT_IDS]);
  const nowSeconds = Math.floor(Date.now() / 1000);
  let guestCatchups = 0;

  for (const dialog of snapshot.dialogs) {
    if (isAborted() || guestCatchups >= GUEST_CATCHUP_MAX_DIALOGS) {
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
        if (isAborted()) {
          return;
        }
        if (
          msg &&
          typeof msg.date === "number" &&
          nowSeconds - msg.date <= GUEST_CATCHUP_MAX_AGE_SECONDS
        ) {
          await dispatchMessage(msg);
        }
      }
    } catch (err) {
      const fatalCode = extractTelegramAuthErrorCode(err);
      if (fatalCode) {
        await onFatalAuthError(fatalCode, err);
        return;
      }
      await log(
        "error",
        `run=${runId} guest_catchup chat=${chatId}: ${formatError(err)}`,
      ).catch(() => {});
    }
  }
}

/**
 * Runs one wake-up poll cycle: checks ENABLE_POLLING & auth pause circuit breaker,
 * acquires run_lock so only one Telegram session runs at a time, connects GramJS,
 * catches up allowed chats, listens live for RUN_SECONDS, and disconnects cleanly in try/finally.
 */
export async function runPollCycle(
  config: PollConfig = getPollConfig(),
  onMessage?: PollMessageHandler,
): Promise<{ runId: string; durationMs: number; skipped?: boolean; reason?: string }> {
  const startedAt = Date.now();
  const runId = randomUUID().slice(0, 8);

  if (config.ENABLE_POLLING === false) {
    return {
      runId,
      durationMs: Date.now() - startedAt,
      skipped: true,
      reason: "polling_disabled",
    };
  }

  const pausedState = await getAgentAuthPausedState(config.TG_SESSION).catch(
    () => null,
  );
  if (pausedState) {
    return {
      runId,
      durationMs: Date.now() - startedAt,
      skipped: true,
      reason: "auth_paused",
    };
  }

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
      reason: "locked",
    };
  }

  await log("run_start", `run=${runId} runSeconds=${config.RUN_SECONDS}`);

  let client: TelegramClient | undefined;
  let personalClient: ReadOnlyPersonalClient | null = null;
  let snapshot: AgentDialogSnapshot = {
    dialogs: [],
    dialogById: new Map<string, EntityLike>(),
    ownerNotifyPeer: undefined,
  };
  let handlerAttached = false;
  let fatalAuthTriggered = false;
  const authPausedAbort = new AbortController();
  const pendingHandlers = new Set<Promise<void>>();
  const eventBuilder = new NewMessage({});

  const onFatalAuthError = async (code: string, err: unknown) => {
    if (fatalAuthTriggered) {
      return;
    }
    fatalAuthTriggered = true;
    const sessionString = await resolveSessionString().catch(() => config.TG_SESSION);
    if (sessionString) {
      await markAuthPaused({
        pauseKey: AGENT_AUTH_PAUSED_KV_KEY,
        sessionKey: SESSION_KV_KEY,
        sessionString,
        code,
        detail: formatError(err),
        webhookUrl: config.URGENT_WEBHOOK_URL,
      });
    }
    authPausedAbort.abort();
  };

  let dispatchMessage: (message: Api.Message) => Promise<void> = async () => {};

  const onNewMessage = (event: NewMessageEvent) => {
    const task = Promise.resolve()
      .then(() => dispatchMessage(event.message))
      .catch(async (err) => {
        const fatalCode = extractTelegramAuthErrorCode(err);
        if (fatalCode) {
          await onFatalAuthError(fatalCode, err);
          return;
        }
        await log("error", `run=${runId} handler: ${formatError(err)}`).catch(
          () => {},
        );
      })
      .finally(() => {
        pendingHandlers.delete(task);
      });
    pendingHandlers.add(task);
  };

  try {
    const [agentSettled, personalSettled] = await Promise.allSettled([
      getAgentClient(undefined, { webhookUrl: config.URGENT_WEBHOOK_URL }),
      config.ENABLE_PERSONAL
        ? getPersonalClient(config, undefined, {
            webhookUrl: config.URGENT_WEBHOOK_URL,
          })
        : Promise.resolve(null),
    ]);

    if (personalSettled.status === "fulfilled") {
      personalClient = personalSettled.value;
    } else if (!(personalSettled.reason instanceof TelegramFatalAuthError && personalSettled.reason.alreadyPaused)) {
      await log(
        "error",
        `run=${runId} personal_client: ${formatError(personalSettled.reason)}`,
      ).catch(() => {});
    }

    if (agentSettled.status === "rejected") {
      if (agentSettled.reason instanceof TelegramFatalAuthError) {
        fatalAuthTriggered = true;
        return {
          runId,
          durationMs: Date.now() - startedAt,
          skipped: true,
          reason: "auth_paused",
        };
      }
      throw agentSettled.reason;
    }
    client = agentSettled.value;

    const messageContext = createMessageContext({
      client,
      personalClient,
      getDialogById: () => snapshot.dialogById,
      getOwnerNotifyPeer: () => snapshot.ownerNotifyPeer,
      config,
    });
    dispatchMessage = async (message: Api.Message) => {
      if (!onMessage) {
        return;
      }
      await onMessage(message, messageContext);
    };

    snapshot = await refreshAgentDialogs(client, config);

    // Attach live listener before catch-up so boundary messages aren't missed;
    // processed-table deduplication prevents double handling.
    client.addEventHandler(onNewMessage, eventBuilder);
    handlerAttached = true;

    await runAgentCatchUp({
      client,
      snapshot,
      config,
      runId,
      dispatchMessage,
      onFatalAuthError,
      abortSignals: [authPausedAbort.signal],
    });

    const remainingMs = Math.max(
      0,
      startedAt + config.RUN_SECONDS * 1000 - Date.now(),
    );
    if (remainingMs > 0 && !authPausedAbort.signal.aborted) {
      await sleepAbortable(remainingMs, [authPausedAbort.signal]);
    }

    return {
      runId,
      durationMs: Date.now() - startedAt,
      ...(fatalAuthTriggered ? { skipped: true, reason: "auth_paused" } : {}),
    };
  } catch (err) {
    const fatalCode = extractTelegramAuthErrorCode(err);
    if (fatalCode) {
      await onFatalAuthError(fatalCode, err);
      return {
        runId,
        durationMs: Date.now() - startedAt,
        skipped: true,
        reason: "auth_paused",
      };
    }
    await log("error", `run=${runId}: ${formatError(err)}`).catch(() => {});
    throw err;
  } finally {
    if (client && handlerAttached) {
      client.removeEventHandler(onNewMessage, eventBuilder);
    }
    await waitForPendingHandlers(pendingHandlers);
    await Promise.allSettled([
      client ? closeTelegramClient(client) : Promise.resolve(),
      personalClient ? personalClient.disconnect() : Promise.resolve(),
    ]);
    await releaseRunLock(runId).catch(() => {});
    await log(
      "run_end",
      `run=${runId} durationMs=${Date.now() - startedAt} personal=${Boolean(personalClient)}${fatalAuthTriggered ? " authPaused=true" : ""}`,
    ).catch(() => {});
  }
}

/**
 * Runs Zek as a single persistent MTProto process (recommended for always-on VPS/container hosting).
 * Holds run_lock via heartbeat so serverless /api/poll cannot open a competing connection,
 * pauses idle without hammering Telegram on SESSION_REVOKED, and auto-resumes when a fresh session is saved.
 */
export async function runPersistentWorker(
  config: PollConfig = getPollConfig(),
  onMessage?: PollMessageHandler,
  options?: {
    signal?: AbortSignal;
    onStatusChange?: (status: WorkerStatus, runId: string) => void;
  },
): Promise<void> {
  const signal = options?.signal;
  const setStatus = (status: WorkerStatus, runId: string) => {
    options?.onStatusChange?.(status, runId);
  };

  let backoffMs = 0;

  while (!signal?.aborted) {
    const runId = `w-${randomUUID().slice(0, 6)}`;

    const pausedState = await getAgentAuthPausedState(config.TG_SESSION).catch(
      () => null,
    );
    if (pausedState) {
      setStatus("auth_paused", runId);
      console.warn(
        `[worker] Telegram session paused (${pausedState.code}). Waiting for a fresh session via \`npm run tg:login\`...`,
      );
      await sleepAbortable(WORKER_AUTH_PAUSED_CHECK_MS, [signal]);
      continue;
    }

    const lock = await acquireRunLock(runId, WORKER_LOCK_TTL_SECONDS).catch(
      (err) => {
        console.warn("[worker] Failed to acquire run_lock:", formatError(err));
        return null;
      },
    );
    if (!lock || !lock.acquired) {
      setStatus("waiting_lock", runId);
      if (lock && !lock.acquired) {
        console.log(
          `[worker] Waiting for active lock holder (${lock.activeRunId ?? "unknown"}) to finish...`,
        );
      }
      await sleepAbortable(WORKER_LOCK_WAIT_MS, [signal]);
      continue;
    }

    let client: TelegramClient | undefined;
    let personalClient: ReadOnlyPersonalClient | null = null;
    let snapshot: AgentDialogSnapshot = {
      dialogs: [],
      dialogById: new Map<string, EntityLike>(),
      ownerNotifyPeer: undefined,
    };
    let handlerAttached = false;
    let fatalAuthTriggered = false;
    let lastRenewOkAt = Date.now();
    const cycleAbort = new AbortController();
    const pendingHandlers = new Set<Promise<void>>();
    const eventBuilder = new NewMessage({});

    const onFatalAuthError = async (code: string, err: unknown) => {
      if (fatalAuthTriggered) {
        return;
      }
      fatalAuthTriggered = true;
      const sessionString = await resolveSessionString().catch(
        () => config.TG_SESSION,
      );
      if (sessionString) {
        await markAuthPaused({
          pauseKey: AGENT_AUTH_PAUSED_KV_KEY,
          sessionKey: SESSION_KV_KEY,
          sessionString,
          code,
          detail: formatError(err),
          webhookUrl: config.URGENT_WEBHOOK_URL,
        });
      }
      cycleAbort.abort();
    };

    const heartbeat = setInterval(() => {
      void renewRunLock(runId, WORKER_LOCK_TTL_SECONDS)
        .then((ok) => {
          if (ok) {
            lastRenewOkAt = Date.now();
          } else {
            console.warn(
              `[worker] run_lock ownership lost for ${runId}; disconnecting cleanly.`,
            );
            cycleAbort.abort();
          }
        })
        .catch((err) => {
          console.warn("[worker] run_lock renewal error:", formatError(err));
          if (Date.now() - lastRenewOkAt >= WORKER_LOCK_GRACE_MS) {
            console.warn(
              `[worker] run_lock unreachable for >${WORKER_LOCK_GRACE_MS / 1000}s; disconnecting cleanly.`,
            );
            cycleAbort.abort();
          }
        });
    }, WORKER_LOCK_RENEW_INTERVAL_MS);
    heartbeat.unref?.();

    let dispatchMessage: (message: Api.Message) => Promise<void> = async () => {};

    const onNewMessage = (event: NewMessageEvent) => {
      const task = Promise.resolve()
        .then(() => dispatchMessage(event.message))
        .catch(async (err) => {
          const fatalCode = extractTelegramAuthErrorCode(err);
          if (fatalCode) {
            await onFatalAuthError(fatalCode, err);
            return;
          }
          await log("error", `run=${runId} handler: ${formatError(err)}`).catch(
            () => {},
          );
        })
        .finally(() => {
          pendingHandlers.delete(task);
        });
      pendingHandlers.add(task);
    };

    try {
      setStatus("starting", runId);
      await log("worker_start", `run=${runId}`).catch(() => {});

      const [agentSettled, personalSettled] = await Promise.allSettled([
        getAgentClient(undefined, {
          connectionRetries: 10,
          retryDelay: 3000,
          autoReconnect: true,
          webhookUrl: config.URGENT_WEBHOOK_URL,
        }),
        config.ENABLE_PERSONAL
          ? getPersonalClient(config, undefined, {
              connectionRetries: 10,
              retryDelay: 3000,
              autoReconnect: true,
              webhookUrl: config.URGENT_WEBHOOK_URL,
            })
          : Promise.resolve(null),
      ]);

      if (personalSettled.status === "fulfilled") {
        personalClient = personalSettled.value;
      } else if (
        !(
          personalSettled.reason instanceof TelegramFatalAuthError &&
          personalSettled.reason.alreadyPaused
        )
      ) {
        await log(
          "error",
          `run=${runId} personal_client: ${formatError(personalSettled.reason)}`,
        ).catch(() => {});
      }

      if (agentSettled.status === "rejected") {
        if (agentSettled.reason instanceof TelegramFatalAuthError) {
          fatalAuthTriggered = true;
          setStatus("auth_paused", runId);
          continue;
        }
        throw agentSettled.reason;
      }
      client = agentSettled.value;

      const messageContext = createMessageContext({
        client,
        personalClient,
        getDialogById: () => snapshot.dialogById,
        getOwnerNotifyPeer: () => snapshot.ownerNotifyPeer,
        config,
      });
      dispatchMessage = async (message: Api.Message) => {
        if (!onMessage) {
          return;
        }
        await onMessage(message, messageContext);
      };

      snapshot = await refreshAgentDialogs(client, config);
      client.addEventHandler(onNewMessage, eventBuilder);
      handlerAttached = true;

      await runAgentCatchUp({
        client,
        snapshot,
        config,
        runId,
        dispatchMessage,
        onFatalAuthError,
        abortSignals: [signal, cycleAbort.signal],
      });

      if (!fatalAuthTriggered && !signal?.aborted && !cycleAbort.signal.aborted) {
        backoffMs = 0;
        setStatus("running", runId);
        console.log(
          `[worker] Connected and listening (run=${runId}, personal=${Boolean(personalClient)}, catchupInterval=${config.WORKER_CATCHUP_INTERVAL_SECONDS ?? 600}s).`,
        );
      }

      const catchupIntervalMs =
        Math.max(0, config.WORKER_CATCHUP_INTERVAL_SECONDS ?? 600) * 1000;

      while (!signal?.aborted && !cycleAbort.signal.aborted) {
        if (catchupIntervalMs <= 0) {
          await sleepAbortable(WORKER_LOCK_RENEW_INTERVAL_MS, [
            signal,
            cycleAbort.signal,
          ]);
          continue;
        }

        const aborted = await sleepAbortable(catchupIntervalMs, [
          signal,
          cycleAbort.signal,
        ]);
        if (aborted) {
          break;
        }

        try {
          snapshot = await refreshAgentDialogs(client, config);
          await runAgentCatchUp({
            client,
            snapshot,
            config,
            runId,
            dispatchMessage,
            onFatalAuthError,
            abortSignals: [signal, cycleAbort.signal],
          });
        } catch (err) {
          const fatalCode = extractTelegramAuthErrorCode(err);
          if (fatalCode) {
            await onFatalAuthError(fatalCode, err);
            break;
          }
          await log(
            "error",
            `run=${runId} periodic_catchup: ${formatError(err)}`,
          ).catch(() => {});
        }
      }
    } catch (err) {
      const fatalCode = extractTelegramAuthErrorCode(err);
      if (fatalCode) {
        await onFatalAuthError(fatalCode, err);
        setStatus("auth_paused", runId);
      } else {
        await log("error", `run=${runId} worker: ${formatError(err)}`).catch(
          () => {},
        );
        console.error(`[worker] Error (${runId}):`, formatError(err));
        backoffMs =
          backoffMs === 0
            ? WORKER_MIN_BACKOFF_MS
            : Math.min(backoffMs * 2, WORKER_MAX_BACKOFF_MS);
        setStatus("reconnecting", runId);
      }
    } finally {
      clearInterval(heartbeat);
      if (client && handlerAttached) {
        client.removeEventHandler(onNewMessage, eventBuilder);
      }
      await waitForPendingHandlers(pendingHandlers);
      await Promise.allSettled([
        client ? closeTelegramClient(client) : Promise.resolve(),
        personalClient ? personalClient.disconnect() : Promise.resolve(),
      ]);
      await releaseRunLock(runId).catch(() => {});
      await log(
        "worker_end",
        `run=${runId} personal=${Boolean(personalClient)}${fatalAuthTriggered ? " authPaused=true" : ""}`,
      ).catch(() => {});
    }

    if (!signal?.aborted && !fatalAuthTriggered && backoffMs > 0) {
      console.log(`[worker] Reconnecting in ${Math.round(backoffMs / 1000)}s...`);
      await sleepAbortable(backoffMs, [signal]);
    }
  }

  setStatus("stopped", "shutdown");
}
