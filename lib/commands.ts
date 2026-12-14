import {
  addMemory,
  countLogsToday,
  deleteMemory,
  getCounterToday,
  GUEST_OVERRIDE_KV_KEY,
  isKillSwitchOn,
  KILL_SWITCH_KV_KEY,
  listMemory,
  setKV,
} from "./db";
import type { EnvConfig } from "./env";
import { isGuestModeActive } from "./guest";

export type ParsedCommand =
  | { name: "stop" }
  | { name: "start" }
  | { name: "status" }
  | { name: "memories" }
  | { name: "remember"; text: string }
  | { name: "forget"; idText: string }
  | { name: "guest_on" }
  | { name: "guest_off" }
  | { name: "email_yes"; draftId?: number }
  | { name: "email_no"; draftId?: number }
  | { name: "email_edit"; instruction: string };

/**
 * Parses an owner command from the prompt text after the trigger word.
 * Returns null when the prompt should be answered by Gemini instead.
 */
export function parseCommand(prompt: string): ParsedCommand | null {
  const trimmed = prompt.trim();
  if (!trimmed) {
    return null;
  }

  if (/^stop$/i.test(trimmed)) {
    return { name: "stop" };
  }
  if (/^start$/i.test(trimmed)) {
    return { name: "start" };
  }
  if (/^status$/i.test(trimmed)) {
    return { name: "status" };
  }
  if (/^memories$/i.test(trimmed)) {
    return { name: "memories" };
  }

  const rememberMatch = trimmed.match(/^remember(?:\s+([\s\S]*))?$/i);
  if (rememberMatch) {
    return { name: "remember", text: (rememberMatch[1] ?? "").trim() };
  }

  const forgetMatch = trimmed.match(/^forget(?:\s+([\s\S]*))?$/i);
  if (forgetMatch) {
    return { name: "forget", idText: (forgetMatch[1] ?? "").trim() };
  }

  if (/^guest\s+on$/i.test(trimmed)) {
    return { name: "guest_on" };
  }
  if (/^guest\s+off$/i.test(trimmed)) {
    return { name: "guest_off" };
  }

  const yesMatch = trimmed.match(/^yes(?:\s+#?([1-9]\d*))?$/i);
  if (yesMatch) {
    return {
      name: "email_yes",
      draftId: yesMatch[1] ? Number(yesMatch[1]) : undefined,
    };
  }

  const noMatch = trimmed.match(/^no(?:\s+#?([1-9]\d*))?$/i);
  if (noMatch) {
    return {
      name: "email_no",
      draftId: noMatch[1] ? Number(noMatch[1]) : undefined,
    };
  }

  const editMatch = trimmed.match(/^edit(?:\s+([\s\S]*))?$/i);
  if (editMatch) {
    return {
      name: "email_edit",
      instruction: (editMatch[1] ?? "").trim(),
    };
  }

  return null;
}

export type OwnerTextCommand = Exclude<
  ParsedCommand,
  { name: "email_yes" } | { name: "email_no" } | { name: "email_edit" }
>;

/**
 * Executes a stateless/KV/memory owner-only command without calling Gemini.
 */
export async function executeCommand(
  command: OwnerTextCommand,
  config: Pick<
    EnvConfig,
    | "TRIGGER_WORD"
    | "MAX_GEMINI_CALLS_PER_DAY"
    | "ENABLE_SEARCH"
    | "MAX_SEARCHES_PER_DAY"
    | "MAX_EMAILS_PER_DAY"
    | "GUEST_MODE"
    | "GUEST_MAX_PER_DAY"
  >,
): Promise<string> {
  switch (command.name) {
    case "stop": {
      await setKV(KILL_SWITCH_KV_KEY, "on");
      return `Zek is now OFF. Send "${config.TRIGGER_WORD} start" to turn it back on.`;
    }
    case "start": {
      await setKV(KILL_SWITCH_KV_KEY, "off");
      return "Zek is now ON.";
    }
    case "guest_on": {
      await setKV(GUEST_OVERRIDE_KV_KEY, "on");
      return "Guest replies are now ON.";
    }
    case "guest_off": {
      await setKV(GUEST_OVERRIDE_KV_KEY, "off");
      return "Guest replies are now OFF.";
    }
    case "status": {
      const [
        stopped,
        repliesToday,
        geminiCallsToday,
        searchesToday,
        emailsToday,
        guestsToday,
        guestActive,
      ] = await Promise.all([
        isKillSwitchOn(),
        countLogsToday("reply"),
        countLogsToday("gemini_call"),
        getCounterToday("search"),
        getCounterToday("email"),
        getCounterToday("guest"),
        isGuestModeActive(config),
      ]);
      return [
        `Status: ${stopped ? "OFF" : "ON"}`,
        `Replies today: ${repliesToday}`,
        `Gemini calls today: ${geminiCallsToday} / ${config.MAX_GEMINI_CALLS_PER_DAY}`,
        `Searches today: ${searchesToday} / ${config.MAX_SEARCHES_PER_DAY}${config.ENABLE_SEARCH ? "" : " (disabled)"}`,
        `Emails today: ${emailsToday} / ${config.MAX_EMAILS_PER_DAY}`,
        `Guest replies today: ${guestsToday} / ${config.GUEST_MAX_PER_DAY} (${guestActive ? "ON" : "OFF"})`,
      ].join("\n");
    }
    case "remember": {
      if (!command.text) {
        return `Usage: ${config.TRIGGER_WORD} remember <fact to remember>`;
      }
      const saved = await addMemory(command.text);
      return `Saved memory #${saved.id}: ${saved.text}`;
    }
    case "memories": {
      const memories = await listMemory();
      if (memories.length === 0) {
        return "No saved memories yet.";
      }
      return memories.map((m) => `#${m.id}: ${m.text}`).join("\n");
    }
    case "forget": {
      const normalized = command.idText.replace(/^#/, "").trim();
      if (!/^[1-9]\d*$/.test(normalized)) {
        return `Usage: ${config.TRIGGER_WORD} forget <id>`;
      }
      const id = Number(normalized);
      const deleted = await deleteMemory(id);
      return deleted ? `Forgot memory #${id}.` : `Memory #${id} not found.`;
    }
  }
}
