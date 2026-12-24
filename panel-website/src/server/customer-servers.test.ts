import assert from "node:assert/strict";
import test from "node:test";
import { customerMaySelectServer, normalizeCustomerServerIds } from "./customer-servers.js";
import { broadcastAudienceAllowedForRole, broadcastCounts, broadcastRequestSchema, broadcastUsesAllCustomerWorkspaces, broadcastWritesCustomers, broadcastWritesFreePlugs } from "./broadcast.js";
import { ownerMayDeleteSuperAdminDirectly } from "./team-account-policy.js";
import { freePlugNoteSchema } from "./free-plug-note.js";
import { freePlugActiveSchema } from "./free-plug-validation.js";

test("normalizes duplicate customer server grants while retaining their chosen default", () => {
  assert.deepEqual(normalizeCustomerServerIds("server-a", ["server-a", "server-b", "server-a"]), ["server-a", "server-b"]);
});

test("legacy customer create and edit requests still grant their single default server", () => {
  assert.deepEqual(normalizeCustomerServerIds("server-a"), ["server-a"]);
});

test("rejects an empty grant or a default server outside the grant", () => {
  assert.equal(normalizeCustomerServerIds("server-a", []), null);
  assert.equal(normalizeCustomerServerIds("server-a", ["server-b"]), null);
});

test("customers can select only a server present in their assigned-server list", () => {
  const assigned = ["server-a", "server-b"];
  assert.equal(customerMaySelectServer("server-a", assigned), true);
  assert.equal(customerMaySelectServer("server-b", assigned), true);
  assert.equal(customerMaySelectServer("server-c", assigned), false);
});

test("broadcast audience defaults to customers and accepts only supported audiences", () => {
  assert.deepEqual(broadcastRequestSchema.parse({ message: "  hello  " }), { message: "hello", audience: "customers" });
  assert.equal(broadcastRequestSchema.parse({ message: "hello", audience: "free_plugs" }).audience, "free_plugs");
  assert.equal(broadcastRequestSchema.parse({ message: "hello", audience: "all" }).audience, "all");
  assert.equal(broadcastRequestSchema.parse({ message: "hello", audience: "all_users" }).audience, "all_users");
  assert.equal(broadcastRequestSchema.safeParse({ message: "hello", audience: "devices" }).success, false);
});

test("broadcast audience selects the intended stores and reports Free Plug reach as a proxy", () => {
  assert.equal(broadcastWritesCustomers("customers"), true);
  assert.equal(broadcastWritesFreePlugs("customers"), false);
  assert.equal(broadcastWritesCustomers("free_plugs"), false);
  assert.equal(broadcastWritesFreePlugs("free_plugs"), true);
  assert.equal(broadcastWritesCustomers("all"), true);
  assert.equal(broadcastWritesFreePlugs("all"), true);
  assert.equal(broadcastWritesCustomers("all_users"), true);
  assert.equal(broadcastWritesFreePlugs("all_users"), true);
  assert.equal(broadcastUsesAllCustomerWorkspaces("all_users"), true);
  assert.equal(broadcastUsesAllCustomerWorkspaces("all"), false);
  assert.equal(broadcastAudienceAllowedForRole("admin", "customers"), true);
  assert.equal(broadcastAudienceAllowedForRole("admin", "free_plugs"), false);
  assert.equal(broadcastAudienceAllowedForRole("admin", "all"), false);
  assert.equal(broadcastAudienceAllowedForRole("owner", "all"), true);
  assert.equal(broadcastAudienceAllowedForRole("owner", "all_users"), true);
  assert.equal(broadcastAudienceAllowedForRole("admin", "all_users"), false);
  assert.deepEqual(broadcastCounts(8, 3), { customerRecipientCount: 8, activePublicPlugCount: 3, freePlugReachProxy: 3 });
});

test("only the Owner may directly delete a Super Admin sign-in account", () => {
  assert.equal(ownerMayDeleteSuperAdminDirectly("owner", "super_admin"), true);
  assert.equal(ownerMayDeleteSuperAdminDirectly("admin", "super_admin"), false);
  assert.equal(ownerMayDeleteSuperAdminDirectly("super_admin", "super_admin"), false);
  assert.equal(ownerMayDeleteSuperAdminDirectly("owner", "admin"), false);
});

test("Free Plug notes trim whitespace, default for legacy requests, and cap at 1000 characters", () => {
  assert.equal(freePlugNoteSchema.parse(undefined), "");
  assert.equal(freePlugNoteSchema.parse("  useful note  "), "useful note");
  assert.equal(freePlugNoteSchema.parse("x".repeat(1000)).length, 1000);
  assert.equal(freePlugNoteSchema.safeParse("x".repeat(1001)).success, false);
  assert.equal(freePlugNoteSchema.safeParse(null).success, false);
});

test("Free Plug edit accepts boolean and MySQL TINYINT activity flags", () => {
  for (const [input, expected] of [[true, true], [false, false], [1, true], [0, false], ["1", true], ["0", false]] as const) {
    assert.equal(freePlugActiveSchema.parse(input), expected);
  }
  assert.equal(freePlugActiveSchema.safeParse(2).success, false);
});
