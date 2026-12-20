import { z } from "zod";
import { decimalGbToBytes } from "./data-limits.js";

const LONG_MAX = 9_223_372_036_854_775_807n;
const canonicalCounter = /^(?:0|[1-9]\d*)$/;

export const freePlugUsageSchema = z.object({
  freePlugId: z.string().uuid(),
  usageSessionId: z.string().uuid(),
  downloadBytes: z.string().regex(canonicalCounter),
  uploadBytes: z.string().regex(canonicalCounter),
}).strict().refine((value) =>
  canonicalCounter.test(value.downloadBytes) && canonicalCounter.test(value.uploadBytes) &&
  BigInt(value.downloadBytes) <= LONG_MAX && BigInt(value.uploadBytes) <= LONG_MAX,
  { message: "Counters must fit in a signed Long." },
);

export { decimalGbToBytes };

export function remainingBytes(limitGb: string, usedBytes: string): string {
  if (!canonicalCounter.test(usedBytes)) throw new Error("Invalid byte total.");
  const remaining = decimalGbToBytes(limitGb) - BigInt(usedBytes);
  return (remaining > 0n ? remaining : 0n).toString();
}

export function freePlugQuota(limitGb: string, usedBytes: string) {
  if (!canonicalCounter.test(usedBytes)) throw new Error("Invalid byte total.");
  const limitBytes = decimalGbToBytes(limitGb);
  const used = BigInt(usedBytes);
  return {
    usedBytes,
    dataLimitBytes: limitBytes.toString(),
    remainingBytes: (limitBytes > used ? limitBytes - used : 0n).toString(),
    plugExpired: used >= limitBytes,
  };
}

export function totalUsedBytes(downloadBytes: string, uploadBytes: string): string {
  if (!canonicalCounter.test(downloadBytes) || !canonicalCounter.test(uploadBytes)) {
    throw new Error("Invalid byte total.");
  }
  return (BigInt(downloadBytes) + BigInt(uploadBytes)).toString();
}
