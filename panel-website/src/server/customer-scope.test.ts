import assert from "node:assert/strict";
import test from "node:test";
import { requestedCustomerCreatorId } from "./customer-scope.js";

test("Admin customer scope is fixed to the authenticated Admin", () => {
  assert.deepEqual(requestedCustomerCreatorId("admin", "admin-a"), { creatorId: "admin-a" });
  assert.deepEqual(requestedCustomerCreatorId("admin", "admin-a", "admin-b"), { error: "owner_access_required" });
});

test("Owner defaults to their own workspace and can select an account context", () => {
  assert.deepEqual(requestedCustomerCreatorId("owner", "owner-a"), { creatorId: "owner-a" });
  assert.deepEqual(requestedCustomerCreatorId("owner", "owner-a", "admin-b"), { creatorId: "admin-b" });
  assert.deepEqual(requestedCustomerCreatorId(undefined, "user-a", "user-b"), { error: "owner_access_required" });
});
