// Default cap for model-facing tool text. Keeps large results from staying in
// every following turn's context while preserving UTF-8 boundaries.
export const DEFAULT_TOOL_OUTPUT_BYTES = 24 * 1024;

function utf8PrefixBytes(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) return text;
  let end = maxBytes;
  // Do not split a multi-byte sequence: if the next byte is a continuation,
  // walk back to its leading byte and exclude that incomplete character.
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString("utf8");
}

export function capToolText(
  text: string,
  options: { maxBytes?: number; notice?: string } = {},
): { text: string; truncated: boolean } {
  const maxBytes = options.maxBytes ?? DEFAULT_TOOL_OUTPUT_BYTES;
  const notice = options.notice ?? `\n\n[Output truncated at ${Math.floor(maxBytes / 1024)}KB.]`;
  const fullBytes = Buffer.byteLength(text, "utf8");
  if (fullBytes <= maxBytes) return { text, truncated: false };
  const noticeBytes = Buffer.byteLength(notice, "utf8");
  if (maxBytes <= 0) return { text: "", truncated: true };
  if (noticeBytes >= maxBytes) return { text: utf8PrefixBytes(notice, maxBytes), truncated: true };
  const content = utf8PrefixBytes(text, Math.max(0, maxBytes - noticeBytes));
  return { text: `${content}${notice}`, truncated: true };
}
