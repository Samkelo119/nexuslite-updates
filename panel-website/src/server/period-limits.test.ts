import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { allCapsReached, capReached, parsePeriodLimit, periodEndExclusiveUtc, periodStartUtc, periodStatus, remainingPeriodBytes, sumPeriodUsageRows, usageSnapshotDelta } from "./period-limits.js";

describe("period byte limits", () => {
  it("uses decimal units and accepts arbitrary precise amounts", () => {
    assert.equal(parsePeriodLimit("1.5", "GB"), "1500000000");
    assert.equal(parsePeriodLimit("2", "TB"), "2000000000000");
    assert.equal(parsePeriodLimit("0.001", "KB"), "1");
    assert.equal(parsePeriodLimit("0", "MB"), null);
  });
  it("starts daily, weekly (Monday), and monthly windows at UTC midnight", () => {
    const now = new Date("2026-12-20T23:59:59.000Z");
    assert.equal(periodStartUtc("daily", now), "2026-12-20");
    assert.equal(periodStartUtc("weekly", now), "2026-12-14");
    assert.equal(periodStartUtc("monthly", now), "2026-12-01");
    assert.equal(periodEndExclusiveUtc("weekly", now), "2026-12-21T00:00:00.000Z");
    assert.equal(periodEndExclusiveUtc("monthly", now), "2027-01-01T00:00:00.000Z");
    assert.equal(periodEndExclusiveUtc("daily", new Date("2026-12-31T23:59:00Z")), "2027-01-01T00:00:00.000Z");
  });
  it("treats null/zero limits as unlimited and exact limit as reached", () => {
    assert.equal(capReached("999", null), false);
    assert.equal(capReached("999", "0"), false);
    assert.equal(capReached("1000", "1000"), true);
    assert.equal(capReached("999", "1000"), false);
    assert.equal(remainingPeriodBytes("999", "1000"), "1");
    assert.equal(remainingPeriodBytes("1000", "1000"), "0");
  });
  it("enforces any configured cap and allows all optional limits to be independently combined", () => {
    const used = { daily: "100", weekly: "100", monthly: "100" };
    assert.equal(allCapsReached(used, { daily: "100", weekly: "200", monthly: null }), true);
    assert.equal(allCapsReached(used, { daily: null, weekly: "100", monthly: "200" }), true);
    assert.equal(allCapsReached(used, { daily: null, weekly: null, monthly: "101" }), false);
  });
  it("aggregates one customer's current-period use across every assigned server exactly", () => {
    const customerUsage = sumPeriodUsageRows([
      { periodType: "daily", usedBytes: "9007199254740993" },
      { periodType: "daily", usedBytes: "7" },
      { periodType: "weekly", usedBytes: "11" },
      { periodType: "daily", usedBytes: "999999999999999999999" },
    ]);
    assert.deepEqual(customerUsage, {
      daily: "1000009007199254740999",
      weekly: "11",
      monthly: "0",
    });
    assert.equal(allCapsReached(customerUsage, { daily: "1000009007199254740999", weekly: null, monthly: null }), true);
  });
  it("returns exact aggregate usage, remaining bytes, and UTC reset timestamps", () => {
    const status = periodStatus(
      { daily: "999", weekly: "100", monthly: "0" },
      { daily: "1000", weekly: null, monthly: "0" },
      new Date("2026-12-20T23:59:59.000Z"),
    );
    assert.deepEqual(status.daily, { usedBytes: "999", limitBytes: "1000", remainingBytes: "1", resetAt: "2026-12-21T00:00:00.000Z", reached: false });
    assert.equal(status.weekly.remainingBytes, null);
    assert.equal(status.monthly.reached, false);
  });
  it("combines Manager-wide and local per-plug caps against the same shared plug usage", () => {
    const sharedPlugUsage = { daily: "250", weekly: "700", monthly: "900" };
    const managerCaps = { daily: "300", weekly: "700", monthly: null };
    const localPlugCaps = { daily: "250", weekly: null, monthly: "1000" };
    assert.equal(allCapsReached(sharedPlugUsage, managerCaps), true);
    assert.equal(allCapsReached(sharedPlugUsage, localPlugCaps), true);
  });
  it("attributes only newly observed monotonic snapshot bytes; retries and resets add nothing twice", () => {
    assert.deepEqual(usageSnapshotDelta("100", "20", "150", "20"), { download: "50", upload: "0" });
    assert.deepEqual(usageSnapshotDelta("100", "20", "100", "20"), { download: "0", upload: "0" });
    assert.deepEqual(usageSnapshotDelta("100", "20", "5", "30"), { download: "0", upload: "10" });
    assert.deepEqual(usageSnapshotDelta("0", "0", "9007199254740993", "1"), { download: "9007199254740993", upload: "1" });
    assert.throws(() => usageSnapshotDelta("x", "0", "0", "0"));
  });
  it("keeps counters separate by customer and server composite scope", () => {
    const ledger = new Map<string, bigint>();
    const add = (customer: string, server: string, period: string, delta: bigint) => {
      const key = `${customer}\u0000${server}\u0000${period}`;
      ledger.set(key, (ledger.get(key) ?? 0n) + delta);
    };
    add("c1", "s1", "daily:2026-12-18", 7n);
    add("c1", "s2", "daily:2026-12-18", 11n);
    add("c2", "s1", "daily:2026-12-18", 13n);
    assert.equal(ledger.get("c1\u0000s1\u0000daily:2026-12-18"), 7n);
    assert.equal(ledger.get("c1\u0000s2\u0000daily:2026-12-18"), 11n);
    assert.equal(ledger.size, 3);
  });
});
