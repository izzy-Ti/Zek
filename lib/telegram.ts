import { createHash } from "node:crypto";
import { Logger, TelegramClient } from "telegram";
import type { Entity, EntityLike } from "telegram/define";
import { LogLevel } from "telegram/extensions/Logger";
import { StringSession } from "telegram/sessions";
import type { Api } from "telegram/tl";
import { deleteKV, getKV, log, setKV } from "./db";
import {
  getPersonalTelegramCredentials,
  getTelegramClientOptions,
  getTelegramCredentials,
  type EnvConfig,
} from "./env";

export const SESSION_KV_KEY = "session";
export const PERSONAL_SESSION_KV_KEY = "personal_session";
export const AGENT_AUTH_PAUSED_KV_KEY = "agent_auth_paused";
export const PERSONAL_AUTH_PAUSED_KV_KEY = "personal_auth_paused";

export const FATAL_TELEGRAM_AUTH_CODES = [
  "SESSION_REVOKED",
  "AUTH_KEY_UNREGISTERED",
  "AUTH_KEY_DUPLICATED",
  "AUTH_KEY_INVALID",
  "AUTH_KEY_PERM_EMPTY",
  "USER_DEACTIVATED",
  "USER_DEACTIVATED_BAN",
  "SESSION_EXPIRED",
] as const;

export type FatalTelegramAuthCode = (typeof FATAL_TELEGRAM_AUTH_CODES)[number];

export type AuthPausedRecord = {
  code: string;
  sessionHash: string;
  at: string;
  detail: string;
};

export type TelegramClientOverrides = {
  credentials?: { TG_API_ID: number; TG_API_HASH: string };
  connectionRetries?: number;
  retryDelay?: number;
  autoReconnect?: boolean;
  webhookUrl?: string;
};

/**
 * Typed error raised when Telegram permanently invalidates a session (e.g. SESSION_REVOKED)
 * or when the KV circuit breaker is actively paused for the current session hash.
 */
export class TelegramFatalAuthError extends Error {
  readonly code: string;
  readonly sessionKey: string;
  readonly detail: string;
  readonly alreadyPaused: boolean;

  constructor(params: {
    code: string;
    sessionKey: string;
    detail: string;
    alreadyPaused?: boolean;
  }) {
    super(
      params.alreadyPaused
        ? `Telegram session (${params.sessionKey}) is paused after ${params.code}. Run the login script to save a fresh session.`
        : `Telegram session (${params.sessionKey}) failed with ${params.code}: ${params.detail}`,
    );
    this.name = "TelegramFatalAuthError";
    this.code = params.code;
    this.sessionKey = params.sessionKey;
    this.detail = params.detail;
    this.alreadyPaused = Boolean(params.alreadyPaused);
  }
}

/**
 * Returns a short non-reversible SHA-256 fingerprint of a session string
 * so pause flags automatically clear when a new session is saved.
 */
export function hashSessionString(sessionString: string): string {
  return createHash("sha256")
    .update(sessionString.trim())
    .digest("hex")
    .slice(0, 16);
}

/**
 * Extracts a fatal Telegram auth RPC error code (e.g. SESSION_REVOKED), or null for transient errors.
 */
export function extractTelegramAuthErrorCode(err: unknown): string | null {
  if (err instanceof TelegramFatalAuthError) {
    return err.code;
  }

  const candidates: string[] = [];
  if (err && typeof err === "object") {
    const maybeErr = err as { errorMessage?: unknown; message?: unknown };
    if (typeof maybeErr.errorMessage === "string" && maybeErr.errorMessage.trim()) {
      candidates.push(maybeErr.errorMessage.trim().toUpperCase());
    }
    if (typeof maybeErr.message === "string" && maybeErr.message.trim()) {
      candidates.push(maybeErr.message.trim().toUpperCase());
    }
  } else if (typeof err === "string" && err.trim()) {
    candidates.push(err.trim().toUpperCase());
  }

  for (const text of candidates) {
    for (const code of FATAL_TELEGRAM_AUTH_CODES) {
      const pattern = new RegExp(`\\b${code}\\b`);
      if (pattern.test(text)) {
        return code;
      }
    }
  }
  return null;
}

/**
 * Reads the persisted auth pause record if it still matches sessionString.
 * Automatically clears stale pause entries when the session hash has changed.
 */
export async function getAuthPausedState(
  pauseKey: string,
  sessionString: string,
): Promise<AuthPausedRecord | null> {
  if (!process.env.DATABASE_URL?.trim()) {
    return null;
  }

  const raw = await getKV(pauseKey);
  if (!raw?.trim()) {
    return null;
  }

  const currentHash = hashSessionString(sessionString);
  try {
    const parsed = JSON.parse(raw) as Partial<AuthPausedRecord>;
    if (
      typeof parsed.sessionHash === "string" &&
      parsed.sessionHash === currentHash &&
      typeof parsed.code === "string" &&
      parsed.code.trim()
    ) {
      return {
        code: parsed.code.trim(),
        sessionHash: parsed.sessionHash,
        at: typeof parsed.at === "string" ? parsed.at : "",
        detail: typeof parsed.detail === "string" ? parsed.detail : "",
      };
    }
  } catch {
    // Malformed entry should be cleared rather than blocking startup forever
  }

  await deleteKV(pauseKey).catch(() => {});
  return null;
}

/**
 * Convenience check for whether Zek's current agent session is paused after a fatal auth error.
 */
export async function getAgentAuthPausedState(
  envAgentSession?: string,
): Promise<AuthPausedRecord | null> {
  const sessionString = await resolveSessionFromStore(
    SESSION_KV_KEY,
    envAgentSession ?? process.env.TG_SESSION,
  );
  if (!sessionString) {
    return null;
  }
  return getAuthPausedState(AGENT_AUTH_PAUSED_KV_KEY, sessionString);
}

/**
 * Clears a persisted auth pause record (used after saving a fresh login session).
 */
export async function clearAuthPaused(pauseKey: string): Promise<void> {
  if (!process.env.DATABASE_URL?.trim()) {
    return;
  }
  await deleteKV(pauseKey);
}

/**
 * Persists a fatal auth pause record in kv so runtime stops hammering Telegram,
 * logs the event once, and optionally sends a one-time webhook notification.
 */
export async function markAuthPaused(params: {
  pauseKey: string;
  sessionKey: string;
  sessionString: string;
  code: string;
  detail: string;
  webhookUrl?: string;
}): Promise<AuthPausedRecord> {
  const sessionHash = hashSessionString(params.sessionString);
  const existing = await getAuthPausedState(params.pauseKey, params.sessionString).catch(
    () => null,
  );
  const record: AuthPausedRecord = {
    code: params.code,
    sessionHash,
    at: new Date().toISOString(),
    detail: params.detail.slice(0, 300),
  };

  if (existing) {
    return existing;
  }

  if (process.env.DATABASE_URL?.trim()) {
    await setKV(params.pauseKey, JSON.stringify(record)).catch(() => {});
    await log(
      "auth_paused",
      `session=${params.sessionKey} code=${params.code} hash=${sessionHash}: ${record.detail}`,
    ).catch(() => {});
  }

  const webhookUrl = params.webhookUrl?.trim() || process.env.URGENT_WEBHOOK_URL?.trim();
  if (webhookUrl) {
    try {
      await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          event: "telegram_auth_paused",
          sessionKey: params.sessionKey,
          code: params.code,
          detail: record.detail,
          timestamp: record.at,
        }),
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      // Best-effort alert only; never mask the underlying Telegram auth error
    }
  }

  return record;
}

export type PersonalDialogSummary = {
  id: string;
  name: string;
  username: string;
  kind: "user" | "group" | "channel" | "chat";
  isUser: boolean;
  unreadCount: number;
  inputEntity: unknown;
};

export type PersonalMessageRecord = {
  id: number;
  chatId: string;
  chatTitle: string;
  senderId: string;
  senderName: string;
  out: boolean;
  date: number;
  text: string;
};

/**
 * Intentionally small read-only wrapper around the owner's personal Telegram account.
 * Exposes ONLY dialogs, messages, search, and disconnect — never marks messages as read.
 */
export type ReadOnlyPersonalClient = {
  dialogs: (limit?: number) => Promise<PersonalDialogSummary[]>;
  messages: (
    chatTarget: string | unknown,
    limit?: number,
  ) => Promise<PersonalMessageRecord[]>;
  search: (
    query: string,
    opts?: { chatTarget?: string | unknown; limit?: number },
  ) => Promise<PersonalMessageRecord[]>;
  disconnect: () => Promise<void>;
};

async function resolveSessionFromStore(
  kvKey: string,
  fallbackEnvValue?: string,
): Promise<string | null> {
  if (process.env.DATABASE_URL?.trim()) {
    const dbSession = (await getKV(kvKey))?.trim();
    if (dbSession) {
      return dbSession;
    }
  }

  const envSession = fallbackEnvValue?.trim();
  return envSession || null;
}

/**
 * Resolves Zek's own Telegram session string, preferring kv (session) over TG_SESSION.
 */
export async function resolveSessionString(): Promise<string> {
  const session = await resolveSessionFromStore(
    SESSION_KV_KEY,
    process.env.TG_SESSION,
  );
  if (session) {
    return session;
  }

  throw new Error(
    "No Telegram session found in database (kv key: session) or TG_SESSION. Run npm run tg:login first.",
  );
}

/**
 * Resolves the optional personal Telegram session string, preferring kv (personal_session)
 * over TG_PERSONAL_SESSION. Returns null if not configured.
 */
export async function resolvePersonalSessionString(
  envPersonalSession?: string,
): Promise<string | null> {
  return resolveSessionFromStore(
    PERSONAL_SESSION_KV_KEY,
    envPersonalSession ?? process.env.TG_PERSONAL_SESSION,
  );
}

/**
 * Creates a configured GramJS TelegramClient for the provided session string or StringSession.
 * Always passes stable, OS-independent device metadata so login and runtime share one fingerprint.
 */
export function createTelegramClient(
  session: string | StringSession,
  logLevel: LogLevel = LogLevel.WARN,
  overrides?: TelegramClientOverrides,
): TelegramClient {
  const { TG_API_ID, TG_API_HASH } =
    overrides?.credentials ?? getTelegramCredentials();
  const metadata = getTelegramClientOptions();
  const stringSession =
    typeof session === "string" ? new StringSession(session) : session;

  return new TelegramClient(stringSession, TG_API_ID, TG_API_HASH, {
    connectionRetries: overrides?.connectionRetries ?? 5,
    retryDelay: overrides?.retryDelay ?? 2000,
    autoReconnect: overrides?.autoReconnect ?? true,
    useWSS: false,
    floodSleepThreshold: metadata.floodSleepThreshold,
    deviceModel: metadata.deviceModel,
    systemVersion: metadata.systemVersion,
    appVersion: metadata.appVersion,
    langCode: metadata.langCode,
    systemLangCode: metadata.systemLangCode,
    baseLogger: new Logger(logLevel),
  });
}

/**
 * Disconnects and destroys a GramJS client, swallowing teardown errors.
 */
export async function closeTelegramClient(client: TelegramClient): Promise<void> {
  try {
    await client.destroy();
  } catch {
    try {
      await client.disconnect();
    } catch {
      // Ignore cleanup errors on teardown
    }
  }
}

async function connectAuthorizedClient(params: {
  sessionString: string;
  sessionKey: string;
  pauseKey: string;
  unauthorizedCommand: string;
  logLevel?: LogLevel;
  overrides?: TelegramClientOverrides;
}): Promise<TelegramClient> {
  const {
    sessionString,
    sessionKey,
    pauseKey,
    unauthorizedCommand,
    logLevel = LogLevel.WARN,
    overrides,
  } = params;

  const paused = await getAuthPausedState(pauseKey, sessionString);
  if (paused) {
    throw new TelegramFatalAuthError({
      code: paused.code,
      sessionKey,
      detail: `Paused at ${paused.at}. Run ${unauthorizedCommand} to resume.`,
      alreadyPaused: true,
    });
  }

  const client = createTelegramClient(sessionString, logLevel, overrides);
  try {
    await client.connect();
    // Call getMe() directly instead of checkAuthorization() so Telegram's exact RPC error code surfaces.
    await client.getMe();
    return client;
  } catch (err) {
    await closeTelegramClient(client);
    const fatalCode = extractTelegramAuthErrorCode(err);
    if (fatalCode) {
      const detail = err instanceof Error ? err.message : String(err);
      await markAuthPaused({
        pauseKey,
        sessionKey,
        sessionString,
        code: fatalCode,
        detail,
        webhookUrl: overrides?.webhookUrl,
      });
      throw new TelegramFatalAuthError({
        code: fatalCode,
        sessionKey,
        detail: `${detail}. Run ${unauthorizedCommand} to save a fresh session.`,
      });
    }
    throw err;
  }
}

/**
 * Connects and returns Zek's primary authenticated agent TelegramClient.
 */
export async function getAgentClient(
  logLevel: LogLevel = LogLevel.WARN,
  overrides?: TelegramClientOverrides,
): Promise<TelegramClient> {
  const sessionString = await resolveSessionString();
  return connectAuthorizedClient({
    sessionString,
    sessionKey: SESSION_KV_KEY,
    pauseKey: AGENT_AUTH_PAUSED_KV_KEY,
    unauthorizedCommand: "npm run tg:login",
    logLevel,
    overrides,
  });
}

function getEntityDisplayName(entity: Entity | undefined): string {
  if (!entity) {
    return "";
  }
  if ("title" in entity && typeof entity.title === "string" && entity.title.trim()) {
    return entity.title.trim();
  }
  const first =
    "firstName" in entity && typeof entity.firstName === "string"
      ? entity.firstName.trim()
      : "";
  const last =
    "lastName" in entity && typeof entity.lastName === "string"
      ? entity.lastName.trim()
      : "";
  const fullName = [first, last].filter(Boolean).join(" ").trim();
  if (fullName) {
    return fullName;
  }
  if ("username" in entity && typeof entity.username === "string" && entity.username) {
    return `@${entity.username}`;
  }
  return "";
}

function getEntityUsername(entity: Entity | undefined): string {
  if (entity && "username" in entity && typeof entity.username === "string") {
    return entity.username.trim();
  }
  return "";
}

function getDialogKind(dialog: {
  isUser: boolean;
  isGroup: boolean;
  isChannel: boolean;
}): "user" | "group" | "channel" | "chat" {
  if (dialog.isGroup) return "group";
  if (dialog.isChannel) return "channel";
  if (dialog.isUser) return "user";
  return "chat";
}

function mapApiMessage(
  msg: Api.Message,
  fallbackChatTitle = "",
): PersonalMessageRecord {
  const sender = msg.sender;
  const chat = msg.chat;
  const senderId = msg.senderId?.toString() ?? "";
  const senderName =
    (msg.out ? "Me" : getEntityDisplayName(sender)) || senderId || "Unknown";

  return {
    id: msg.id,
    chatId: msg.chatId?.toString() ?? "",
    chatTitle: getEntityDisplayName(chat) || fallbackChatTitle,
    senderId,
    senderName,
    out: Boolean(msg.out),
    date: typeof msg.date === "number" ? msg.date : 0,
    text: (msg.message ?? msg.text ?? "").trim(),
  };
}

/**
 * Wraps a connected personal TelegramClient in a strict read-only interface
 * (dialogs, messages, search, disconnect). Never exposes write or read-receipt methods.
 */
export function createReadOnlyPersonalClient(
  client: TelegramClient,
  onFatalAuthError?: (code: string, err: unknown) => Promise<void>,
): ReadOnlyPersonalClient {
  const guard = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      const fatalCode = extractTelegramAuthErrorCode(err);
      if (fatalCode && onFatalAuthError) {
        await onFatalAuthError(fatalCode, err).catch(() => {});
      }
      throw err;
    }
  };

  return {
    async dialogs(limit = 50): Promise<PersonalDialogSummary[]> {
      return guard(async () => {
        const clampedLimit = Math.min(Math.max(Math.trunc(limit || 50), 1), 200);
        const dialogs = await client.getDialogs({ limit: clampedLimit });
        const results: PersonalDialogSummary[] = [];

        for (const dialog of dialogs) {
          const id = dialog.id?.toString();
          if (!id) {
            continue;
          }
          const username = getEntityUsername(dialog.entity);
          const name =
            (dialog.title || dialog.name || getEntityDisplayName(dialog.entity) || "").trim() ||
            id;

          results.push({
            id,
            name,
            username,
            kind: getDialogKind(dialog),
            isUser: Boolean(dialog.isUser),
            unreadCount: dialog.unreadCount ?? 0,
            inputEntity: dialog.inputEntity,
          });
        }

        return results;
      });
    },

    async messages(
      chatTarget: string | unknown,
      limit = 30,
    ): Promise<PersonalMessageRecord[]> {
      if (!chatTarget) {
        return [];
      }
      return guard(async () => {
        const clampedLimit = Math.min(Math.max(Math.trunc(limit || 30), 1), 500);
        const list = await client.getMessages(chatTarget as EntityLike, {
          limit: clampedLimit,
        });

        const records: PersonalMessageRecord[] = [];
        for (const msg of list) {
          if (msg) {
            records.push(mapApiMessage(msg));
          }
        }
        return records;
      });
    },

    async search(
      query: string,
      opts?: { chatTarget?: string | unknown; limit?: number },
    ): Promise<PersonalMessageRecord[]> {
      const trimmed = query.trim();
      if (!trimmed) {
        return [];
      }
      return guard(async () => {
        const clampedLimit = Math.min(
          Math.max(Math.trunc(opts?.limit || 30), 1),
          500,
        );
        const list = await client.getMessages(
          opts?.chatTarget ? (opts.chatTarget as EntityLike) : undefined,
          {
            search: trimmed,
            limit: clampedLimit,
          },
        );

        const records: PersonalMessageRecord[] = [];
        for (const msg of list) {
          if (msg) {
            records.push(mapApiMessage(msg));
          }
        }
        return records;
      });
    },

    async disconnect(): Promise<void> {
      await closeTelegramClient(client);
    },
  };
}

/**
 * Connects the optional read-only personal account client when ENABLE_PERSONAL is true
 * and a personal session string is configured. Returns null otherwise.
 */
export async function getPersonalClient(
  config?: Pick<EnvConfig, "ENABLE_PERSONAL" | "TG_PERSONAL_SESSION"> & {
    TG_PERSONAL_API_ID?: number;
    TG_PERSONAL_API_HASH?: string;
    URGENT_WEBHOOK_URL?: string;
  },
  logLevel: LogLevel = LogLevel.WARN,
  overrides?: TelegramClientOverrides,
): Promise<ReadOnlyPersonalClient | null> {
  const enabled =
    config?.ENABLE_PERSONAL ??
    process.env.ENABLE_PERSONAL?.trim().toLowerCase() !== "false";

  if (!enabled) {
    return null;
  }

  const sessionString = await resolvePersonalSessionString(
    config?.TG_PERSONAL_SESSION,
  );
  if (!sessionString) {
    return null;
  }

  const personalCredentials =
    overrides?.credentials ??
    getPersonalTelegramCredentials({
      ...process.env,
      ...(config?.TG_PERSONAL_API_ID !== undefined
        ? { TG_PERSONAL_API_ID: String(config.TG_PERSONAL_API_ID) }
        : {}),
      ...(config?.TG_PERSONAL_API_HASH !== undefined
        ? { TG_PERSONAL_API_HASH: config.TG_PERSONAL_API_HASH }
        : {}),
    });

  const client = await connectAuthorizedClient({
    sessionString,
    sessionKey: PERSONAL_SESSION_KV_KEY,
    pauseKey: PERSONAL_AUTH_PAUSED_KV_KEY,
    unauthorizedCommand: "npm run tg:personal",
    logLevel,
    overrides: {
      ...overrides,
      credentials: personalCredentials,
      webhookUrl: overrides?.webhookUrl ?? config?.URGENT_WEBHOOK_URL,
    },
  });

  return createReadOnlyPersonalClient(client, async (code, err) => {
    const detail = err instanceof Error ? err.message : String(err);
    await markAuthPaused({
      pauseKey: PERSONAL_AUTH_PAUSED_KV_KEY,
      sessionKey: PERSONAL_SESSION_KV_KEY,
      sessionString,
      code,
      detail,
      webhookUrl: overrides?.webhookUrl ?? config?.URGENT_WEBHOOK_URL,
    });
  });
}
