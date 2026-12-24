import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import mysql from "mysql2/promise";
import { periodStartUtc, USAGE_PERIODS, usageSnapshotDelta } from "./period-limits.js";
import { freePlugQuota } from "./free-plug-usage.js";

function databaseOptions() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required for the MySQL integration test.");
  const dsn = new URL(connectionString);
  const sslMode = dsn.searchParams.get("ssl") ?? dsn.searchParams.get("ssl-mode");
  const ssl = sslMode && !["false", "0", "disabled", "none"].includes(sslMode.toLowerCase())
    ? { rejectUnauthorized: true }
    : undefined;
  return {
    host: dsn.hostname,
    port: Number(dsn.port || 3306),
    user: decodeURIComponent(dsn.username),
    password: decodeURIComponent(dsn.password),
    database: decodeURIComponent(dsn.pathname.replace(/^\//, "")),
    timezone: "Z" as const,
    ssl,
    charset: "utf8mb4" as const,
  };
}

test("MySQL integration: exact TWEAKS expiry and persistent usage aggregation", async () => {
  const connection = await mysql.createConnection(databaseOptions());
  const suffix = randomUUID().replaceAll("-", "");
  const plugTable = `it_plugs_${suffix}`;
  const sessionTable = `it_sessions_${suffix}`;
  const periodTable = `it_periods_${suffix}`;
  const plugId = randomUUID();
  const sessionA = randomUUID();
  const sessionB = randomUUID();

  try {
    const [durationColumns] = await connection.execute<mysql.RowDataPacket[]>(
      `SELECT COLUMN_TYPE AS columnType, IS_NULLABLE AS nullable
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'free_plugs' AND COLUMN_NAME = 'duration_seconds'`,
    );
    assert.equal(durationColumns.length, 1, "migration 018 duration_seconds column must exist");
    assert.equal(String(durationColumns[0].columnType).toLowerCase(), "bigint unsigned");
    assert.equal(durationColumns[0].nullable, "NO");

    // MySQL temporary tables are isolated to this connection and disappear when it closes.
    // LIKE preserves the deployed schema (including duration_seconds and counter column types).
    await connection.query(`CREATE TEMPORARY TABLE \`${plugTable}\` LIKE free_plugs`);
    await connection.query(`CREATE TEMPORARY TABLE \`${sessionTable}\` LIKE free_plug_usage_sessions`);
    await connection.query(`CREATE TEMPORARY TABLE \`${periodTable}\` LIKE period_usage_totals`);

    await connection.execute(
      `INSERT INTO \`${plugTable}\` (id, name, server_id, days, duration_seconds, data_limit_gb, created_by_user_id, created_at)
       VALUES (?, ?, ?, 0, 3600, 1.00, ?, '2026-12-23 00:00:00.000')`,
      [plugId, `integration-${suffix}`, randomUUID(), randomUUID()],
    );
    const [expiryRows] = await connection.execute<mysql.RowDataPacket[]>(
      `SELECT CAST(DATE_ADD(created_at, INTERVAL duration_seconds SECOND) AS CHAR) AS expiresAt,
              TIMESTAMPDIFF(SECOND, created_at, DATE_ADD(created_at, INTERVAL duration_seconds SECOND)) AS duration,
              DATE_ADD(created_at, INTERVAL 3599 SECOND) < DATE_ADD(created_at, INTERVAL duration_seconds SECOND) AS validAt3599,
              DATE_ADD(created_at, INTERVAL 3600 SECOND) >= DATE_ADD(created_at, INTERVAL duration_seconds SECOND) AS expiredAt3600
       FROM \`${plugTable}\` WHERE id = ?`,
      [plugId],
    );
    assert.equal(expiryRows[0].expiresAt, "2026-12-23 01:00:00.000");
    assert.equal(Number(expiryRows[0].duration), 3600);
    assert.equal(Number(expiryRows[0].validAt3599), 1, "plug remains valid one second before expiry");
    assert.equal(Number(expiryRows[0].expiredAt3600), 1, "plug expires exactly at the 3600-second boundary");

    const now = new Date();
    const reportSnapshot = async (sessionId: string, downloadBytes: string, uploadBytes: string) => {
      const [priorRows] = await connection.execute<mysql.RowDataPacket[]>(
        `SELECT CAST(download_bytes AS CHAR) AS downloadBytes, CAST(upload_bytes AS CHAR) AS uploadBytes
         FROM \`${sessionTable}\` WHERE free_plug_id = ? AND usage_session_id = ?`,
        [plugId, sessionId],
      );
      const prior = priorRows[0] ?? { downloadBytes: "0", uploadBytes: "0" };
      const delta = usageSnapshotDelta(String(prior.downloadBytes), String(prior.uploadBytes), downloadBytes, uploadBytes);
      await connection.execute(
        `INSERT INTO \`${sessionTable}\` (free_plug_id, usage_session_id, download_bytes, upload_bytes)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           download_bytes = GREATEST(download_bytes, VALUES(download_bytes)),
           upload_bytes = GREATEST(upload_bytes, VALUES(upload_bytes)),
           updated_at = UTC_TIMESTAMP(3)`,
        [plugId, sessionId, downloadBytes, uploadBytes],
      );
      for (const period of USAGE_PERIODS) {
        await connection.execute(
          `INSERT INTO \`${periodTable}\` (scope_type, customer_id, server_id, scope_id, period_type, period_start, download_bytes, upload_bytes)
           VALUES ('free_plug', '', '', ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE download_bytes = download_bytes + VALUES(download_bytes), upload_bytes = upload_bytes + VALUES(upload_bytes)`,
          [plugId, period, periodStartUtc(period, now), delta.download, delta.upload],
        );
      }
    };

    // Session A: initial snapshot, an exact retry, a genuine increase in both counters,
    // then a stale/out-of-order snapshot. Session B verifies cross-session aggregation.
    await reportSnapshot(sessionA, "100", "20");
    await reportSnapshot(sessionA, "100", "20");
    await reportSnapshot(sessionA, "150", "35");
    await reportSnapshot(sessionA, "90", "25");
    await reportSnapshot(sessionB, "25", "10");

    const [sessionTotals] = await connection.execute<mysql.RowDataPacket[]>(
      `SELECT CAST(SUM(download_bytes) AS CHAR) AS downloadBytes,
              CAST(SUM(upload_bytes) AS CHAR) AS uploadBytes,
              CAST(SUM(download_bytes) + SUM(upload_bytes) AS CHAR) AS usedBytes,
              COUNT(*) AS sessionCount
       FROM \`${sessionTable}\` WHERE free_plug_id = ?`,
      [plugId],
    );
    assert.equal(String(sessionTotals[0].downloadBytes), "175");
    assert.equal(String(sessionTotals[0].uploadBytes), "45");
    assert.equal(String(sessionTotals[0].usedBytes), "220");
    assert.equal(Number(sessionTotals[0].sessionCount), 2, "retries must not create extra session rows");
    assert.deepEqual(freePlugQuota("1", String(sessionTotals[0].usedBytes)), {
      usedBytes: "220",
      dataLimitBytes: "1000000000",
      remainingBytes: "999999780",
      plugExpired: false,
    });

    const [periodTotals] = await connection.execute<mysql.RowDataPacket[]>(
      `SELECT CAST(download_bytes AS CHAR) AS downloadBytes, CAST(upload_bytes AS CHAR) AS uploadBytes
       FROM \`${periodTable}\` WHERE scope_type = 'free_plug' AND scope_id = ? AND period_type = 'daily' AND period_start = ?`,
      [plugId, periodStartUtc("daily", now)],
    );
    assert.equal(String(periodTotals[0].downloadBytes), "175");
    assert.equal(String(periodTotals[0].uploadBytes), "45");

    const [allPeriods] = await connection.execute<mysql.RowDataPacket[]>(
      `SELECT period_type AS periodType, CAST(download_bytes + upload_bytes AS CHAR) AS usedBytes
       FROM \`${periodTable}\` WHERE scope_type = 'free_plug' AND scope_id = ?`,
      [plugId],
    );
    assert.equal(allPeriods.length, 3, "each monotonic delta is recorded in daily, weekly, and monthly buckets");
    for (const row of allPeriods) assert.equal(String(row.usedBytes), "220", `${row.periodType} aggregation`);
  } finally {
    // Explicit drops aid cleanup; connection close also drops any remaining temporary tables.
    for (const table of [periodTable, sessionTable, plugTable]) {
      await connection.query(`DROP TEMPORARY TABLE IF EXISTS \`${table}\``).catch(() => undefined);
    }
    await connection.end();
  }
});
