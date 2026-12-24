import assert from "node:assert/strict";
import test from "node:test";
import { durationSecondsSelect, isMissingDurationSecondsColumn } from "./free-plug-schema.js";

test("legacy free_plugs schemas fall back to their existing day duration", () => {
  assert.equal(durationSecondsSelect(false), "CAST(CAST(p.days AS UNSIGNED) * 86400 AS CHAR) AS durationSeconds");
  assert.equal(isMissingDurationSecondsColumn({ code: "ER_BAD_FIELD_ERROR", message: "Unknown column 'p.duration_seconds'" }), true);
});

test("duration-column fallback does not swallow unrelated database errors", () => {
  assert.equal(isMissingDurationSecondsColumn({ code: "ER_BAD_FIELD_ERROR", message: "Unknown column 'p.unknown_field'" }), false);
  assert.equal(isMissingDurationSecondsColumn({ code: "ER_NO_SUCH_TABLE", message: "free_plug_usage_sessions" }), false);
  assert.equal(durationSecondsSelect(true), "p.duration_seconds AS durationSeconds");
});
