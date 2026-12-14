import { neon, type NeonQueryFunction } from "@neondatabase/serverless";
import { getDatabaseUrl } from "./env";

export type MemoryItem = {
  id: number;
  text: string;
  created_at: Date;
};

export type LogEntry = {
  id: number;
  time: Date;
  kind: string;
  detail: string;
};

let cachedUrl: string | undefined;
let cachedSql: NeonQueryFunction<false, false> | undefined;

/**
 * Returns a cached Neon serverless SQL client configured from DATABASE_URL.
 */
export function getSql(): NeonQueryFunction<false, false> {
  const url = getDatabaseUrl();
  if (!cachedSql || cachedUrl !== url) {
    cachedUrl = url;
    cachedSql = neon(url);
  }
  return cachedSql;
}

/**
 * Reads a value from the kv table, returning null if missing.
 */
export async function getKV(key: string): Promise<string | null> {
  const sql = getSql();
  const rows = await sql`SELECT value FROM kv WHERE key = ${key} LIMIT 1`;
  if (rows.length === 0) {
    return null;
  }
  return String(rows[0].value);
}

/**
 * Inserts or updates a key/value entry in the kv table.
 */
export async function setKV(key: string, value: string): Promise<void> {
  const sql = getSql();
  await sql`
    INSERT INTO kv (key, value, updated_at)
    VALUES (${key}, ${value}, NOW())
    ON CONFLICT (key)
    DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
  `;
}

/**
 * Atomically records a message as processed.
 * Returns true if newly recorded, false if already processed.
 */
export async function markProcessed(
  chatId: string | number | bigint,
  messageId: string | number | bigint,
): Promise<boolean> {
  const sql = getSql();
  const normalizedChatId = String(chatId);
  const normalizedMessageId = String(messageId);

  const rows = await sql`
    INSERT INTO processed (chat_id, message_id)
    VALUES (${normalizedChatId}, ${normalizedMessageId})
    ON CONFLICT (chat_id, message_id) DO NOTHING
    RETURNING id
  `;

  return rows.length > 0;
}

/**
 * Persists a memory fact and returns the created record.
 */
export async function addMemory(text: string): Promise<MemoryItem> {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error("Memory text cannot be empty");
  }

  const sql = getSql();
  const rows = await sql`
    INSERT INTO memory (text)
    VALUES (${trimmed})
    RETURNING id, text, created_at
  `;

  const row = rows[0];
  return {
    id: Number(row.id),
    text: String(row.text),
    created_at: new Date(String(row.created_at)),
  };
}

/**
 * Lists all saved memories ordered by ascending ID.
 */
export async function listMemory(): Promise<MemoryItem[]> {
  const sql = getSql();
  const rows = await sql`
    SELECT id, text, created_at
    FROM memory
    ORDER BY id ASC
  `;

  return rows.map((row) => ({
    id: Number(row.id),
    text: String(row.text),
    created_at: new Date(String(row.created_at)),
  }));
}

/**
 * Deletes a saved memory by ID, returning true if a row was deleted.
 */
export async function deleteMemory(id: number): Promise<boolean> {
  const sql = getSql();
  const rows = await sql`
    DELETE FROM memory
    WHERE id = ${id}
    RETURNING id
  `;
  return rows.length > 0;
}

export const KILL_SWITCH_KV_KEY = "kill_switch";

/**
 * Returns true when the persisted kill switch is enabled.
 */
export async function isKillSwitchOn(): Promise<boolean> {
  const value = (await getKV(KILL_SWITCH_KV_KEY))?.trim().toLowerCase();
  return value === "on" || value === "true" || value === "1";
}

/**
 * Counts log entries of a given kind within the trailing N seconds.
 */
export async function countLogsSince(kind: string, seconds: number): Promise<number> {
  const sql = getSql();
  const rows = await sql`
    SELECT COUNT(*)::int AS count
    FROM logs
    WHERE kind = ${kind}
      AND time >= NOW() - (${seconds} * INTERVAL '1 second')
  `;
  return Number(rows[0]?.count ?? 0);
}

/**
 * Counts log entries of a given kind since UTC midnight today.
 */
export async function countLogsToday(kind: string): Promise<number> {
  const sql = getSql();
  const rows = await sql`
    SELECT COUNT(*)::int AS count
    FROM logs
    WHERE kind = ${kind}
      AND time >= (DATE_TRUNC('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
  `;
  return Number(rows[0]?.count ?? 0);
}

/**
 * Reads today's (UTC) counter value for a given kind.
 */
export async function getCounterToday(kind: string): Promise<number> {
  const sql = getSql();
  const rows = await sql`
    SELECT count
    FROM counters
    WHERE day = (NOW() AT TIME ZONE 'UTC')::date
      AND kind = ${kind}
    LIMIT 1
  `;
  return Number(rows[0]?.count ?? 0);
}

/**
 * Atomically increments today's (UTC) counter for a given kind and returns the new value.
 */
export async function incrementCounterToday(kind: string): Promise<number> {
  const sql = getSql();
  const rows = await sql`
    INSERT INTO counters (day, kind, count)
    VALUES ((NOW() AT TIME ZONE 'UTC')::date, ${kind}, 1)
    ON CONFLICT (day, kind)
    DO UPDATE SET count = counters.count + 1
    RETURNING count
  `;
  return Number(rows[0]?.count ?? 0);
}

/**
 * Appends an event entry to the logs table.
 */
export async function log(kind: string, detail?: unknown): Promise<void> {
  const sql = getSql();
  const serializedDetail =
    detail === undefined || detail === null
      ? ""
      : typeof detail === "string"
        ? detail
        : detail instanceof Error
          ? detail.stack || detail.message
          : JSON.stringify(detail);

  await sql`
    INSERT INTO logs (kind, detail)
    VALUES (${kind}, ${serializedDetail})
  `;
}
