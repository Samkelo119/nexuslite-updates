import { createHash } from "node:crypto";

/** Stable, customer-session-scoped key for idempotent VPN-session usage snapshots. */
export function customerUsageRowId(customerLoginSessionId: string, vpnUsageSessionId: string): string {
  return createHash("sha256")
    .update(`${customerLoginSessionId}:${vpnUsageSessionId}`)
    .digest("hex")
    .slice(0, 36);
}

export interface CustomerUsageQuota {
  usedBytes: string;
  dataLimitBytes: string;
  remainingBytes: string | null;
  dataLimitReached: boolean;
}

/** Compare cumulative byte counters without JavaScript's lossy floating-point conversion. */
export function customerUsageQuota(usedBytes: string, dataLimitBytes: string): CustomerUsageQuota {
  const parseBytes = (value: string, label: string): bigint => {
    if (!/^\d+$/.test(value)) throw new Error(`Invalid ${label} byte count.`);
    return BigInt(value);
  };
  const used = parseBytes(usedBytes, "used");
  const limit = parseBytes(dataLimitBytes, "data limit");
  const dataLimitReached = limit > 0n && used >= limit;
  return {
    usedBytes: used.toString(),
    dataLimitBytes: limit.toString(),
    remainingBytes: limit > 0n ? (used >= limit ? "0" : (limit - used).toString()) : null,
    dataLimitReached,
  };
}


export interface DailyUsageRow {
  periodStart: string | Date;
  downloadBytes: string;
  uploadBytes: string;
}

/** Aggregate UTC day buckets across all assigned servers for Today and a trailing calendar-day window. */
export function aggregateCustomerUsageWindow(rows: readonly DailyUsageRow[], todayUtc: string, days = 7) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(todayUtc) || !Number.isInteger(days) || days < 1) throw new Error("Invalid UTC usage window.");
  const end = new Date(`${todayUtc}T00:00:00.000Z`);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - days + 1);
  const startKey = start.toISOString().slice(0, 10);
  let dailyDownload = 0n, dailyUpload = 0n, rollingDownload = 0n, rollingUpload = 0n;
  for (const row of rows) {
    const date = row.periodStart instanceof Date ? row.periodStart.toISOString().slice(0, 10) : String(row.periodStart).slice(0, 10);
    if (date < startKey || date > todayUtc) continue;
    const download = BigInt(row.downloadBytes), upload = BigInt(row.uploadBytes);
    rollingDownload += download; rollingUpload += upload;
    if (date === todayUtc) { dailyDownload += download; dailyUpload += upload; }
  }
  return {
    daily: { downloadBytes: dailyDownload.toString(), uploadBytes: dailyUpload.toString() },
    rollingSevenDays: { downloadBytes: rollingDownload.toString(), uploadBytes: rollingUpload.toString(), usedBytes: (rollingDownload + rollingUpload).toString() },
  };
}
