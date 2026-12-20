import assert from "node:assert/strict";
import test from "node:test";
import { getOnlineActivityDeviceIds } from "./activity-presence.js";

test("only approved devices with recent reports count as online", () => {
  const online = getOnlineActivityDeviceIds(
    [
      { deviceId: "approved", status: "approved" },
      { deviceId: "pending", status: "pending" },
      { deviceId: "unregistered", status: "not_registered" },
      { deviceId: "approved-without-report", status: "approved" },
    ],
    [
      { deviceId: "approved" },
      { deviceId: "pending" },
      { deviceId: "unregistered" },
    ],
  );
  assert.deepEqual([...online], ["approved"]);
});

test("repeated reports do not double-count one device", () => {
  const online = getOnlineActivityDeviceIds(
    [{ deviceId: "approved", status: "approved" }],
    [{ deviceId: "approved" }, { deviceId: "approved" }],
  );
  assert.deepEqual([...online], ["approved"]);
});
