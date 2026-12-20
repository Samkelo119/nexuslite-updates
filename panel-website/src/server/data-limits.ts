import { z } from "zod";

export const dataUnitSchema = z.enum(["KB", "MB", "GB", "TB"]);
export type DataUnit = z.infer<typeof dataUnitSchema>;

const unitBytes: Record<DataUnit, bigint> = {
  KB: 1_000n,
  MB: 1_000_000n,
  GB: 1_000_000_000n,
  TB: 1_000_000_000_000n,
};
const canonicalBytes = /^(?:0|[1-9]\d*)$/;

/** Decimal data units (1000-based) converted exactly to bytes. Up to 9 decimal places. */
export function dataAmountToBytes(amount: string, unit: DataUnit): bigint {
  const text = amount.trim();
  if (!/^\d+(?:\.\d{1,9})?$/.test(text)) throw new Error("Invalid data amount.");
  const [whole, fraction = ""] = text.split(".");
  const scale = 10n ** BigInt(fraction.length);
  const scaled = BigInt(whole) * scale + BigInt(fraction || "0");
  const total = scaled * unitBytes[unit];
  if (total % scale !== 0n) throw new Error("Data amount must resolve to a whole byte.");
  return total / scale;
}

export function decimalGbToBytes(limitGb: string): bigint {
  return dataAmountToBytes(limitGb, "GB");
}

export function bytesToDecimalGb(bytes: bigint): string {
  if (bytes < 0n) throw new Error("Byte limit cannot be negative.");
  const whole = bytes / 1_000_000_000n;
  const fraction = (bytes % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

export function parseCanonicalBytes(value: string): bigint {
  if (!canonicalBytes.test(value)) throw new Error("Byte limit must be a canonical non-negative integer.");
  return BigInt(value);
}

export function signedByteDelta(amount: string, unit: DataUnit, direction: "add" | "reduce"): bigint {
  const bytes = dataAmountToBytes(amount, unit);
  return direction === "reduce" ? -bytes : bytes;
}

export function applyByteDelta(currentBytes: string, deltaBytes: string): string {
  const current = parseCanonicalBytes(currentBytes);
  if (!/^-?(?:0|[1-9]\d*)$/.test(deltaBytes)) throw new Error("Byte adjustment is invalid.");
  const result = current + BigInt(deltaBytes);
  if (result < 0n) throw new Error("Data allowance cannot be reduced below zero.");
  return result.toString();
}
