import assert from "node:assert/strict";
import test from "node:test";
import { parseUsageWeekStart } from "./usage-week.js";

test("uses Monday 00:00 UTC as the default ISO week boundary", () => {
  assert.equal(
    parseUsageWeekStart(undefined, new Date("2026-12-13T17:00:00.000Z")),
    "2026-12-07 00:00:00.000",
  );
});

test("accepts a client local-week boundary expressed as an ISO instant", () => {
  assert.equal(
    parseUsageWeekStart("2026-12-06T22:00:00.000Z", new Date("2026-12-13T17:00:00.000Z")),
    "2026-12-06 22:00:00.000",
  );
});

test("rejects malformed, future, and stale week boundaries", () => {
  const now = new Date("2026-12-13T17:00:00.000Z");
  assert.equal(parseUsageWeekStart("not-a-date", now), null);
  assert.equal(parseUsageWeekStart("2026-12-14T00:00:00.000Z", now), null);
  assert.equal(parseUsageWeekStart("2026-12-01T00:00:00.000Z", now), null);
  assert.equal(parseUsageWeekStart(["2026-12-06T22:00:00.000Z"], now), null);
});
