/**
 * Escapes closing or opening boundary tags inside untrusted text so wrapped
 * content cannot break out of its enclosing XML-style delimiter.
 */
export function escapeTagBoundary(text: string, tagName: string): string {
  return text.replace(new RegExp(`<(\\/?${tagName})>`, "gi"), "<\\$1>");
}

/**
 * Wraps untrusted content in XML-style delimiter tags after escaping matching tag names.
 */
export function wrapUntrustedTag(text: string, tagName: string): string {
  const safe = escapeTagBoundary(text.trim(), tagName);
  return `<${tagName}>\n${safe}\n</${tagName}>`;
}
