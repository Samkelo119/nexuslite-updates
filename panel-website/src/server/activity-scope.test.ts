import assert from "node:assert/strict";
import test from "node:test";
import { activityWorkspaceScope } from "./activity-scope.js";

test("Admin Activity is fixed to the authenticated Admin workspace and excludes Free Plugs", () => {
  assert.deepEqual(activityWorkspaceScope("admin", "admin-a"), {
    creatorId: "admin-a",
    includeFreePlugSessions: false,
  });
});

test("Owner Activity defaults to the Owner's own workspace and may include anonymous Free Plug sessions", () => {
  assert.deepEqual(activityWorkspaceScope("owner", "owner-a"), {
    creatorId: "owner-a",
    includeFreePlugSessions: true,
  });
});

test("unknown roles do not receive Free Plug visibility", () => {
  assert.deepEqual(activityWorkspaceScope(undefined, "user-a"), {
    creatorId: "user-a",
    includeFreePlugSessions: false,
  });
});
