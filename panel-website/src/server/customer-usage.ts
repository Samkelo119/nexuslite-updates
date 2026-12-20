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
