export type UsagePeriod = "daily" | "weekly" | "monthly";
export const USAGE_PERIODS: readonly UsagePeriod[] = ["daily", "weekly", "monthly"];
export const BYTE_UNITS = { KB: 1_000n, MB: 1_000_000n, GB: 1_000_000_000n, TB: 1_000_000_000_000n } as const;
export function parsePeriodLimit(amount: string, unit: keyof typeof BYTE_UNITS): string | null {
  if (!/^\d+(?:\.\d{1,12})?$/.test(amount) || !/^(KB|MB|GB|TB)$/.test(unit)) return null;
  const [whole, fraction = ""] = amount.split(".");
  const scale = 10n ** BigInt(fraction.length);
  const numerator = (BigInt(whole) * scale + BigInt(fraction || "0")) * BYTE_UNITS[unit];
  if (numerator % scale !== 0n) return null;
  const bytes = numerator / scale;
  return bytes > 0n && bytes <= 10n ** 30n - 1n ? bytes.toString() : null;
}
export function periodStartUtc(period: UsagePeriod, now: Date): string {
  const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (period === "weekly") date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  if (period === "monthly") date.setUTCDate(1);
  return date.toISOString().slice(0, 10);
}
export function periodEndExclusiveUtc(period: UsagePeriod, now: Date): string {
  const start = new Date(`${periodStartUtc(period, now)}T00:00:00.000Z`);
  if (period === "daily") start.setUTCDate(start.getUTCDate() + 1);
  else if (period === "weekly") start.setUTCDate(start.getUTCDate() + 7);
  else start.setUTCMonth(start.getUTCMonth() + 1);
  return start.toISOString();
}
export function periodWindow(period: UsagePeriod, now: Date): { start: string; end: string } {
  return { start: periodStartUtc(period, now), end: periodEndExclusiveUtc(period, now) };
}
export function capReached(usedBytes: string, limitBytes: string | null | undefined): boolean {
  return Boolean(limitBytes && BigInt(limitBytes) > 0n && BigInt(usedBytes) >= BigInt(limitBytes));
}
export function remainingPeriodBytes(usedBytes: string, limitBytes: string | null | undefined): string | null {
  if (!limitBytes || BigInt(limitBytes) === 0n) return null;
  const used = BigInt(usedBytes), limit = BigInt(limitBytes);
  return (used >= limit ? 0n : limit - used).toString();
}
export function allCapsReached(usage: Record<UsagePeriod, string>, limits: Record<UsagePeriod, string | null | undefined>): boolean {
  return USAGE_PERIODS.some((period) => capReached(usage[period], limits[period]));
}

/** Return monotonic snapshot deltas. Retries and out-of-order snapshots add zero. */
export function usageSnapshotDelta(previousDownload: string, previousUpload: string, nextDownload: string, nextUpload: string): { download: string; upload: string } {
  const values = [previousDownload, previousUpload, nextDownload, nextUpload];
  if (values.some((value) => !/^\d+$/.test(value))) throw new Error("Invalid usage counter.");
  const [oldDown, oldUp, newDown, newUp] = values.map(BigInt);
  return {
    download: (newDown > oldDown ? newDown - oldDown : 0n).toString(),
    upload: (newUp > oldUp ? newUp - oldUp : 0n).toString(),
  };
}
