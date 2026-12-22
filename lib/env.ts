import { z } from "zod";

const emptyToUndefined = (value: unknown): unknown =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

const optionalString = () =>
  z.preprocess(emptyToUndefined, z.string().trim().optional());

const requiredString = (label: string) =>
  z.preprocess(
    emptyToUndefined,
    z.string({ error: `${label} is required` }).trim().min(1, `${label} is required`),
  );

const intWithDefault = (defaultValue: number, min = 1, max?: number) => {
  let schema = z.coerce.number().int().min(min);
  if (max !== undefined) {
    schema = schema.max(max);
  }
  return z.preprocess(emptyToUndefined, schema.default(defaultValue));
};

const positiveIntWithDefault = (defaultValue: number, max?: number) =>
  intWithDefault(defaultValue, 1, max);

const positiveNumberWithDefault = (defaultValue: number) =>
  z.preprocess(
    emptyToUndefined,
    z.coerce
      .number()
      .positive("Must be a positive number")
      .default(defaultValue),
  );

const booleanWithDefault = (defaultValue: boolean) =>
  z.preprocess((value) => {
    const cleaned = emptyToUndefined(value);
    if (cleaned === undefined) {
      return undefined;
    }
    if (typeof cleaned === "boolean") {
      return cleaned;
    }
    if (typeof cleaned === "string") {
      const normalized = cleaned.trim().toLowerCase();
      if (normalized === "true" || normalized === "1") {
        return true;
      }
      if (normalized === "false" || normalized === "0") {
        return false;
      }
    }
    return value;
  }, z.boolean({ error: "Expected boolean (true/false)" }).default(defaultValue));

export const databaseUrlSchema = z.preprocess(
  emptyToUndefined,
  z
    .string({ error: "DATABASE_URL is required" })
    .trim()
    .url("DATABASE_URL must be a valid URL")
    .refine(
      (url) => url.startsWith("postgres://") || url.startsWith("postgresql://"),
      "DATABASE_URL must be a Postgres connection string",
    ),
);

/**
 * Validates and returns only DATABASE_URL for standalone DB scripts/helpers.
 */
export function getDatabaseUrl(
  rawEnv: Record<string, string | undefined> = process.env,
): string {
  const result = databaseUrlSchema.safeParse(rawEnv.DATABASE_URL);
  if (!result.success) {
    const details = result.error.issues.map((issue) => issue.message).join("; ");
    throw new Error(`Invalid DATABASE_URL: ${details}`);
  }
  return result.data;
}

export const tgApiIdSchema = z.preprocess(
  emptyToUndefined,
  z.coerce
    .number({ error: "TG_API_ID must be a positive integer" })
    .int("TG_API_ID must be an integer")
    .positive("TG_API_ID must be a positive integer"),
);

export const tgApiHashSchema = requiredString("TG_API_HASH");

const telegramCredentialsSchema = z.object({
  TG_API_ID: tgApiIdSchema,
  TG_API_HASH: tgApiHashSchema,
});

export const DEFAULT_TG_DEVICE_MODEL = "Zek Desktop";
export const DEFAULT_TG_SYSTEM_VERSION = "Linux 6.1";
export const DEFAULT_TG_APP_VERSION = "1.0.0";
export const DEFAULT_TG_LANG_CODE = "en";
export const DEFAULT_TG_SYSTEM_LANG_CODE = "en-US";
export const DEFAULT_TG_FLOOD_SLEEP_THRESHOLD = 60;

export type TelegramClientMetadataOptions = Readonly<{
  deviceModel: string;
  systemVersion: string;
  appVersion: string;
  langCode: string;
  systemLangCode: string;
  floodSleepThreshold: number;
}>;

/**
 * Validates and returns TG_API_ID and TG_API_HASH for Telegram CLI/runtime helpers.
 */
export function getTelegramCredentials(
  rawEnv: Record<string, string | undefined> = process.env,
): { TG_API_ID: number; TG_API_HASH: string } {
  const result = telegramCredentialsSchema.safeParse({
    TG_API_ID: rawEnv.TG_API_ID,
    TG_API_HASH: rawEnv.TG_API_HASH,
  });
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid Telegram credentials: ${details}`);
  }
  return result.data;
}

/**
 * Returns optional separate API credentials for the personal account when both
 * TG_PERSONAL_API_ID and TG_PERSONAL_API_HASH are set; otherwise falls back to TG_API_ID/TG_API_HASH.
 */
export function getPersonalTelegramCredentials(
  rawEnv: Record<string, string | undefined> = process.env,
): { TG_API_ID: number; TG_API_HASH: string } {
  const hasPersonalId = rawEnv.TG_PERSONAL_API_ID?.trim();
  const hasPersonalHash = rawEnv.TG_PERSONAL_API_HASH?.trim();

  if (!hasPersonalId && !hasPersonalHash) {
    return getTelegramCredentials(rawEnv);
  }
  if (!hasPersonalId || !hasPersonalHash) {
    throw new Error(
      "Invalid personal Telegram credentials: set both TG_PERSONAL_API_ID and TG_PERSONAL_API_HASH, or leave both empty.",
    );
  }
  return getTelegramCredentials({
    TG_API_ID: hasPersonalId,
    TG_API_HASH: hasPersonalHash,
  });
}

/**
 * Returns stable, OS-independent GramJS InitConnection metadata so login and runtime
 * always present the exact same device fingerprint to Telegram.
 */
export function getTelegramClientOptions(
  rawEnv: Record<string, string | undefined> = process.env,
): TelegramClientMetadataOptions {
  const floodThresholdRaw = emptyToUndefined(rawEnv.TG_FLOOD_SLEEP_THRESHOLD);
  const floodParsed = z.coerce
    .number()
    .int()
    .min(0)
    .max(300)
    .default(DEFAULT_TG_FLOOD_SLEEP_THRESHOLD)
    .safeParse(floodThresholdRaw);

  if (!floodParsed.success) {
    throw new Error(
      "Invalid TG_FLOOD_SLEEP_THRESHOLD: expected an integer between 0 and 300",
    );
  }

  return Object.freeze({
    deviceModel: rawEnv.TG_DEVICE_MODEL?.trim() || DEFAULT_TG_DEVICE_MODEL,
    systemVersion: rawEnv.TG_SYSTEM_VERSION?.trim() || DEFAULT_TG_SYSTEM_VERSION,
    appVersion: rawEnv.TG_APP_VERSION?.trim() || DEFAULT_TG_APP_VERSION,
    langCode: rawEnv.TG_LANG_CODE?.trim() || DEFAULT_TG_LANG_CODE,
    systemLangCode: rawEnv.TG_SYSTEM_LANG_CODE?.trim() || DEFAULT_TG_SYSTEM_LANG_CODE,
    floodSleepThreshold: floodParsed.data,
  });
}

const tgSessionSchema = z.preprocess(emptyToUndefined, z.string().trim().default(""));

const chatIdArraySchema = z
  .string()
  .transform((raw) =>
    raw
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  )
  .pipe(
    z.array(
      z
        .string()
        .regex(/^-?\d+$/, "Each chat ID in ALLOWED_CHAT_IDS must be a numeric Telegram ID"),
    ),
  );

const optionalAllowedChatIdsSchema = z.preprocess(
  emptyToUndefined,
  chatIdArraySchema.default([]),
);

const optionalOwnerChannelIdsSchema = z.preprocess(
  emptyToUndefined,
  chatIdArraySchema.default([]),
);

const requiredAllowedChatIdsSchema = z.preprocess(
  emptyToUndefined,
  z
    .string({ error: "ALLOWED_CHAT_IDS is required" })
    .pipe(chatIdArraySchema)
    .refine(
      (ids) => ids.length > 0,
      "ALLOWED_CHAT_IDS must contain at least one chat ID",
    ),
);

const cronSecretSchema = requiredString("CRON_SECRET");
const runSecondsSchema = positiveIntWithDefault(270, 299);

export const ALWAYS_BLOCKED_CHAT_ID = "777000";

const blockedChatIdsSchema = z
  .preprocess(emptyToUndefined, chatIdArraySchema.optional())
  .transform((ids) => Array.from(new Set([ALWAYS_BLOCKED_CHAT_ID, ...(ids ?? [])])));

const googleOAuthCredentialsSchema = z.object({
  GOOGLE_CLIENT_ID: requiredString("GOOGLE_CLIENT_ID"),
  GOOGLE_CLIENT_SECRET: requiredString("GOOGLE_CLIENT_SECRET"),
});

/**
 * Validates and returns GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET for local Gmail OAuth setup.
 */
export function getGoogleOAuthCredentials(
  rawEnv: Record<string, string | undefined> = process.env,
): { GOOGLE_CLIENT_ID: string; GOOGLE_CLIENT_SECRET: string } {
  const result = googleOAuthCredentialsSchema.safeParse({
    GOOGLE_CLIENT_ID: rawEnv.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: rawEnv.GOOGLE_CLIENT_SECRET,
  });
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid Google OAuth credentials: ${details}`);
  }
  return result.data;
}

const optionalTgApiIdSchema = z.preprocess(
  emptyToUndefined,
  z.coerce
    .number({ error: "TG_PERSONAL_API_ID must be a positive integer" })
    .int("TG_PERSONAL_API_ID must be an integer")
    .positive("TG_PERSONAL_API_ID must be a positive integer")
    .optional(),
);

const pollEnvSchema = z.object({
  TG_API_ID: tgApiIdSchema,
  TG_API_HASH: tgApiHashSchema,
  TG_SESSION: tgSessionSchema,
  TG_PERSONAL_API_ID: optionalTgApiIdSchema,
  TG_PERSONAL_API_HASH: optionalString(),
  TG_DEVICE_MODEL: optionalString(),
  TG_SYSTEM_VERSION: optionalString(),
  TG_APP_VERSION: optionalString(),
  TG_LANG_CODE: optionalString(),
  TG_SYSTEM_LANG_CODE: optionalString(),
  TG_FLOOD_SLEEP_THRESHOLD: intWithDefault(DEFAULT_TG_FLOOD_SLEEP_THRESHOLD, 0, 300),
  ENABLE_POLLING: booleanWithDefault(true),
  WORKER_CATCHUP_INTERVAL_SECONDS: intWithDefault(600, 0, 86400),
  ENABLE_PERSONAL: booleanWithDefault(true),
  TG_PERSONAL_SESSION: tgSessionSchema,
  ALLOWED_CHAT_IDS: optionalAllowedChatIdsSchema,
  BLOCKED_CHAT_IDS: blockedChatIdsSchema,
  DATABASE_URL: databaseUrlSchema,
  CRON_SECRET: cronSecretSchema,
  RUN_SECONDS: runSecondsSchema,
  URGENT_WEBHOOK_URL: z.preprocess(
    emptyToUndefined,
    z.string().trim().url("URGENT_WEBHOOK_URL must be a valid URL").optional(),
  ),
});

export type PollConfig = Readonly<
  Omit<z.infer<typeof pollEnvSchema>, "ALLOWED_CHAT_IDS" | "BLOCKED_CHAT_IDS"> & {
    ALLOWED_CHAT_IDS: readonly string[];
    BLOCKED_CHAT_IDS: readonly string[];
  }
>;

/**
 * Validates and returns the environment subset required by GET /api/poll.
 */
export function getPollConfig(
  rawEnv: Record<string, string | undefined> = process.env,
): PollConfig {
  const result = pollEnvSchema.safeParse(rawEnv);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid poll environment variables:\n${details}`);
  }
  return Object.freeze({
    ...result.data,
    ALLOWED_CHAT_IDS: Object.freeze([...result.data.ALLOWED_CHAT_IDS]),
    BLOCKED_CHAT_IDS: Object.freeze([...result.data.BLOCKED_CHAT_IDS]),
  });
}

export const envSchema = z.object({
  TG_API_ID: tgApiIdSchema,
  TG_API_HASH: tgApiHashSchema,
  TG_SESSION: tgSessionSchema,
  TG_PERSONAL_API_ID: optionalTgApiIdSchema,
  TG_PERSONAL_API_HASH: optionalString(),
  TG_DEVICE_MODEL: optionalString(),
  TG_SYSTEM_VERSION: optionalString(),
  TG_APP_VERSION: optionalString(),
  TG_LANG_CODE: optionalString(),
  TG_SYSTEM_LANG_CODE: optionalString(),
  TG_FLOOD_SLEEP_THRESHOLD: intWithDefault(DEFAULT_TG_FLOOD_SLEEP_THRESHOLD, 0, 300),
  ENABLE_POLLING: booleanWithDefault(true),
  WORKER_CATCHUP_INTERVAL_SECONDS: intWithDefault(600, 0, 86400),
  OWNER_ID: z.preprocess(
    emptyToUndefined,
    z
      .string({ error: "OWNER_ID is required" })
      .trim()
      .regex(/^\d+$/, "OWNER_ID must be a numeric Telegram user ID"),
  ),
  ALLOWED_CHAT_IDS: requiredAllowedChatIdsSchema,
  OWNER_CHANNEL_IDS: optionalOwnerChannelIdsSchema,
  TRIGGER_WORD: z.preprocess(
    emptyToUndefined,
    z.string().trim().min(1).default("zek"),
  ),
  DATABASE_URL: databaseUrlSchema,
  GEMINI_API_KEY: requiredString("GEMINI_API_KEY"),
  GEMINI_MODEL: requiredString("GEMINI_MODEL"),
  CRON_SECRET: cronSecretSchema,
  RUN_SECONDS: runSecondsSchema,
  MAX_REPLIES_PER_MIN: positiveIntWithDefault(6),
  MAX_GEMINI_CALLS_PER_DAY: positiveIntWithDefault(300),
  SYSTEM_PROMPT: z.preprocess(emptyToUndefined, z.string().trim().optional()),
  SEARCH_PROVIDER: z.preprocess(
    (value) => {
      const cleaned = emptyToUndefined(value);
      return typeof cleaned === "string" ? cleaned.toLowerCase() : cleaned;
    },
    z.enum(["tavily", "exa"]).default("tavily"),
  ),
  TAVILY_API_KEY: z.preprocess(
    emptyToUndefined,
    z.string().trim().optional(),
  ),
  EXA_API_KEY: z.preprocess(
    emptyToUndefined,
    z.string().trim().optional(),
  ),
  ENABLE_SEARCH: booleanWithDefault(true),
  MAX_SEARCHES_PER_DAY: intWithDefault(30, 0),
  SEARCH_MAX_RESULTS: intWithDefault(5, 1, 20),
  ENABLE_MEDIA: booleanWithDefault(true),
  MAX_MEDIA_MB: positiveNumberWithDefault(10),
  VOICE_COMMANDS: booleanWithDefault(false),
  GOOGLE_CLIENT_ID: optionalString(),
  GOOGLE_CLIENT_SECRET: optionalString(),
  GOOGLE_REFRESH_TOKEN: optionalString(),
  GMAIL_ADDRESS: z.preprocess(
    emptyToUndefined,
    z.string().trim().email("GMAIL_ADDRESS must be a valid email").optional(),
  ),
  PENDING_TTL_MINUTES: positiveIntWithDefault(30),
  MAX_EMAILS_PER_DAY: intWithDefault(10, 0),
  ENABLE_PERSONAL: booleanWithDefault(true),
  TG_PERSONAL_SESSION: tgSessionSchema,
  BLOCKED_CHAT_IDS: blockedChatIdsSchema,
  MAX_READ_MESSAGES: positiveIntWithDefault(100, 500),
  SIGNATURE: z.preprocess(
    emptyToUndefined,
    z.string().trim().min(1).default("~From Zek"),
  ),
  GUEST_MODE: z.preprocess(
    (value) => {
      const cleaned = emptyToUndefined(value);
      return typeof cleaned === "string" ? cleaned.toLowerCase() : cleaned;
    },
    z.enum(["always", "away", "off"]).default("always"),
  ),
  GUEST_MAX_PER_HOUR: intWithDefault(5, 0),
  GUEST_MAX_PER_DAY: intWithDefault(100, 0),
  MAX_CHANNEL_POSTS_PER_DAY: intWithDefault(20, 0),
  ENABLE_URGENT_CALL: booleanWithDefault(true),
  URGENT_CALL_RING_SECONDS: positiveIntWithDefault(8, 20),
  URGENT_CALL_COOLDOWN_SECONDS: intWithDefault(60, 0),
  URGENT_WEBHOOK_URL: z.preprocess(
    emptyToUndefined,
    z.string().trim().url("URGENT_WEBHOOK_URL must be a valid URL").optional(),
  ),
  TWILIO_ACCOUNT_SID: optionalString(),
  TWILIO_AUTH_TOKEN: optionalString(),
  TWILIO_FROM_NUMBER: optionalString(),
  OWNER_PHONE_NUMBER: optionalString(),
});

export type EnvConfig = Readonly<
  Omit<
    z.infer<typeof envSchema>,
    "ALLOWED_CHAT_IDS" | "OWNER_CHANNEL_IDS" | "BLOCKED_CHAT_IDS"
  > & {
    ALLOWED_CHAT_IDS: readonly string[];
    OWNER_CHANNEL_IDS: readonly string[];
    BLOCKED_CHAT_IDS: readonly string[];
  }
>;

/**
 * Validates an environment dictionary against Section 4's Zod schema.
 */
export function parseEnv(rawEnv: Record<string, string | undefined> = process.env): EnvConfig {
  const result = envSchema.safeParse(rawEnv);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid environment variables:\n${details}`);
  }

  return Object.freeze({
    ...result.data,
    ALLOWED_CHAT_IDS: Object.freeze([...result.data.ALLOWED_CHAT_IDS]),
    OWNER_CHANNEL_IDS: Object.freeze([...result.data.OWNER_CHANNEL_IDS]),
    BLOCKED_CHAT_IDS: Object.freeze([...result.data.BLOCKED_CHAT_IDS]),
  });
}

let cachedEnv: EnvConfig | undefined;

/**
 * Returns the cached, Zod-validated configuration parsed from process.env.
 */
export function getEnv(): EnvConfig {
  if (!cachedEnv) {
    cachedEnv = parseEnv(process.env);
  }
  return cachedEnv;
}

/**
 * Lazily validated, read-only typed configuration backed by getEnv().
 */
export const env: EnvConfig = new Proxy({} as EnvConfig, {
  get(_target, prop) {
    return Reflect.get(getEnv(), prop);
  },
  has(_target, prop) {
    return prop in getEnv();
  },
  ownKeys() {
    return Reflect.ownKeys(getEnv());
  },
  getOwnPropertyDescriptor(_target, prop) {
    return Object.getOwnPropertyDescriptor(getEnv(), prop);
  },
});
