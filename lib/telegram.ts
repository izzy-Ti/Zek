import { Logger, TelegramClient } from "telegram";
import { LogLevel } from "telegram/extensions/Logger";
import { StringSession } from "telegram/sessions";
import { getKV } from "./db";
import { getTelegramCredentials } from "./env";

export const SESSION_KV_KEY = "session";

/**
 * Resolves the saved GramJS session string, preferring the DB kv entry over TG_SESSION.
 */
export async function resolveSessionString(): Promise<string> {
  if (process.env.DATABASE_URL?.trim()) {
    const dbSession = (await getKV(SESSION_KV_KEY))?.trim();
    if (dbSession) {
      return dbSession;
    }
  }

  const envSession = process.env.TG_SESSION?.trim();
  if (envSession) {
    return envSession;
  }

  throw new Error(
    "No Telegram session found in database (kv key: session) or TG_SESSION. Run npm run tg:login first.",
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
