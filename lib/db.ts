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

export type PendingActionStatus =
  | "pending"
  | "sending"
  | "sent"
  | "cancelled"
  | "expired";

export type PendingAction<TPayload = Record<string, unknown>> = {
  id: number;
  type: string;
  payload: TPayload;
  status: PendingActionStatus;
  created_at: Date;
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
 * Atomically inserts a kv entry only if absent. Returns true if newly inserted.
 */
export async function setKVIfMissing(key: string, value: string): Promise<boolean> {
  const sql = getSql();
  const rows = await sql`
    INSERT INTO kv (key, value, updated_at)
    VALUES (${key}, ${value}, NOW())
    ON CONFLICT (key) DO NOTHING
    RETURNING key
  `;
  return rows.length > 0;
}

/**
 * Atomically transitions an existing kv key from fromValue to toValue.
 */
export async function transitionKV(
  key: string,
  fromValue: string,
  toValue: string,
): Promise<boolean> {
  const sql = getSql();
  const rows = await sql`
    UPDATE kv
    SET value = ${toValue}, updated_at = NOW()
    WHERE key = ${key}
      AND value = ${fromValue}
    RETURNING key
  `;
  return rows.length > 0;
}

/**
 * Deletes a key from the kv table.
 */
export async function deleteKV(key: string): Promise<void> {
  const sql = getSql();
  await sql`DELETE FROM kv WHERE key = ${key}`;
}

/**
 * Lists kv rows matching a key prefix, ordered by most recently updated first.
 */
export async function getKVByPrefix(
  prefix: string,
  limit = 100,
): Promise<Array<{ key: string; value: string }>> {
  const sql = getSql();
  const rows = await sql`
    SELECT key, value
    FROM kv
    WHERE key LIKE ${`${prefix}%`}
    ORDER BY updated_at DESC
    LIMIT ${limit}
  `;
  return rows.map((row) => ({
    key: String(row.key),
    value: String(row.value),
  }));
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
export const GUEST_OVERRIDE_KV_KEY = "guest_override";
export const AWAY_OVERRIDE_KV_KEY = "away_override";
export const LAST_OWNER_ACTIVITY_KV_KEY = "last_owner_activity";
export const RUN_LOCK_KV_KEY = "run_lock";

export type RunLockAcquireResult =
  | { acquired: true }
  | { acquired: false; activeRunId?: string; expiresAt?: number };

/**
 * Atomically acquires the global poll run_lock if absent or expired.
 * Prevents multiple concurrent /api/poll invocations from connecting with the same Telegram session.
 */
export async function acquireRunLock(
  runId: string,
  ttlSeconds: number,
): Promise<RunLockAcquireResult> {
  const sql = getSql();
  const clampedTtlMs = Math.max(30, Math.ceil(ttlSeconds)) * 1000;
  const nowMs = Date.now();
  const nextValue = JSON.stringify({
    runId,
    expiresAt: nowMs + clampedTtlMs,
  });

  const rows = await sql`
    INSERT INTO kv (key, value, updated_at)
    VALUES (${RUN_LOCK_KV_KEY}, ${nextValue}, NOW())
    ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value, updated_at = NOW()
    WHERE CASE
      WHEN kv.value ~ '^\\s*\\{.*"expiresAt"\\s*:\\s*\\d+'
      THEN COALESCE((kv.value::jsonb->>'expiresAt')::bigint, 0) <= ${nowMs}
      ELSE TRUE
    END
    RETURNING key
  `;

  if (rows.length > 0) {
    return { acquired: true };
  }

  const current = await getKV(RUN_LOCK_KV_KEY);
  try {
    const parsed = current ? (JSON.parse(current) as Record<string, unknown>) : {};
    return {
      acquired: false,
      activeRunId: typeof parsed.runId === "string" ? parsed.runId : undefined,
      expiresAt: typeof parsed.expiresAt === "number" ? parsed.expiresAt : undefined,
    };
  } catch {
    return { acquired: false };
  }
}

/**
 * Renews run_lock TTL only while still owned by runId.
 * Returns true if renewed, false if ownership was lost or the lock expired/changed.
 */
export async function renewRunLock(
  runId: string,
  ttlSeconds: number,
): Promise<boolean> {
  const sql = getSql();
  const clampedTtlMs = Math.max(30, Math.ceil(ttlSeconds)) * 1000;
  const nextValue = JSON.stringify({
    runId,
    expiresAt: Date.now() + clampedTtlMs,
  });

  const rows = await sql`
    UPDATE kv
    SET value = ${nextValue}, updated_at = NOW()
    WHERE key = ${RUN_LOCK_KV_KEY}
      AND CASE
        WHEN kv.value ~ '^\\s*\\{'
        THEN kv.value::jsonb->>'runId' = ${runId}
        ELSE FALSE
      END
    RETURNING key
  `;
  return rows.length > 0;
}

/**
 * Releases run_lock only when still owned by runId so stale handlers cannot clear newer locks.
 */
export async function releaseRunLock(runId: string): Promise<void> {
  const sql = getSql();
  await sql`
    DELETE FROM kv
    WHERE key = ${RUN_LOCK_KV_KEY}
      AND CASE
        WHEN kv.value ~ '^\\s*\\{'
        THEN kv.value::jsonb->>'runId' = ${runId}
        ELSE kv.value = ${runId}
      END
  `;
}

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
 * Returns true if a log entry matching kind + detail prefix exists in the trailing N seconds.
 */
export async function hasLogSince(
  kind: string,
  detailPrefix: string,
  seconds: number,
): Promise<boolean> {
  const sql = getSql();
  const rows = await sql`
    SELECT 1
    FROM logs
    WHERE kind = ${kind}
      AND detail LIKE ${`${detailPrefix}%`}
      AND time >= NOW() - (${seconds} * INTERVAL '1 second')
    LIMIT 1
  `;
  return rows.length > 0;
}

/**
 * Counts guest messages from a given user within the trailing 1 hour.
 */
export async function countGuestMessagesLastHour(userId: string): Promise<number> {
  const sql = getSql();
  const rows = await sql`
    SELECT COUNT(*)::int AS count
    FROM guest_log
    WHERE user_id = ${userId}
      AND created_at >= NOW() - INTERVAL '1 hour'
  `;
  return Number(rows[0]?.count ?? 0);
}

/**
 * Records a guest interaction for hourly per-user rate limiting.
 */
export async function recordGuestMessage(userId: string): Promise<void> {
  const sql = getSql();
  await sql`
    INSERT INTO guest_log (user_id)
    VALUES (${userId})
  `;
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
 * Inserts a new pending approval action and returns the saved row.
 */
export async function createPendingAction<TPayload>(
  type: string,
  payload: TPayload,
): Promise<PendingAction<TPayload>> {
  const sql = getSql();
  const serialized = JSON.stringify(payload);
  const rows = await sql`
    INSERT INTO pending_actions (type, payload, status)
    VALUES (${type}, ${serialized}::jsonb, 'pending')
    RETURNING id, type, payload, status, created_at
  `;

  const row = rows[0];
  return mapPendingActionRow<TPayload>(row);
}

function mapPendingActionRow<TPayload>(
  row: Record<string, unknown>,
): PendingAction<TPayload> {
  const parsedPayload =
    typeof row.payload === "string"
      ? (JSON.parse(row.payload) as TPayload)
      : (row.payload as TPayload);
  return {
    id: Number(row.id),
    type: String(row.type),
    payload: parsedPayload,
    status: String(row.status) as PendingActionStatus,
    created_at: new Date(String(row.created_at)),
  };
}

/**
 * Marks pending actions older than ttlMinutes as expired and returns how many rows expired.
 */
export async function expireStalePendingActions(
  type: string,
  ttlMinutes: number,
): Promise<number> {
  const sql = getSql();
  const rows = await sql`
    UPDATE pending_actions
    SET status = 'expired'
    WHERE type = ${type}
      AND status = 'pending'
      AND created_at < NOW() - (${ttlMinutes} * INTERVAL '1 minute')
    RETURNING id
  `;
  return rows.length;
}

/**
 * Loads the latest pending action of a given type within ttlMinutes (expiring older ones first).
 */
export async function getLatestPendingAction<TPayload>(
  type: string,
  ttlMinutes: number,
): Promise<PendingAction<TPayload> | null> {
  await expireStalePendingActions(type, ttlMinutes);
  const sql = getSql();
  const rows = await sql`
    SELECT id, type, payload, status, created_at
    FROM pending_actions
    WHERE type = ${type}
      AND status = 'pending'
      AND created_at >= NOW() - (${ttlMinutes} * INTERVAL '1 minute')
    ORDER BY id DESC
    LIMIT 1
  `;
  if (rows.length === 0) {
    return null;
  }
  return mapPendingActionRow<TPayload>(rows[0]);
}

/**
 * Loads a specific pending action by ID if still pending and within ttlMinutes.
 */
export async function getPendingActionById<TPayload>(
  id: number,
  type: string,
  ttlMinutes: number,
): Promise<PendingAction<TPayload> | null> {
  await expireStalePendingActions(type, ttlMinutes);
  const sql = getSql();
  const rows = await sql`
    SELECT id, type, payload, status, created_at
    FROM pending_actions
    WHERE id = ${id}
      AND type = ${type}
      AND status = 'pending'
      AND created_at >= NOW() - (${ttlMinutes} * INTERVAL '1 minute')
    LIMIT 1
  `;
  if (rows.length === 0) {
    return null;
  }
  return mapPendingActionRow<TPayload>(rows[0]);
}

/**
 * Atomically claims a pending action (setting status to 'sending') only if still pending and not expired.
 */
export async function claimPendingAction(
  id: number,
  type: string,
  ttlMinutes: number,
): Promise<boolean> {
  const sql = getSql();
  const rows = await sql`
    UPDATE pending_actions
    SET status = 'sending'
    WHERE id = ${id}
      AND type = ${type}
      AND status = 'pending'
      AND created_at >= NOW() - (${ttlMinutes} * INTERVAL '1 minute')
    RETURNING id
  `;
  return rows.length > 0;
}

/**
 * Updates the status of a pending_actions row.
 */
export async function updatePendingActionStatus(
  id: number,
  status: PendingActionStatus,
): Promise<void> {
  const sql = getSql();
  await sql`
    UPDATE pending_actions
    SET status = ${status}
    WHERE id = ${id}
  `;
}

/**
 * Cancels a pending action by ID if currently pending, returning true when updated.
 */
export async function cancelPendingAction(id: number): Promise<boolean> {
  const sql = getSql();
  const rows = await sql`
    UPDATE pending_actions
    SET status = 'cancelled'
    WHERE id = ${id}
      AND status = 'pending'
    RETURNING id
  `;
  return rows.length > 0;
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
