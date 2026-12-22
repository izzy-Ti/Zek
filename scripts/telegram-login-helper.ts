import { stdin as input, stdout as output } from "node:process";
import * as readline from "node:readline/promises";
import { loadEnvConfig } from "@next/env";
import { StringSession } from "telegram/sessions";
import { setKV } from "../lib/db";
import {
  getDatabaseUrl,
  getPersonalTelegramCredentials,
  getTelegramClientOptions,
  getTelegramCredentials,
} from "../lib/env";
import {
  clearAuthPaused,
  closeTelegramClient,
  createTelegramClient,
} from "../lib/telegram";

loadEnvConfig(process.cwd());

/**
 * Runs interactive terminal login for a Telegram account (phone, code, optional 2FA),
 * persists the resulting StringSession in kv, clears any auth pause flag, and prints the env assignment cleanly.
 */
export async function runInteractiveTelegramLogin(options: {
  kvKey: string;
  pauseKvKey?: string;
  envVarName: string;
  accountLabel: string;
  usePersonalCredentials?: boolean;
  warningNote?: string;
}): Promise<void> {
  const credentials = options.usePersonalCredentials
    ? getPersonalTelegramCredentials()
    : getTelegramCredentials();
  const metadata = getTelegramClientOptions();
  getDatabaseUrl();

  const rl = readline.createInterface({ input, output });
  const stringSession = new StringSession("");
  const client = createTelegramClient(stringSession, undefined, { credentials });

  try {
    console.log(`\n=== Telegram Login: ${options.accountLabel} ===`);
    console.log(
      `Device fingerprint: ${metadata.deviceModel} | ${metadata.systemVersion} | v${metadata.appVersion}\n`,
    );

    await client.start({
      phoneNumber: async () =>
        (await rl.question("Phone number (with country code, e.g. +1234567890): ")).trim(),
      phoneCode: async (isCodeViaApp) => {
        const channel = isCodeViaApp ? "Telegram app" : "SMS";
        return (await rl.question(`Login code (sent via ${channel}): `)).trim();
      },
      password: async (hint) => {
        const prompt = hint ? `2FA password (hint: ${hint}): ` : "2FA password: ";
        return (await rl.question(prompt)).trim();
      },
      onError: async (err: Error) => {
        console.error("Login error:", err.message);
        if (err.message.includes("API_ID") || err.message.includes("API_HASH")) {
          return true;
        }
        return false;
      },
    });

    const sessionString = stringSession.save();
    if (!sessionString) {
      throw new Error("Login succeeded but StringSession returned an empty session string.");
    }

    await setKV(options.kvKey, sessionString);
    if (options.pauseKvKey) {
      await clearAuthPaused(options.pauseKvKey);
    }

    const me = await client.getMe();
    const displayName =
      [me.firstName, me.lastName].filter(Boolean).join(" ") || "(no name)";
    const username = me.username ? ` (@${me.username})` : "";

    console.log(`\nLogged in as ${displayName}${username} [ID: ${me.id.toString()}]`);
    console.log(`Saved session string to Neon database (kv key: "${options.kvKey}").`);
    if (options.pauseKvKey) {
      console.log(`Cleared auth pause flag (kv key: "${options.pauseKvKey}").`);
    }
    console.log(`\nAdd this to .env and your host:\n`);
    console.log(`${options.envVarName}=${sessionString}\n`);
    console.log(
      "Stability tip: run `npm run worker` on a single persistent IP and keep TG_DEVICE_MODEL / TG_SYSTEM_VERSION / TG_APP_VERSION unchanged everywhere.\n",
    );
    if (options.warningNote) {
      console.log(`Security reminder: ${options.warningNote}\n`);
    }
  } finally {
    rl.close();
    await closeTelegramClient(client);
  }
}
