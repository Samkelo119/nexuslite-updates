const DAY_MS = 86_400_000;
const MAX_WEEK_AGE_MS = 8 * DAY_MS;

/** Use a client-supplied local Monday boundary when available; otherwise default to the current UTC ISO week. */
export function parseUsageWeekStart(value: unknown, now = new Date()): string | null {
  if (value === undefined) return toSqlUtc(currentUtcIsoWeekStart(now));
  if (typeof value !== "string" || value.trim() === "") return null;

  const parsedMs = Date.parse(value);
  const nowMs = now.getTime();
  if (!Number.isFinite(parsedMs) || parsedMs > nowMs + 60_000 || nowMs - parsedMs > MAX_WEEK_AGE_MS) return null;
  return toSqlUtc(new Date(parsedMs));
}

function currentUtcIsoWeekStart(now: Date): Date {
  const start = new Date(now.getTime());
  const dayFromMonday = (start.getUTCDay() + 6) % 7;
  start.setUTCDate(start.getUTCDate() - dayFromMonday);
  start.setUTCHours(0, 0, 0, 0);
  return start;
}

function toSqlUtc(value: Date): string {
  return value.toISOString().slice(0, 23).replace("T", " ");
}
