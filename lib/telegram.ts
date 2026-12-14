import { Logger, TelegramClient } from "telegram";
import type { Entity, EntityLike } from "telegram/define";
import { LogLevel } from "telegram/extensions/Logger";
import { StringSession } from "telegram/sessions";
import type { Api } from "telegram/tl";
import { getKV } from "./db";
import { getTelegramCredentials, type EnvConfig } from "./env";

export const SESSION_KV_KEY = "session";
export const PERSONAL_SESSION_KV_KEY = "personal_session";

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
 */
export function createTelegramClient(
  session: string | StringSession,
  logLevel: LogLevel = LogLevel.WARN,
): TelegramClient {
  const { TG_API_ID, TG_API_HASH } = getTelegramCredentials();
  const stringSession =
    typeof session === "string" ? new StringSession(session) : session;

  return new TelegramClient(stringSession, TG_API_ID, TG_API_HASH, {
    connectionRetries: 5,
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

async function connectAuthorizedClient(
  sessionString: string,
  unauthorizedMessage: string,
  logLevel: LogLevel = LogLevel.WARN,
): Promise<TelegramClient> {
  const client = createTelegramClient(sessionString, logLevel);
  try {
    await client.connect();
    if (!(await client.checkAuthorization())) {
      throw new Error(unauthorizedMessage);
    }
    await client.getMe();
    return client;
  } catch (err) {
    await closeTelegramClient(client);
    throw err;
  }
}

/**
 * Connects and returns Zek's primary authenticated agent TelegramClient.
 */
export async function getAgentClient(
  logLevel: LogLevel = LogLevel.WARN,
): Promise<TelegramClient> {
  const sessionString = await resolveSessionString();
  return connectAuthorizedClient(
    sessionString,
    "Telegram session is not authorized. Run npm run tg:login again.",
    logLevel,
  );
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
): ReadOnlyPersonalClient {
  return {
    async dialogs(limit = 50): Promise<PersonalDialogSummary[]> {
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
    },

    async messages(
      chatTarget: string | unknown,
      limit = 30,
    ): Promise<PersonalMessageRecord[]> {
      if (!chatTarget) {
        return [];
      }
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
    },

    async search(
      query: string,
      opts?: { chatTarget?: string | unknown; limit?: number },
    ): Promise<PersonalMessageRecord[]> {
      const trimmed = query.trim();
      if (!trimmed) {
        return [];
      }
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
  config?: Pick<EnvConfig, "ENABLE_PERSONAL" | "TG_PERSONAL_SESSION">,
  logLevel: LogLevel = LogLevel.WARN,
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

  const client = await connectAuthorizedClient(
    sessionString,
    "Personal Telegram session is not authorized. Run npm run tg:personal again.",
    logLevel,
  );

  return createReadOnlyPersonalClient(client);
}
