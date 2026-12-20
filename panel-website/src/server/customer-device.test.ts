import assert from "node:assert/strict";
import test from "node:test";
import { normalizeCustomerDeviceId } from "./customer-device.js";

test("normalizes a valid app-install UUID to lowercase canonical form", () => {
  assert.equal(
    normalizeCustomerDeviceId("  5E7424D8-B859-4C24-A6EA-8539F5E052F5  "),
    "5e7424d8-b859-4c24-a6ea-8539f5e052f5",
  );
});

test("rejects missing, malformed, and non-UUID Device IDs", () => {
  for (const value of [undefined, null, "", "abc", "5e7424d8-b859-4c24-a6ea-8539f5e052f5x", "00000000-0000-0000-0000-000000000000"]) {
    assert.equal(normalizeCustomerDeviceId(value), null);
  }
});
