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
 * **bold**, and * / - list bullets) into safe Telegram HTML while escaping raw HTML.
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
  html = html.replace(/\*\*([^*\n]+?)\*\*/g, "<b>$1</b>");

  return html.replace(/\u0000TGSPAN(\d+)\u0000/g, (_match, idx: string) => {
    return spans[Number(idx)] ?? "";
  });
}
