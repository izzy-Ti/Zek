import type { Api } from "telegram";

export type MediaKind = "image" | "audio";

export type DetectedMedia = {
  kind: MediaKind;
  isVoice: boolean;
  mimeType: string;
  sizeBytes?: number;
  message: Api.Message;
};

export type DownloadedMediaResult =
  | {
      ok: true;
      kind: MediaKind;
      mimeType: string;
      buffer: Buffer;
    }
  | {
      ok: false;
      reason: "too_large" | "empty" | "unsupported";
      replyMessage: string;
    };

export type DetectedTelegramFile = {
  filename: string;
  mimeType: string;
  sizeBytes?: number;
  message: Api.Message;
};

export type DownloadedTelegramFileResult =
  | {
      ok: true;
      filename: string;
      mimeType: string;
      sizeBytes: number;
      buffer: Buffer;
    }
  | {
      ok: false;
      reason: "too_large" | "empty";
      replyMessage: string;
    };

const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
]);

const SUPPORTED_AUDIO_MIME_TYPES = new Set([
  "audio/ogg",
  "audio/opus",
  "audio/wav",
  "audio/mp3",
  "audio/mpeg",
  "audio/aac",
  "audio/m4a",
  "audio/mp4",
  "audio/flac",
  "audio/webm",
  "audio/aiff",
  "audio/l16",
]);

/**
 * Normalizes common MIME type aliases so Gemini receives standard media MIME types.
 */
export function normalizeMediaMimeType(mimeType: string): string {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  switch (base) {
    case "image/jpg":
      return "image/jpeg";
    case "audio/x-wav":
      return "audio/wav";
    case "audio/x-m4a":
      return "audio/m4a";
    case "audio/x-flac":
      return "audio/flac";
    default:
      return base;
  }
}

function parseNumericSize(rawSize: unknown): number | undefined {
  if (rawSize === undefined || rawSize === null) {
    return undefined;
  }
  const num = typeof rawSize === "number" ? rawSize : Number(String(rawSize));
  if (!Number.isFinite(num) || num < 0) {
    return undefined;
  }
  return num;
}

export function formatMegabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

const MIME_EXTENSION_MAP: Record<string, string> = {
  "application/pdf": "pdf",
  "application/zip": "zip",
  "application/json": "json",
  "text/plain": "txt",
  "text/csv": "csv",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/wav": "wav",
  "audio/aac": "aac",
  "audio/flac": "flac",
  "audio/webm": "webm",
  "video/mp4": "mp4",
};

function sanitizeFilename(raw: string): string {
  const leaf = raw.split(/[\\/]/).pop() ?? "";
  return leaf.replace(/[\x00-\x1f\x7f"<>|:*?]/g, "").trim();
}

function extractDocumentAttributeFilename(message: Api.Message): string {
  const doc = message.document as
    | { attributes?: Array<{ fileName?: unknown }> }
    | undefined;
  for (const attr of doc?.attributes ?? []) {
    if (typeof attr?.fileName === "string" && attr.fileName.trim()) {
      const cleaned = sanitizeFilename(attr.fileName);
      if (cleaned) {
        return cleaned;
      }
    }
  }
  return "";
}

function resolveTelegramFilename(
  message: Api.Message,
  fallbackBase: string,
  mimeType: string,
): string {
  const fromFile =
    typeof message.file?.name === "string"
      ? sanitizeFilename(message.file.name)
      : "";
  if (fromFile) {
    return fromFile;
  }

  const fromAttr = extractDocumentAttributeFilename(message);
  if (fromAttr) {
    return fromAttr;
  }

  const ext = MIME_EXTENSION_MAP[mimeType] ?? "";
  return ext ? `${fallbackBase}.${ext}` : fallbackBase;
}

/**
 * Detects any downloadable file attachment on a Telegram message (documents, PDFs, photos, audio, voice, video).
 */
export function detectMessageFile(message: Api.Message): DetectedTelegramFile | null {
  if (!message) {
    return null;
  }

  const sizeBytes = parseNumericSize(message.file?.size ?? message.document?.size);

  if (message.photo) {
    const mimeType = "image/jpeg";
    return {
      filename: resolveTelegramFilename(message, "photo", mimeType),
      mimeType,
      sizeBytes,
      message,
    };
  }

  if (message.voice) {
    const mimeType = normalizeMediaMimeType(message.file?.mimeType || "audio/ogg") || "audio/ogg";
    return {
      filename: resolveTelegramFilename(message, "voice", mimeType),
      mimeType,
      sizeBytes,
      message,
    };
  }

  if (message.audio) {
    const mimeType = normalizeMediaMimeType(message.file?.mimeType || "audio/mpeg") || "audio/mpeg";
    return {
      filename: resolveTelegramFilename(message, "audio", mimeType),
      mimeType,
      sizeBytes,
      message,
    };
  }

  if (message.video) {
    const mimeType = normalizeMediaMimeType(message.file?.mimeType || "video/mp4") || "video/mp4";
    return {
      filename: resolveTelegramFilename(message, "video", mimeType),
      mimeType,
      sizeBytes,
      message,
    };
  }

  if (message.document || message.file) {
    const mimeType =
      normalizeMediaMimeType(message.file?.mimeType || message.document?.mimeType || "") ||
      "application/octet-stream";
    return {
      filename: resolveTelegramFilename(message, "attachment", mimeType),
      mimeType,
      sizeBytes,
      message,
    };
  }

  return null;
}

/**
 * Validates size against maxMb and downloads any Telegram file attachment into memory.
 */
export async function downloadMessageFileWithinLimit(
  file: DetectedTelegramFile,
  maxMb: number,
): Promise<DownloadedTelegramFileResult> {
  const maxBytes = maxMb * 1024 * 1024;
  if (file.sizeBytes !== undefined && file.sizeBytes > maxBytes) {
    return {
      ok: false,
      reason: "too_large",
      replyMessage: `That file (${file.filename}) is too large (${formatMegabytes(file.sizeBytes)} MB). Max allowed size is ${maxMb} MB.`,
    };
  }

  const downloaded = await file.message.downloadMedia({});
  if (!Buffer.isBuffer(downloaded) || downloaded.length === 0) {
    return {
      ok: false,
      reason: "empty",
      replyMessage: `I couldn't download that file (${file.filename}).`,
    };
  }

  if (downloaded.length > maxBytes) {
    return {
      ok: false,
      reason: "too_large",
      replyMessage: `That file (${file.filename}) is too large (${formatMegabytes(downloaded.length)} MB). Max allowed size is ${maxMb} MB.`,
    };
  }

  return {
    ok: true,
    filename: file.filename,
    mimeType: file.mimeType,
    sizeBytes: downloaded.length,
    buffer: downloaded,
  };
}

/**
 * Detects supported photo/image or voice/audio media attached to a Telegram message.
 */
export function detectMessageMedia(message: Api.Message): DetectedMedia | null {
  if (!message) {
    return null;
  }

  const sizeBytes = parseNumericSize(message.file?.size ?? message.document?.size);

  if (message.photo) {
    return {
      kind: "image",
      isVoice: false,
      mimeType: "image/jpeg",
      sizeBytes,
      message,
    };
  }

  if (message.voice) {
    const mimeType = normalizeMediaMimeType(message.file?.mimeType || "audio/ogg");
    return {
      kind: "audio",
      isVoice: true,
      mimeType: mimeType || "audio/ogg",
      sizeBytes,
      message,
    };
  }

  if (message.audio) {
    const mimeType = normalizeMediaMimeType(message.file?.mimeType || "audio/mpeg");
    return {
      kind: "audio",
      isVoice: false,
      mimeType: mimeType || "audio/mpeg",
      sizeBytes,
      message,
    };
  }

  if (message.document) {
    const mimeType = normalizeMediaMimeType(
      message.file?.mimeType || message.document.mimeType || "",
    );
    if (SUPPORTED_IMAGE_MIME_TYPES.has(mimeType)) {
      return {
        kind: "image",
        isVoice: false,
        mimeType,
        sizeBytes,
        message,
      };
    }
    if (SUPPORTED_AUDIO_MIME_TYPES.has(mimeType)) {
      return {
        kind: "audio",
        isVoice: false,
        mimeType,
        sizeBytes,
        message,
      };
    }
  }

  return null;
}

/**
 * Validates size against MAX_MEDIA_MB and downloads Telegram media purely into memory.
 */
export async function downloadMediaWithinLimit(
  media: DetectedMedia,
  maxMediaMb: number,
): Promise<DownloadedMediaResult> {
  const maxBytes = maxMediaMb * 1024 * 1024;
  const mimeType = normalizeMediaMimeType(media.mimeType);
  const supported =
    media.kind === "image"
      ? SUPPORTED_IMAGE_MIME_TYPES.has(mimeType)
      : SUPPORTED_AUDIO_MIME_TYPES.has(mimeType);

  if (!supported) {
    return {
      ok: false,
      reason: "unsupported",
      replyMessage: `Sorry, the ${media.kind} format (${mimeType || "unknown"}) is not supported.`,
    };
  }

  if (media.sizeBytes !== undefined && media.sizeBytes > maxBytes) {
    return {
      ok: false,
      reason: "too_large",
      replyMessage: `That ${media.kind} is too large (${formatMegabytes(media.sizeBytes)} MB). Max allowed size is ${maxMediaMb} MB.`,
    };
  }

  const downloaded = await media.message.downloadMedia({});
  if (!Buffer.isBuffer(downloaded) || downloaded.length === 0) {
    return {
      ok: false,
      reason: "empty",
      replyMessage: `I couldn't download that ${media.kind}.`,
    };
  }

  if (downloaded.length > maxBytes) {
    return {
      ok: false,
      reason: "too_large",
      replyMessage: `That ${media.kind} is too large (${formatMegabytes(downloaded.length)} MB). Max allowed size is ${maxMediaMb} MB.`,
    };
  }

  return {
    ok: true,
    kind: media.kind,
    mimeType,
    buffer: downloaded,
  };
}
