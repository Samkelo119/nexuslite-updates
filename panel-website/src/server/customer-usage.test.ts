import assert from "node:assert/strict";
import test from "node:test";
import { customerUsageQuota, customerUsageRowId } from "./customer-usage.js";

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
