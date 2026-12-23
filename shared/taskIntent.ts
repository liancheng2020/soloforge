export function normalizeTaskRequiredText(value: string): string {
  return value.replace(/\r\n?/g, "\n").trim();
}

export function normalizeTaskOptionalText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const normalized = normalizeTaskRequiredText(value);
  return normalized.length === 0 ? null : normalized;
}
