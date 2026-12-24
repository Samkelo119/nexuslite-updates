import assert from "node:assert/strict";
import test from "node:test";
import { aggregateCustomerUsageWindow, customerUsageQuota, customerUsageRowId } from "./customer-usage.js";

const vpnSessionId = "cb34f741-f6ad-4f21-9686-28ed95a05ee0";

test("repeated reports in one VPN/login session resolve to the same usage row", () => {
  assert.equal(customerUsageRowId("login-session-a", vpnSessionId), customerUsageRowId("login-session-a", vpnSessionId));
});

test("separate VPN sessions and customer logins are isolated", () => {
  const first = customerUsageRowId("login-session-a", vpnSessionId);
  assert.notEqual(first, customerUsageRowId("login-session-a", "d15dcbfe-b344-4b80-9a0a-dfd8349d1c47"));
  assert.notEqual(first, customerUsageRowId("login-session-b", vpnSessionId));
  assert.match(first, /^[a-f0-9]{36}$/);
});

test("customer quota remains open below its positive cap and reaches it exactly", () => {
  assert.deepEqual(customerUsageQuota("99", "100"), {
    usedBytes: "99", dataLimitBytes: "100", remainingBytes: "1", dataLimitReached: false,
  });
  assert.deepEqual(customerUsageQuota("100", "100"), {
    usedBytes: "100", dataLimitBytes: "100", remainingBytes: "0", dataLimitReached: true,
  });
  assert.equal(customerUsageQuota("101", "100").dataLimitReached, true);
});

test("zero cap is unlimited and large byte counts are compared without precision loss", () => {
  assert.equal(customerUsageQuota("999999999999999999999", "0").dataLimitReached, false);
  assert.deepEqual(customerUsageQuota("9007199254740993", "9007199254740994"), {
    usedBytes: "9007199254740993", dataLimitBytes: "9007199254740994", remainingBytes: "1", dataLimitReached: false,
  });
});


test("usage window sums today's and prior six UTC dates, excluding older and future rows", () => {
  assert.deepEqual(aggregateCustomerUsageWindow([
    { periodStart: "2026-12-21", downloadBytes: "10", uploadBytes: "1" },
    { periodStart: "2026-12-15", downloadBytes: "20", uploadBytes: "2" },
    { periodStart: "2026-12-14", downloadBytes: "100", uploadBytes: "10" },
    { periodStart: "2026-12-22", downloadBytes: "1000", uploadBytes: "100" },
  ], "2026-12-21"), {
    daily: { downloadBytes: "10", uploadBytes: "1" },
    rollingSevenDays: { downloadBytes: "30", uploadBytes: "3", usedBytes: "33" },
  });
});

test("usage-window aggregation preserves integer precision for large counters", () => {
  const result = aggregateCustomerUsageWindow([
    { periodStart: "2026-12-21", downloadBytes: "9007199254740993", uploadBytes: "2" },
  ], "2026-12-21");
  assert.equal(result.rollingSevenDays.downloadBytes, "9007199254740993");
  assert.equal(result.rollingSevenDays.usedBytes, "9007199254740995");
});
