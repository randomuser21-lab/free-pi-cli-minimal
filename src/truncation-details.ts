// Truncation details keep the counters the UI and telemetry read, but not the
// truncated text that is already stored in the tool result content.
export function withoutTruncationContent<T extends { content?: unknown }>(truncation: T): Omit<T, "content"> {
  const { content: _content, ...rest } = truncation;
  return rest;
}

export function stripDetailsTruncationContent(details: unknown): unknown {
  if (!details || typeof details !== "object") return details;
  const record = details as Record<string, unknown>;
  const truncation = record.truncation;
  if (!truncation || typeof truncation !== "object" || !("content" in truncation)) return details;
  const { content: _content, ...rest } = truncation as Record<string, unknown>;
  return { ...record, truncation: rest };
}
