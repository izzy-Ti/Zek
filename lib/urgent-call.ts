import { createHash, randomBytes, randomInt } from "node:crypto";
import { Api, type TelegramClient } from "telegram";
import type { EntityLike } from "telegram/define";
import { returnBigInt } from "telegram/Helpers";
import { getKV, log, setKV } from "./db";
import type { EnvConfig } from "./env";

export const LAST_URGENT_CALL_KV_KEY = "last_urgent_call_at";

const DH_BYTE_LENGTH = 256;

export type UrgentAlertPayload = {
  senderId: string;
  senderName: string;
  category: "urgent" | "client";
  summary: string;
  text: string;
};

export type UrgentAlertConfig = Pick<
  EnvConfig,
  | "OWNER_ID"
  | "ENABLE_URGENT_CALL"
  | "URGENT_CALL_RING_SECONDS"
  | "URGENT_CALL_COOLDOWN_SECONDS"
  | "URGENT_WEBHOOK_URL"
  | "TWILIO_ACCOUNT_SID"
  | "TWILIO_AUTH_TOKEN"
  | "TWILIO_FROM_NUMBER"
  | "OWNER_PHONE_NUMBER"
>;

function bytesToBigInt(buffer: Buffer): bigint {
  return BigInt(`0x${buffer.toString("hex") || "0"}`);
}

function bigIntToFixedBuffer(value: bigint, length = DH_BYTE_LENGTH): Buffer {
  const hex = value.toString(16).padStart(length * 2, "0");
  return Buffer.from(hex.slice(-length * 2), "hex");
}

const BIGINT_ZERO = BigInt(0);
const BIGINT_ONE = BigInt(1);
const BIGINT_TWO = BigInt(2);
const BIGINT_THREE = BigInt(3);

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  if (modulus === BIGINT_ONE) {
    return BIGINT_ZERO;
  }
  let result = BIGINT_ONE;
  let b = base % modulus;
  let e = exponent;
  while (e > BIGINT_ZERO) {
    if ((e & BIGINT_ONE) === BIGINT_ONE) {
      result = (result * b) % modulus;
    }
    e >>= BIGINT_ONE;
    b = (b * b) % modulus;
  }
  return result;
}

/**
 * Computes SHA-256(g^a mod p) for Telegram's E2EE VoIP RequestCall handshake.
 */
export function computeDhGaHash(
  pBuf: Buffer,
  gNum: number,
  dhRandomBuf?: Buffer,
): Buffer {
  const p = bytesToBigInt(pBuf);
  if (p <= BIGINT_THREE) {
    throw new Error("Invalid DH prime from Telegram.");
  }

  const localRandom = randomBytes(DH_BYTE_LENGTH);
  const seed = Buffer.alloc(DH_BYTE_LENGTH);
  for (let i = 0; i < DH_BYTE_LENGTH; i++) {
    seed[i] = localRandom[i] ^ (dhRandomBuf?.[i % (dhRandomBuf.length || 1)] ?? 0);
  }

  const maxSpan = p - BIGINT_THREE;
  const a = (bytesToBigInt(seed) % maxSpan) + BIGINT_TWO;
  const ga = modPow(BigInt(gNum), a, p);
  return createHash("sha256").update(bigIntToFixedBuffer(ga, DH_BYTE_LENGTH)).digest();
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Initiates a silent ring-only Telegram call to the owner via MTProto RequestCall
 * and hangs up cleanly with Missed after ringSeconds ("no talk, just call").
 */
export async function ringUserViaTelegramClient(
  client: TelegramClient,
  ownerPeer: EntityLike,
  ringSeconds = 8,
): Promise<{ callId: string }> {
  const dhConfig = await client.invoke(
    new Api.messages.GetDhConfig({
      version: 0,
      randomLength: DH_BYTE_LENGTH,
    }),
  );

  if (
    !dhConfig ||
    typeof dhConfig !== "object" ||
    !("p" in dhConfig) ||
    !("g" in dhConfig) ||
    typeof dhConfig.g !== "number"
  ) {
    throw new Error("Unexpected DhConfig response from Telegram.");
  }

  const rawP = dhConfig.p;
  if (!(rawP instanceof Uint8Array)) {
    throw new Error("Unexpected DhConfig prime buffer from Telegram.");
  }

  const pBuf = Buffer.from(rawP);
  const rawRandom = "random" in dhConfig ? dhConfig.random : undefined;
  const dhRandomBuf = rawRandom instanceof Uint8Array ? Buffer.from(rawRandom) : undefined;
  const gAHash = computeDhGaHash(pBuf, dhConfig.g, dhRandomBuf);
  const userId = await client.getInputEntity(ownerPeer);

  const response = await client.invoke(
    new Api.phone.RequestCall({
      userId,
      randomId: randomInt(1, 0x7fffffff),
      gAHash,
      video: false,
      protocol: new Api.PhoneCallProtocol({
        minLayer: 92,
        maxLayer: 92,
        udpP2p: true,
        udpReflector: true,
        libraryVersions: ["4.0.0"],
      }),
    }),
  );

  const phoneCall = response?.phoneCall;
  if (!phoneCall || !("id" in phoneCall) || !("accessHash" in phoneCall)) {
    throw new Error("Telegram did not return an active PhoneCall handle.");
  }

  const clampedMs = Math.min(Math.max(ringSeconds, 1), 20) * 1000;
  await sleep(clampedMs);

  try {
    await client.invoke(
      new Api.phone.DiscardCall({
        peer: new Api.InputPhoneCall({
          id: phoneCall.id,
          accessHash: phoneCall.accessHash,
        }),
        duration: 0,
        reason: new Api.PhoneCallDiscardReasonMissed(),
        connectionId: returnBigInt(0),
      }),
    );
  } catch {
    // Recipient may already have declined or answered before hangup
  }

  return { callId: phoneCall.id.toString() };
}

/**
 * Places a silent ring-only cellular phone call via Twilio Voice API when all 4 Twilio env vars are set.
 */
export async function triggerTwilioRingCall(params: {
  accountSid: string;
  authToken: string;
  fromNumber: string;
  toNumber: string;
}): Promise<{ sid: string }> {
  const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(params.accountSid)}/Calls.json`;
  const auth = Buffer.from(`${params.accountSid}:${params.authToken}`, "utf8").toString("base64");
  const body = new URLSearchParams({
    To: params.toNumber,
    From: params.fromNumber,
    Timeout: "15",
    Twiml: '<Response><Pause length="1"/><Hangup/></Response>',
  });

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    const errBody = await response.text().catch(() => "");
    throw new Error(`Twilio API ${response.status}: ${errBody.slice(0, 200)}`);
  }

  const data = (await response.json()) as { sid?: string };
  return { sid: data.sid ?? "unknown" };
}

/**
 * Fires an optional JSON webhook alert (e.g. MacroDroid / Tasker / ntfy) on urgent guest messages.
 */
export async function triggerUrgentWebhook(
  webhookUrl: string,
  payload: UrgentAlertPayload,
): Promise<void> {
  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      event: "urgent_guest",
      category: payload.category,
      senderId: payload.senderId,
      senderName: payload.senderName,
      summary: payload.summary,
      message: payload.text,
      timestamp: new Date().toISOString(),
    }),
    signal: AbortSignal.timeout(8_000),
  });

  if (!response.ok) {
    const errBody = await response.text().catch(() => "");
    throw new Error(`Webhook ${response.status}: ${errBody.slice(0, 200)}`);
  }
}

/**
 * Triggers configured ring/webhook alerts for an urgent guest/client message while respecting cooldowns.
 */
export async function deliverUrgentAlerts(params: {
  payload: UrgentAlertPayload;
  config: UrgentAlertConfig;
  ringTelegram?: () => Promise<void>;
}): Promise<void> {
  const { payload, config, ringTelegram } = params;

  const hasTwilio = Boolean(
    config.TWILIO_ACCOUNT_SID &&
      config.TWILIO_AUTH_TOKEN &&
      config.TWILIO_FROM_NUMBER &&
      config.OWNER_PHONE_NUMBER,
  );
  const hasWebhook = Boolean(config.URGENT_WEBHOOK_URL);
  const hasTelegramRing = Boolean(config.ENABLE_URGENT_CALL && ringTelegram);

  if (!hasTelegramRing && !hasTwilio && !hasWebhook) {
    return;
  }

  const cooldownMs = Math.max(0, config.URGENT_CALL_COOLDOWN_SECONDS) * 1000;
  if (cooldownMs > 0) {
    const lastRaw = (await getKV(LAST_URGENT_CALL_KV_KEY))?.trim();
    const lastMs = lastRaw ? Number(lastRaw) : NaN;
    if (Number.isFinite(lastMs) && Date.now() - lastMs < cooldownMs) {
      await log("urgent_call_cooldown", `user=${payload.senderId} category=${payload.category}`);
      return;
    }
  }

  await setKV(LAST_URGENT_CALL_KV_KEY, String(Date.now()));

  const tasks: Array<{ channel: string; run: Promise<unknown> }> = [];
  if (hasTelegramRing && ringTelegram) {
    tasks.push({ channel: "telegram_call", run: ringTelegram() });
  }
  if (hasTwilio) {
    tasks.push({
      channel: "twilio_call",
      run: triggerTwilioRingCall({
        accountSid: config.TWILIO_ACCOUNT_SID!,
        authToken: config.TWILIO_AUTH_TOKEN!,
        fromNumber: config.TWILIO_FROM_NUMBER!,
        toNumber: config.OWNER_PHONE_NUMBER!,
      }),
    });
  }
  if (hasWebhook && config.URGENT_WEBHOOK_URL) {
    tasks.push({
      channel: "webhook",
      run: triggerUrgentWebhook(config.URGENT_WEBHOOK_URL, payload),
    });
  }

  const settled = await Promise.allSettled(tasks.map((t) => t.run));
  for (let i = 0; i < settled.length; i++) {
    const channel = tasks[i].channel;
    const outcome = settled[i];
    if (outcome.status === "fulfilled") {
      await log(
        "urgent_call",
        `channel=${channel} user=${payload.senderId} category=${payload.category}`,
      );
    } else {
      const msg = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
      await log(
        "urgent_call_error",
        `channel=${channel} user=${payload.senderId}: ${msg.slice(0, 200)}`,
      );
    }
  }
}
