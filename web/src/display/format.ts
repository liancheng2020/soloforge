export function dateText(iso: string): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return new Date(parsed).toLocaleString("zh-CN", { hour12: false });
}

export function shortSha(value: string | null | undefined): string {
  return value ? value.slice(0, 12) : "—";
}
