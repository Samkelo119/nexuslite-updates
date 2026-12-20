import assert from "node:assert/strict";
import test from "node:test";
import { ACTIVITY_RATE_HOLD_MS, measureActivitySpeeds, type ActivitySpeedSnapshot } from "./activity-speed.js";
const sample = (downloadBytes: string, uploadBytes: string, updatedAt: string) => ({ sessionId: "s1", entityId: "d1", downloadBytes, uploadBytes, updatedAt });

test("first observation establishes a baseline without inventing traffic speed", () => {
  const result = measureActivitySpeeds([sample("5000", "2000", "1970-01-01T00:00:01.000Z")], new Map(), 1_000);
  assert.deepEqual(result.rates.d1, { downloadBytesPerSecond: 0, uploadBytesPerSecond: 0 });
  assert.equal(result.snapshots.get("s1")?.downloadBytes, 5000n);
});

test("uses server counter-report timestamps and adds concurrent sessions per device", () => {
  const previous = new Map<string, ActivitySpeedSnapshot>([
    ["s1", { downloadBytes: 1000n, uploadBytes: 100n, sampledAt: 1_000 }],
    ["s2", { downloadBytes: 2000n, uploadBytes: 200n, sampledAt: 1_000 }],
  ]);
  const result = measureActivitySpeeds([
    { ...sample("6000", "1100", "1970-01-01T00:00:06.000Z"), sessionId: "s1" },
    { ...sample("4000", "1200", "1970-01-01T00:00:06.000Z"), sessionId: "s2" },
  ], previous, 10_000);
  assert.deepEqual(result.rates.d1, { downloadBytesPerSecond: 1400, uploadBytesPerSecond: 400 });
});

test("duplicate polls retain the last rate briefly, then expire it", () => {
  const previous = new Map<string, ActivitySpeedSnapshot>([["s1", { downloadBytes: 6000n, uploadBytes: 1100n, sampledAt: 6_000, rate: { downloadBytesPerSecond: 1000, uploadBytesPerSecond: 200 } }]]);
  const unchanged = sample("6000", "1100", "1970-01-01T00:00:06.000Z");
  assert.equal(measureActivitySpeeds([unchanged], previous, 10_000).rates.d1.downloadBytesPerSecond, 1000);
  assert.equal(measureActivitySpeeds([unchanged], previous, 6_000 + ACTIVITY_RATE_HOLD_MS + 1).rates.d1.downloadBytesPerSecond, 0);
});

test("counter resets do not create negative speeds and reset the baseline", () => {
  const previous = new Map<string, ActivitySpeedSnapshot>([["s1", { downloadBytes: 9000n, uploadBytes: 7000n, sampledAt: 1_000 }]]);
  const result = measureActivitySpeeds([sample("10", "20", "1970-01-01T00:00:06.000Z")], previous, 6_000);
  assert.deepEqual(result.rates.d1, { downloadBytesPerSecond: 0, uploadBytesPerSecond: 0 });
  assert.equal(result.snapshots.get("s1")?.downloadBytes, 10n);
});
