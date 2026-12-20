import assert from "node:assert/strict";
import test from "node:test";
import { parseServerDisplayUpdate } from "./server-display.js";

test("admins and owners may set FAST or SLOW display tiers", () => {
  assert.deepEqual(parseServerDisplayUpdate("admin", { speedTier: "FAST" }), { ok: true, value: { speedTier: "FAST" } });
  assert.deepEqual(parseServerDisplayUpdate("admin", { speedTier: "SLOW" }), { ok: true, value: { speedTier: "SLOW" } });
  assert.deepEqual(parseServerDisplayUpdate("owner", { speedTier: "FAST" }), { ok: true, value: { speedTier: "FAST" } });
});

test("only the owner may set or remove the server message", () => {
  assert.deepEqual(parseServerDisplayUpdate("admin", { serverMessage: "Maintenance" }), { ok: false, reason: "owner_required" });
  assert.deepEqual(parseServerDisplayUpdate("owner", { serverMessage: "  Maintenance tonight  " }), { ok: true, value: { serverMessage: "Maintenance tonight" } });
  assert.deepEqual(parseServerDisplayUpdate("owner", { serverMessage: "   " }), { ok: true, value: { serverMessage: "" } });
});

test("rejects malformed tiers, overlong messages, and empty updates", () => {
  assert.equal(parseServerDisplayUpdate("owner", { speedTier: "MEDIUM" }).ok, false);
  assert.equal(parseServerDisplayUpdate("owner", { serverMessage: "x".repeat(1001) }).ok, false);
  assert.equal(parseServerDisplayUpdate("owner", {}).ok, false);
  assert.equal(parseServerDisplayUpdate("admin", { speedTier: "SLOW", serverMessage: "not allowed" }).ok, false);
});
