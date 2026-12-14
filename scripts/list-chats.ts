import { loadEnvConfig } from "@next/env";
import type { Entity } from "telegram/define";
import {
  closeTelegramClient,
  createTelegramClient,
  resolveSessionString,
} from "../lib/telegram";

loadEnvConfig(process.cwd());

function getChatKind(dialog: { isUser: boolean; isGroup: boolean; isChannel: boolean }): string {
  if (dialog.isGroup) return "group";
  if (dialog.isChannel) return "channel";
  if (dialog.isUser) return "user";
  return "chat";
}

function getEntityUsername(entity: Entity | undefined): string {
  if (entity && "username" in entity && typeof entity.username === "string" && entity.username) {
    return `@${entity.username}`;
  }
  return "";
}

async function main() {
  const sessionString = await resolveSessionString();
  const client = createTelegramClient(sessionString);

  try {
    await client.connect();
    if (!(await client.checkAuthorization())) {
      throw new Error("Telegram session is not authorized. Run npm run tg:login again.");
    }

    const me = await client.getMe();
    const myName = [me.firstName, me.lastName].filter(Boolean).join(" ") || "(no name)";
    const myHandle = me.username ? ` (@${me.username})` : "";
    console.log(`Agent account: ${myName}${myHandle} | ID: ${me.id.toString()}\n`);

    const dialogs = await client.getDialogs({});
    if (dialogs.length === 0) {
      console.log("No chats found. Send a message to the agent account first, then rerun.");
      return;
    }

    console.log("Chats:");
    for (const dialog of dialogs) {
      const id = dialog.id?.toString() ?? "(unknown)";
      const kind = getChatKind(dialog);
      const name = dialog.title || dialog.name || "(unnamed)";
      const username = getEntityUsername(dialog.entity);
      const handleSuffix = username ? ` (${username})` : "";
      console.log(`  [${kind.padEnd(7)}] ${id.padEnd(16)} ${name}${handleSuffix}`);
    }

    console.log("\nUse these IDs in .env:");
    console.log("  OWNER_ID=<your personal user ID from above>");
    console.log("  ALLOWED_CHAT_IDS=<comma-separated chat IDs from above>");
    console.log("  (For channel comments, include the linked [group  ] -100... ID in ALLOWED_CHAT_IDS)");
    console.log("  OWNER_CHANNEL_IDS=<optional [channel] -100... ID if posting/commenting as your channel>");
  } finally {
    await closeTelegramClient(client);
  }
}

main().catch((error) => {
  console.error("Failed to list chats:", error);
  process.exit(1);
});
