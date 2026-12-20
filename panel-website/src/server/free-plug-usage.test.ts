import assert from "node:assert/strict";
import test from "node:test";
import { decimalGbToBytes, freePlugQuota, freePlugUsageSchema, remainingBytes, totalUsedBytes } from "./free-plug-usage.js";

const valid = {
  freePlugId: "cb34f741-f6ad-4f21-9686-28ed95a05ee0",
  usageSessionId: "d15dcbfe-b344-4b80-9a0a-dfd8349d1c47",
  downloadBytes: "0",
  uploadBytes: "9223372036854775807",
};

test("free-plug usage accepts UUIDs and canonical signed-Long boundary values", () => {
  assert.equal(freePlugUsageSchema.safeParse(valid).success, true);
});

test("free-plug usage rejects noncanonical counters, out-of-range values, malformed IDs, and extra fields", () => {
  for (const downloadBytes of ["", "00", "01", "+1", "1.0", "-1", "9223372036854775808"]) {
    assert.equal(freePlugUsageSchema.safeParse({ ...valid, downloadBytes }).success, false, downloadBytes);
  }
  assert.equal(freePlugUsageSchema.safeParse({ ...valid, freePlugId: "not-a-uuid" }).success, false);
  assert.equal(freePlugUsageSchema.safeParse({ ...valid, extra: true }).success, false);
});

test("decimal GB conversion is exact through KB-scale fractions", () => {
  assert.equal(decimalGbToBytes("1"), 1_000_000_000n);
  assert.equal(decimalGbToBytes("1.25"), 1_250_000_000n);
  assert.equal(decimalGbToBytes("0.01"), 10_000_000n);
  assert.equal(decimalGbToBytes("123456789.99"), 123_456_789_990_000_000n);
  assert.equal(decimalGbToBytes("1.001"), 1_001_000_000n);
  assert.equal(decimalGbToBytes("0.000001"), 1_000n);
  assert.throws(() => decimalGbToBytes("1.0000000001"));
});

test("remaining bytes clamp at zero without losing precision", () => {
  assert.equal(remainingBytes("1.25", "250000000"), "1000000000");
  assert.equal(remainingBytes("0.01", "9999999"), "1");
  assert.equal(remainingBytes("1", "1000000000"), "0");
  assert.equal(remainingBytes("1", "9223372036854775807"), "0");
});

test("shared TWEAKS quota expires at the aggregate cap and reports remaining bytes", () => {
  assert.deepEqual(freePlugQuota("1", "999999999"), {
    usedBytes: "999999999", dataLimitBytes: "1000000000", remainingBytes: "1", plugExpired: false,
  });
  assert.equal(freePlugQuota("1", "1000000000").plugExpired, true);
  assert.equal(freePlugQuota("1", "1000000001").remainingBytes, "0");
});

test("summed usage stays exact beyond JavaScript's safe integer range", () => {
  assert.equal(totalUsedBytes("9223372036854775807", "9223372036854775807"), "18446744073709551614");
});
