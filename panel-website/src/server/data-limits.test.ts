import assert from "node:assert/strict";
import test from "node:test";
import { applyByteDelta, bytesToDecimalGb, dataAmountToBytes, decimalGbToBytes, signedByteDelta } from "./data-limits.js";

test("decimal data units convert exactly to bytes", () => {
  assert.equal(dataAmountToBytes("1", "KB"), 1_000n);
  assert.equal(dataAmountToBytes("1.5", "MB"), 1_500_000n);
  assert.equal(decimalGbToBytes("0.000001"), 1_000n);
  assert.equal(dataAmountToBytes("1.25", "TB"), 1_250_000_000_000n);
  assert.throws(() => dataAmountToBytes("1.0000000001", "GB"));
  assert.throws(() => dataAmountToBytes("-1", "GB"));
});

test("decimal GB storage round-trips byte-aligned limits", () => {
  for (const bytes of [0n, 1n, 1_000n, 1_234_567_890n, 1_000_000_000_000n]) {
    assert.equal(decimalGbToBytes(bytesToDecimalGb(bytes)), bytes);
  }
});

test("signed add/reduce adjustments do not underflow", () => {
  assert.equal(signedByteDelta("2", "GB", "add"), 2_000_000_000n);
  assert.equal(signedByteDelta("512", "MB", "reduce"), -512_000_000n);
  assert.equal(applyByteDelta("1000", "-500"), "500");
  assert.throws(() => applyByteDelta("1000", "-1001"));
});
