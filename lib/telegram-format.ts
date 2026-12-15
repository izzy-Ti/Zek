import type { Api } from "telegram";
import { log } from "./db";

export const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlAttr(text: string): string {
  return escapeHtml(text).replace(/"/g, "&quot;");
}

/**
 * Converts a subset of Markdown (code blocks, inline code, [label](https://url),
 * ***bold*** / **bold** / *bold*, and * / - list bullets) into safe Telegram HTML while escaping raw HTML.
 */
export function formatTelegramHtml(input: string): string {
  const sanitized = input.replace(/\u0000/g, "");
  const spans: string[] = [];

  const reserve = (html: string): string => {
    const token = `\u0000TGSPAN${spans.length}\u0000`;
    spans.push(html);
    return token;
  };

  let intermediate = sanitized.replace(/```([\s\S]*?)```/g, (_match, body: string) => {
    const stripped = body.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
    return reserve(`<pre>${escapeHtml(stripped)}</pre>`);
  });

  intermediate = intermediate.replace(/`([^`\n]+)`/g, (_match, code: string) =>
    reserve(`<code>${escapeHtml(code)}</code>`),
  );

  intermediate = intermediate.replace(
    /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
    (_match, label: string, url: string) =>
      reserve(`<a href="${escapeHtmlAttr(url)}">${escapeHtml(label)}</a>`),
  );

  let html = escapeHtml(intermediate);

  html = html.replace(/^([ \t]*)[-*][ \t]+/gm, "$1• ");
  html = html.replace(/\*\*\*([^*\n]+?)\*\*\*/g, (_match, inner: string) =>
    reserve(`<b>${inner}</b>`),
  );
  html = html.replace(/\*\*([^*\n]+?)\*\*/g, (_match, inner: string) =>
    reserve(`<b>${inner}</b>`),
  );
  html = html.replace(
    /(^|[\s([{"'“‘>:—–-])\*([^\s*\n](?:[^*\n]*?[^\s*\n])?)\*(?=$|[\s.,;:!?)\]}"'”’<—–-]|።|፣)/gm,
    "$1<b>$2</b>",
  );

  while (/\u0000TGSPAN\d+\u0000/.test(html)) {
    html = html.replace(
      /\u0000TGSPAN(\d+)\u0000/g,
      (_match, idx: string) => spans[Number(idx)] ?? "",
    );
  }
  return html;
}

/**
 * Splits a reply into chunks within Telegram's 4096-character limit,
 * preferring newline or space boundaries when available.
 */
export function splitTelegramMessage(
  text: string,
  maxLength: number = TELEGRAM_MAX_MESSAGE_LENGTH,
): string[] {
  const normalized = text.trim();
  if (!normalized) {
    return [];
  }
  if (normalized.length <= maxLength) {
    return [normalized];
  }

  const chunks: string[] = [];
  let remaining = normalized;
  const minSplitPoint = Math.floor(maxLength / 2);

  while (remaining.length > maxLength) {
    const window = remaining.slice(0, maxLength);
    let splitAt = window.lastIndexOf("\n");
    if (splitAt < minSplitPoint) {
      splitAt = window.lastIndexOf(" ");
    }
    if (splitAt < minSplitPoint) {
      splitAt = maxLength;
    }

    const chunk = remaining.slice(0, splitAt).trimEnd();
    if (chunk) {
      chunks.push(chunk);
    }
    remaining = remaining.slice(splitAt).trimStart();
  }

  if (remaining) {
    chunks.push(remaining);
  }

  return chunks;
}

/**
 * Formats, chunks, sends a Telegram reply without webpage previews, and records a "reply" log.
 */
export async function sendChunkedTelegramReply(
  message: Api.Message,
  chatId: string,
  text: string,
  logDetailSuffix: string,
): Promise<void> {
  const chunks = splitTelegramMessage(text);
  if (chunks.length === 0) {
    return;
  }

  for (const chunk of chunks) {
    await message.reply({
      message: formatTelegramHtml(chunk),
      parseMode: "html",
      linkPreview: false,
    });
  }

  await log(
    "reply",
    `chat=${chatId} msg=${message.id} chunks=${chunks.length} ${logDetailSuffix}`,
  );
}
