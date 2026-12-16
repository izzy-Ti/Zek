import { randomBytes } from "node:crypto";
import { google, type gmail_v1 } from "googleapis";
import { getEnv, type EnvConfig } from "./env";

export const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
] as const;

export const MAX_EMAIL_BODY_CHARS = 8000;
const DEFAULT_LIST_MAX = 10;
const MAX_LIST_LIMIT = 25;

export type GmailConfig = Pick<
  EnvConfig,
  | "GOOGLE_CLIENT_ID"
  | "GOOGLE_CLIENT_SECRET"
  | "GOOGLE_REFRESH_TOKEN"
  | "GMAIL_ADDRESS"
>;

export type EmailSummary = {
  id: string;
  threadId: string;
  from: string;
  to: string;
  subject: string;
  date: string;
  snippet: string;
};

export type EmailDetail = {
  id: string;
  threadId: string;
  from: string;
  to: string;
  subject: string;
  date: string;
  body: string;
};

export type EmailAttachment = {
  filename: string;
  mimeType: string;
  contentBase64: string;
};

/**
 * Returns true when Gmail OAuth client and refresh token settings are populated.
 */
export function hasGmailConfig(config: GmailConfig = getEnv()): boolean {
  return Boolean(
    config.GOOGLE_CLIENT_ID?.trim() &&
      config.GOOGLE_CLIENT_SECRET?.trim() &&
      config.GOOGLE_REFRESH_TOKEN?.trim(),
  );
}

function getGmailClient(config: GmailConfig = getEnv()): gmail_v1.Gmail {
  const clientId = config.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = config.GOOGLE_CLIENT_SECRET?.trim();
  const refreshToken = config.GOOGLE_REFRESH_TOKEN?.trim();

  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error(
      "Gmail OAuth credentials are missing (set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN via npm run gmail:auth).",
    );
  }

  const auth = new google.auth.OAuth2(clientId, clientSecret);
  auth.setCredentials({ refresh_token: refreshToken });
  return google.gmail({ version: "v1", auth });
}

function getHeaderValue(
  headers: ReadonlyArray<gmail_v1.Schema$MessagePartHeader> | undefined,
  name: string,
): string {
  if (!headers) {
    return "";
  }
  const target = name.toLowerCase();
  const match = headers.find((header) => header.name?.toLowerCase() === target);
  return match?.value?.trim() ?? "";
}

function decodeBase64Url(encoded: string): string {
  return Buffer.from(encoded, "base64url").toString("utf8");
}

function decodeHtmlEntities(text: string): string {
  const named: Record<string, string> = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&#39;": "'",
    "&apos;": "'",
    "&nbsp;": " ",
  };

  return text
    .replace(
      /&(?:amp|lt|gt|quot|apos|nbsp|#39);/gi,
      (entity) => named[entity.toLowerCase()] ?? entity,
    )
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    });
}

/**
 * Strips HTML markup and collapses excessive whitespace into readable plain text.
 */
export function stripHtmlToPlainText(html: string): string {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(?:script|style|head)\b[^>]*>[\s\S]*?<\/(?:script|style|head)>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|tr|li|h[1-6]|blockquote|section|article)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  return decodeHtmlEntities(cleaned)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractBodyParts(
  part: gmail_v1.Schema$MessagePart | undefined,
  plainParts: string[],
  htmlParts: string[],
): void {
  if (!part) {
    return;
  }

  const mimeType = part.mimeType?.toLowerCase() ?? "";
  const data = part.body?.data;

  if (data) {
    const decoded = decodeBase64Url(data);
    if (mimeType === "text/plain") {
      plainParts.push(decoded);
    } else if (mimeType === "text/html") {
      htmlParts.push(decoded);
    } else if ((!mimeType || mimeType.startsWith("text/")) && !part.filename) {
      plainParts.push(decoded);
    }
  }

  for (const child of part.parts ?? []) {
    extractBodyParts(child, plainParts, htmlParts);
  }
}

function truncateText(text: string, maxChars: number): string {
  const normalized = text.trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, maxChars - 3).trimEnd()}...`;
}

/**
 * Lists and searches Gmail messages matching a Gmail query string, without modifying read state.
 */
export async function listEmails(
  query = "",
  max = DEFAULT_LIST_MAX,
  config: GmailConfig = getEnv(),
): Promise<EmailSummary[]> {
  const gmail = getGmailClient(config);
  const clampedMax = Math.min(
    Math.max(Math.trunc(Number.isFinite(max) ? max : DEFAULT_LIST_MAX), 1),
    MAX_LIST_LIMIT,
  );

  const listResponse = await gmail.users.messages.list({
    userId: "me",
    q: query.trim() || undefined,
    maxResults: clampedMax,
  });

  const refs = listResponse.data.messages ?? [];
  if (refs.length === 0) {
    return [];
  }

  const summaries = await Promise.all(
    refs.map(async (ref): Promise<EmailSummary | null> => {
      if (!ref.id) {
        return null;
      }
      const msg = await gmail.users.messages.get({
        userId: "me",
        id: ref.id,
        format: "metadata",
        metadataHeaders: ["From", "To", "Subject", "Date"],
      });
      const headers = msg.data.payload?.headers;
      return {
        id: msg.data.id ?? ref.id,
        threadId: msg.data.threadId ?? "",
        from: getHeaderValue(headers, "From"),
        to: getHeaderValue(headers, "To"),
        subject: getHeaderValue(headers, "Subject") || "(no subject)",
        date: getHeaderValue(headers, "Date"),
        snippet: decodeHtmlEntities(msg.data.snippet ?? "").trim(),
      };
    }),
  );

  return summaries.filter((item): item is EmailSummary => item !== null);
}

/**
 * Reads a full Gmail message as clean plain text (HTML stripped) truncated to ~8000 chars.
 */
export async function readEmail(
  id: string,
  config: GmailConfig = getEnv(),
): Promise<EmailDetail> {
  const trimmedId = id.trim();
  if (!trimmedId) {
    throw new Error("Email ID is required");
  }

  const gmail = getGmailClient(config);
  const msg = await gmail.users.messages.get({
    userId: "me",
    id: trimmedId,
    format: "full",
  });

  const payload = msg.data.payload;
  const headers = payload?.headers;
  const plainParts: string[] = [];
  const htmlParts: string[] = [];
  extractBodyParts(payload, plainParts, htmlParts);

  const rawBody =
    plainParts.map((part) => part.trim()).filter(Boolean).join("\n\n") ||
    htmlParts.map((part) => stripHtmlToPlainText(part)).filter(Boolean).join("\n\n") ||
    decodeHtmlEntities(msg.data.snippet ?? "");

  const normalizedBody = rawBody
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    id: msg.data.id ?? trimmedId,
    threadId: msg.data.threadId ?? "",
    from: getHeaderValue(headers, "From"),
    to: getHeaderValue(headers, "To"),
    subject: getHeaderValue(headers, "Subject") || "(no subject)",
    date: getHeaderValue(headers, "Date"),
    body: truncateText(normalizedBody, MAX_EMAIL_BODY_CHARS),
  };
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function encodeRfc2047IfNeeded(value: string): string {
  const clean = sanitizeHeaderValue(value);
  if (/^[\x20-\x7E]*$/.test(clean)) {
    return clean;
  }
  const encoded = Buffer.from(clean, "utf8").toString("base64");
  return `=?UTF-8?B?${encoded}?=`;
}

function sanitizeAttachmentFilename(filename: string): string {
  const leaf = filename.split(/[\\/]/).pop() ?? "";
  const cleaned = leaf.replace(/[\x00-\x1f\x7f"\\]/g, "").trim();
  return cleaned || "attachment";
}

function sanitizeAttachmentMimeType(mimeType: string): string {
  const clean = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(clean)) {
    return clean;
  }
  return "application/octet-stream";
}

function wrapBase64Lines(base64: string): string {
  const compact = base64.replace(/\s+/g, "");
  return compact.replace(/(.{76})/g, "$1\r\n").trimEnd();
}

/**
 * Builds a raw RFC 2822 / MIME email string, using multipart/mixed when attachments are present.
 */
export function buildRawMimeEmail(params: {
  from?: string;
  to: string;
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string;
  attachments?: readonly EmailAttachment[];
}): string {
  const safeTo = sanitizeHeaderValue(params.to);
  const safeSubject = sanitizeHeaderValue(params.subject) || "(no subject)";
  const normalizedBody = params.body.replace(/\r?\n/g, "\r\n");

  const commonHeaders = [
    ...(params.from?.trim()
      ? [`From: ${sanitizeHeaderValue(params.from)}`]
      : []),
    `To: ${safeTo}`,
    `Subject: ${encodeRfc2047IfNeeded(safeSubject)}`,
    ...(params.inReplyTo ? [`In-Reply-To: ${params.inReplyTo}`] : []),
    ...(params.references ? [`References: ${params.references}`] : []),
    "MIME-Version: 1.0",
  ];

  const validAttachments = (params.attachments ?? []).filter(
    (att) => att && typeof att.contentBase64 === "string" && att.contentBase64.replace(/\s+/g, "").length > 0,
  );

  if (validAttachments.length === 0) {
    return [
      ...commonHeaders,
      'Content-Type: text/plain; charset="UTF-8"',
      "Content-Transfer-Encoding: 8bit",
      "",
      normalizedBody,
    ].join("\r\n");
  }

  const boundary = `----=_Zek_${randomBytes(12).toString("hex")}`;
  const parts: string[] = [
    `--${boundary}\r\nContent-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${normalizedBody}`,
  ];

  for (const att of validAttachments) {
    const safeName = encodeRfc2047IfNeeded(sanitizeAttachmentFilename(att.filename));
    const safeMime = sanitizeAttachmentMimeType(att.mimeType);
    const encodedData = wrapBase64Lines(att.contentBase64);
    parts.push(
      [
        `--${boundary}`,
        `Content-Type: ${safeMime}; name="${safeName}"`,
        `Content-Disposition: attachment; filename="${safeName}"`,
        "Content-Transfer-Encoding: base64",
        "",
        encodedData,
      ].join("\r\n"),
    );
  }

  return [
    ...commonHeaders,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    ...parts,
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

/**
 * Sends an email via Gmail API. Must ONLY be invoked by owner approval code ("zek yes"), never by Gemini.
 */
export async function sendEmail(
  to: string,
  subject: string,
  body: string,
  options?: { replyToId?: string; attachments?: readonly EmailAttachment[] },
  config: GmailConfig = getEnv(),
): Promise<{ id: string; threadId?: string }> {
  const safeTo = sanitizeHeaderValue(to);
  if (!safeTo) {
    throw new Error("Recipient email address (to) is required");
  }

  const safeSubject = sanitizeHeaderValue(subject) || "(no subject)";

  const gmail = getGmailClient(config);

  let threadId: string | undefined;
  let inReplyTo = "";
  let references = "";

  if (options?.replyToId?.trim()) {
    try {
      const original = await gmail.users.messages.get({
        userId: "me",
        id: options.replyToId.trim(),
        format: "metadata",
        metadataHeaders: ["Message-ID", "References"],
      });
      threadId = original.data.threadId ?? undefined;
      const origHeaders = original.data.payload?.headers;
      const msgId = sanitizeHeaderValue(getHeaderValue(origHeaders, "Message-ID"));
      const origRefs = sanitizeHeaderValue(getHeaderValue(origHeaders, "References"));
      if (msgId) {
        inReplyTo = msgId;
        references = origRefs ? `${origRefs} ${msgId}` : msgId;
      } else if (origRefs) {
        references = origRefs;
      }
    } catch {
      // If original message lookup fails, still send as a regular message rather than silently dropping.
    }
  }

  const rawMessage = buildRawMimeEmail({
    from: config.GMAIL_ADDRESS,
    to: safeTo,
    subject: safeSubject,
    body,
    inReplyTo,
    references,
    attachments: options?.attachments,
  });
  const raw = Buffer.from(rawMessage, "utf8").toString("base64url");

  const response = await gmail.users.messages.send({
    userId: "me",
    requestBody: {
      raw,
      ...(threadId ? { threadId } : {}),
    },
  });

  return {
    id: response.data.id ?? "",
    threadId: response.data.threadId ?? threadId,
  };
}
