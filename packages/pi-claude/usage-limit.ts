export function ceilMinute(epochMs: number): number {
  return Math.ceil(epochMs / 60_000) * 60_000;
}

export function formatLocalTime(epochMs: number): string {
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(epochMs);
}
