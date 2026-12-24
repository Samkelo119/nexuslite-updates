import { createHash, randomUUID } from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { getPool, type RowDataPacket } from "./db.js";
import { decryptServerConfig } from "./management.js";
import { customerMaySelectServer } from "./customer-servers.js";
import { aggregateCustomerUsageWindow, customerUsageQuota, customerUsageRowId } from "./customer-usage.js";
import { normalizeCustomerDeviceId } from "./customer-device.js";
import { parseCustomerServerConfiguration } from "./customer-config.js";
import { freePlugQuota, freePlugUsageSchema } from "./free-plug-usage.js";
import { parseUsageWeekStart } from "./usage-week.js";
import { USAGE_PERIODS, allCapsReached, capReached, emptyPeriodUsage, periodStartUtc, periodEndExclusiveUtc, periodStatus, remainingPeriodBytes, sumPeriodUsageRows, usageSnapshotDelta, type PeriodCaps, type PeriodUsage } from "./period-limits.js";

const router = Router();
const deviceApiLimiter = rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: "draft-7", legacyHeaders: false, message: { error: "device_api_rate_limited" } });
// TWEAKS users often share a carrier/NAT IP, so low IP-only limits can suppress every
// user's counters. Keep an abuse ceiling, but rate-limit normal reports per VPN session.
const publicFreePlugLimiter = rateLimit({ windowMs: 60_000, limit: 3_000, standardHeaders: "draft-7", legacyHeaders: false, message: { error: "free_plug_api_rate_limited" } });
const freePlugUsageIpLimiter = rateLimit({ windowMs: 60_000, limit: 3_000, standardHeaders: "draft-7", legacyHeaders: false, message: { error: "free_plug_usage_rate_limited" } });
const freePlugUsageSessionLimiter = rateLimit({
  windowMs: 60_000,
  limit: 60,
  keyGenerator: (req) => {
    const sessionId = (req.body as { usageSessionId?: unknown } | undefined)?.usageSessionId;
    return typeof sessionId === "string" && sessionId.length <= 64 ? sessionId : "invalid-session";
  },
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "free_plug_usage_rate_limited" },
});
const noStore = (res: Response) => res.setHeader("Cache-Control", "no-store");

function periodCapsFromRow(row: RowDataPacket, prefix = ""): PeriodCaps {
  return Object.fromEntries(USAGE_PERIODS.map((period) => {
    const capitalized = `${period[0].toUpperCase()}${period.slice(1)}LimitBytes`;
    const key = prefix ? `${prefix}${capitalized}` : `${period}LimitBytes`;
    return [period, row[key] == null ? null : String(row[key])];
  })) as PeriodCaps;
}

function periodUsageFromRows(rows: readonly RowDataPacket[]): PeriodUsage {
  return sumPeriodUsageRows(rows.map((row) => ({ periodType: row.periodType, usedBytes: row.usedBytes })));
}

async function listAssignedServers(customerId: string, selectedServerId: string) {
  const [rows] = await getPool().execute<RowDataPacket[]>(
    `SELECT s.id, s.name, s.protocol, s.active, s.speed_tier AS speedTier, s.server_message AS serverMessage,
              CAST(s.daily_limit_bytes AS CHAR) AS dailyLimitBytes, CAST(s.weekly_limit_bytes AS CHAR) AS weeklyLimitBytes, CAST(s.monthly_limit_bytes AS CHAR) AS monthlyLimitBytes
     FROM customer_server_access access
     JOIN vpn_servers s ON s.id = access.server_id
     WHERE access.customer_id = ?
       AND (NOT EXISTS (SELECT 1 FROM vpn_customers c JOIN admin_users au ON au.user_id = c.created_by_user_id AND au.role = 'admin' WHERE c.id = access.customer_id)
            OR EXISTS (SELECT 1 FROM vpn_customers c JOIN admin_server_access asa ON asa.admin_user_id = c.created_by_user_id AND asa.server_id = access.server_id WHERE c.id = access.customer_id))
     ORDER BY (s.id = ?) DESC, s.active DESC, s.name ASC`,
    [customerId, selectedServerId],
  );
  const assigned = rows.map((row) => ({
    id: row.id as string, name: row.name as string, protocol: row.protocol as string, active: Boolean(row.active), speedTier: String(row.speedTier ?? "FAST"), serverMessage: String(row.serverMessage ?? ""), type: "assigned" as const,
  }));
  return assigned;
}

router.get("/free-plugs", publicFreePlugLimiter, async (_req, res) => {
  noStore(res);
  try {
    const [rows] = await getPool().query<RowDataPacket[]>(
      `SELECT p.id, p.name, p.note, p.days, p.duration_seconds AS durationSeconds, DATE_ADD(p.created_at, INTERVAL p.duration_seconds SECOND) AS expiresAt, CAST(p.data_limit_gb AS CHAR) AS dataLimitGb, p.speed_tier AS plugSpeedTier,
              CAST(p.daily_limit_bytes AS CHAR) AS dailyLimitBytes, CAST(p.weekly_limit_bytes AS CHAR) AS weeklyLimitBytes, CAST(p.monthly_limit_bytes AS CHAR) AS monthlyLimitBytes,
              CAST(manager.tweaks_daily_limit_bytes AS CHAR) AS managerDailyLimitBytes, CAST(manager.tweaks_weekly_limit_bytes AS CHAR) AS managerWeeklyLimitBytes, CAST(manager.tweaks_monthly_limit_bytes AS CHAR) AS managerMonthlyLimitBytes,
              p.server_id AS primaryServerId, fps.display_order AS displayOrder,
              s.id AS serverId, s.name AS serverName, s.protocol, s.speed_tier AS speedTier,
              s.server_message AS serverMessage, s.configuration_ciphertext AS configurationCiphertext,
              CAST(COALESCE((SELECT SUM(u.download_bytes) + SUM(u.upload_bytes)
                             FROM free_plug_usage_sessions u WHERE u.free_plug_id = p.id), 0) AS CHAR) AS usedBytes
       FROM free_plugs p
       JOIN manager_period_limits manager ON manager.setting_id = 1
       JOIN free_plug_servers fps ON fps.free_plug_id = p.id
       JOIN vpn_servers s ON s.id = fps.server_id
       WHERE p.active = TRUE AND s.active = TRUE
       ORDER BY p.name ASC, (s.id = p.server_id) DESC, fps.display_order ASC`,
    );
    const ids = [...new Set(rows.map((row) => String(row.id)))];
    const periodRows = ids.length ? (await getPool().execute<RowDataPacket[]>(
      `SELECT scope_id AS plugId, period_type AS periodType, CAST(SUM(download_bytes + upload_bytes) AS CHAR) AS usedBytes
       FROM period_usage_totals WHERE scope_type = 'free_plug' AND scope_id IN (${ids.map(() => "?").join(",")})
         AND period_start = CASE period_type WHEN 'daily' THEN UTC_DATE() WHEN 'weekly' THEN DATE_SUB(UTC_DATE(), INTERVAL WEEKDAY(UTC_DATE()) DAY) ELSE DATE_FORMAT(UTC_DATE(), '%Y-%m-01') END
       GROUP BY scope_id, period_type`, ids,
    ))[0] : [];
    const usageByPlug = new Map<string, PeriodUsage>();
    for (const row of periodRows) {
      const usage = usageByPlug.get(String(row.plugId)) ?? emptyPeriodUsage();
      const period = String(row.periodType) as keyof PeriodUsage;
      if (USAGE_PERIODS.includes(period)) usage[period] = String(row.usedBytes ?? "0");
      usageByPlug.set(String(row.plugId), usage);
    }
    const plugs = new Map<string, { id: string; name: string; note: string; days: number; expiresAt: string; dataLimitGb: string; usedBytes: string; dataLimitBytes: string; remainingBytes: string; plugExpired: boolean; periodCapReached: boolean; periodUsage: PeriodUsage; plugPeriods: ReturnType<typeof periodStatus>; managerPeriods: ReturnType<typeof periodStatus>; servers: Array<Record<string, unknown>> }>();
    for (const row of rows) {
      const dataLimitGb = String(row.dataLimitGb);
      const quota = freePlugQuota(dataLimitGb, String(row.usedBytes ?? "0"));
      const periodUsage = usageByPlug.get(String(row.id)) ?? emptyPeriodUsage();
      const plugCaps = periodCapsFromRow(row);
      const managerCaps = periodCapsFromRow(row, "manager");
      const periodCapReached = allCapsReached(periodUsage, plugCaps) || allCapsReached(periodUsage, managerCaps);
      const expiresAt = new Date(row.expiresAt as string | Date).toISOString();
      const plugExpired = quota.plugExpired || periodCapReached || Date.now() >= Date.parse(expiresAt);
      let configuration: unknown = null;
      if (!plugExpired) {
        try {
          configuration = parseCustomerServerConfiguration(String(row.protocol), decryptServerConfig(String(row.configurationCiphertext)));
        } catch {
          continue;
        }
        if (configuration === null) continue;
      }
      const entry = {
        serverId: String(row.serverId), serverName: String(row.serverName), protocol: String(row.protocol),
        speedTier: String(row.speedTier ?? "FAST"), serverMessage: String(row.serverMessage ?? ""),
        configuration: plugExpired ? null : configuration,
      };
      const plug = plugs.get(String(row.id)) ?? {
        id: String(row.id), name: String(row.name), note: String(row.note ?? ""), days: Number(row.days), expiresAt,
        dataLimitGb, ...quota, plugExpired, periodCapReached, periodUsage,
        plugPeriods: periodStatus(periodUsage, plugCaps), managerPeriods: periodStatus(periodUsage, managerCaps), servers: [],
      };
      plug.servers.push(entry);
      plugs.set(plug.id, plug);
    }
    const freePlugs = [...plugs.values()].filter((plug) => plug.servers.length > 0).map((plug) => {
      const primary = plug.servers[0];
      return { ...plug, sharedUsageBytes: plug.usedBytes, ...primary, servers: plug.servers };
    });
    res.json({ freePlugs });
  } catch {
    res.status(503).json({ error: "free_plugs_unavailable" });
  }
});

router.get("/free-plugs/sync", publicFreePlugLimiter, async (_req, res) => {
  noStore(res);
  try {
    const [rows] = await getPool().query<RowDataPacket[]>(
      `SELECT p.id, p.active AS plugActive, p.name, p.days, p.duration_seconds AS durationSeconds, p.created_at AS createdAt, p.updated_at AS plugUpdatedAt,
              CAST(p.data_limit_gb AS CHAR) AS dataLimitGb,
              CAST(p.daily_limit_bytes AS CHAR) AS dailyLimitBytes, CAST(p.weekly_limit_bytes AS CHAR) AS weeklyLimitBytes, CAST(p.monthly_limit_bytes AS CHAR) AS monthlyLimitBytes,
              CAST(manager.tweaks_daily_limit_bytes AS CHAR) AS managerDailyLimitBytes, CAST(manager.tweaks_weekly_limit_bytes AS CHAR) AS managerWeeklyLimitBytes, CAST(manager.tweaks_monthly_limit_bytes AS CHAR) AS managerMonthlyLimitBytes,
              manager.updated_at AS managerUpdatedAt, s.id AS serverId, s.active AS serverActive, s.updated_at AS serverUpdatedAt,
              CAST(COALESCE((SELECT SUM(u.download_bytes) + SUM(u.upload_bytes) FROM free_plug_usage_sessions u WHERE u.free_plug_id=p.id),0) AS CHAR) AS usedBytes
       FROM free_plugs p CROSS JOIN manager_period_limits manager
       LEFT JOIN free_plug_servers fps ON fps.free_plug_id=p.id
       LEFT JOIN vpn_servers s ON s.id=fps.server_id
       WHERE manager.setting_id=1
       ORDER BY p.id, fps.display_order, s.id`,
    );
    const ids = [...new Set(rows.map((row) => String(row.id)))];
    const periodRows = ids.length ? (await getPool().execute<RowDataPacket[]>(
      `SELECT scope_id AS plugId, period_type AS periodType,
              CAST(SUM(download_bytes) AS CHAR) AS downloadBytes,
              CAST(SUM(upload_bytes) AS CHAR) AS uploadBytes,
              CAST(SUM(download_bytes+upload_bytes) AS CHAR) AS usedBytes
       FROM period_usage_totals WHERE scope_type='free_plug' AND scope_id IN (${ids.map(() => "?").join(",")})
         AND period_start=CASE period_type WHEN 'daily' THEN UTC_DATE() WHEN 'weekly' THEN DATE_SUB(UTC_DATE(),INTERVAL WEEKDAY(UTC_DATE()) DAY) ELSE DATE_FORMAT(UTC_DATE(),'%Y-%m-01') END
       GROUP BY scope_id, period_type`, ids,
    ))[0] : [];
    const rollingRows = ids.length ? (await getPool().execute<RowDataPacket[]>(
      `SELECT scope_id AS plugId, CAST(SUM(download_bytes) AS CHAR) AS downloadBytes,
              CAST(SUM(upload_bytes) AS CHAR) AS uploadBytes,
              CAST(SUM(download_bytes+upload_bytes) AS CHAR) AS usedBytes
       FROM period_usage_totals WHERE scope_type='free_plug' AND period_type='daily'
         AND scope_id IN (${ids.map(() => "?").join(",")})
         AND period_start BETWEEN DATE_SUB(UTC_DATE(),INTERVAL 6 DAY) AND UTC_DATE()
       GROUP BY scope_id`, ids,
    ))[0] : [];
    const usageByPlug = new Map<string, PeriodUsage>();
    const directionsByPlug = new Map<string, Map<string, { downloadBytes: string; uploadBytes: string }>>();
    for (const row of periodRows) {
      const plugId = String(row.plugId);
      const usage = usageByPlug.get(plugId) ?? emptyPeriodUsage();
      const period = String(row.periodType) as keyof PeriodUsage;
      if (USAGE_PERIODS.includes(period)) usage[period] = String(row.usedBytes ?? "0");
      usageByPlug.set(plugId, usage);
      const directions = directionsByPlug.get(plugId) ?? new Map<string, { downloadBytes: string; uploadBytes: string }>();
      directions.set(period, { downloadBytes: String(row.downloadBytes ?? "0"), uploadBytes: String(row.uploadBytes ?? "0") });
      directionsByPlug.set(plugId, directions);
    }
    const rollingByPlug = new Map(rollingRows.map((row) => [String(row.plugId), {
      downloadBytes: String(row.downloadBytes ?? "0"), uploadBytes: String(row.uploadBytes ?? "0"),
      usedBytes: String(row.usedBytes ?? "0"),
    }]));
    const grouped = new Map<string, { row: RowDataPacket; activeServer: boolean; serverRevision: string }>();
    for (const row of rows) {
      const id = String(row.id);
      const current = grouped.get(id) ?? { row, activeServer: false, serverRevision: "" };
      current.activeServer ||= Boolean(row.serverActive);
      current.serverRevision += `${row.serverId ?? ""}:${row.serverActive ?? ""}:${row.serverUpdatedAt ?? ""};`;
      grouped.set(id, current);
    }
    const revisionParts: string[] = [];
    const freePlugs = [...grouped.entries()].map(([id, group]) => {
      const row = group.row;
      const usedBytes = String(row.usedBytes ?? "0");
      const quota = freePlugQuota(String(row.dataLimitGb), usedBytes);
      const periodUsage = usageByPlug.get(id) ?? emptyPeriodUsage();
      const plugCaps = periodCapsFromRow(row);
      const managerCaps = periodCapsFromRow(row, "manager");
      const periodCapReached = allCapsReached(periodUsage, plugCaps) || allCapsReached(periodUsage, managerCaps);
      const expiresAt = new Date(new Date(row.createdAt as string | Date).getTime() + Number(row.durationSeconds ?? Number(row.days) * 86400) * 1000).toISOString();
      const expired = Date.now() >= Date.parse(expiresAt);
      const plugExpired = !Boolean(row.plugActive) || !group.activeServer || quota.plugExpired || periodCapReached || expired;
      const periodDirections = directionsByPlug.get(id);
      const daily = periodDirections?.get("daily") ?? { downloadBytes: "0", uploadBytes: "0" };
      const rolling = rollingByPlug.get(id) ?? { downloadBytes: "0", uploadBytes: "0", usedBytes: "0" };
      revisionParts.push([id, row.plugActive, row.plugUpdatedAt, row.managerUpdatedAt, row.dataLimitGb, row.durationSeconds, row.days,
        row.dailyLimitBytes, row.weeklyLimitBytes, row.monthlyLimitBytes, row.managerDailyLimitBytes,
        row.managerWeeklyLimitBytes, row.managerMonthlyLimitBytes, group.serverRevision].map(String).join("|"));
      return { id, sharedUsageBytes: usedBytes, dataLimitBytes: quota.dataLimitBytes,
        remainingBytes: quota.remainingBytes, plugExpired, periodCapReached, periodUsage,
        dailyDownloadBytes: daily.downloadBytes, dailyUploadBytes: daily.uploadBytes,
        rollingSevenDaysDownloadBytes: rolling.downloadBytes, rollingSevenDaysUploadBytes: rolling.uploadBytes,
        rollingSevenDaysUsedBytes: rolling.usedBytes,
        plugPeriods: periodStatus(periodUsage, plugCaps), managerPeriods: periodStatus(periodUsage, managerCaps), expiresAt,
        available: Boolean(row.plugActive) && group.activeServer };
    });
    const revision = createHash("sha256").update(revisionParts.join("\n")).digest("hex");
    res.json({ revision, freePlugs });
  } catch {
    res.status(503).json({ error: "free_plug_sync_unavailable" });
  }
});

router.post("/free-plugs/usage", freePlugUsageIpLimiter, freePlugUsageSessionLimiter, async (req, res) => {
  noStore(res);
  const body = freePlugUsageSchema.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: "invalid_free_plug_usage" }); return; }
  const connection = await getPool().getConnection();
  try {
    await connection.beginTransaction();
    const [plugs] = await connection.execute<RowDataPacket[]>(
      `SELECT p.id, p.active, CAST(p.data_limit_gb AS CHAR) AS dataLimitGb,
              CAST(p.daily_limit_bytes AS CHAR) AS dailyLimitBytes, CAST(p.weekly_limit_bytes AS CHAR) AS weeklyLimitBytes, CAST(p.monthly_limit_bytes AS CHAR) AS monthlyLimitBytes,
              CAST(m.tweaks_daily_limit_bytes AS CHAR) AS managerDailyLimitBytes, CAST(m.tweaks_weekly_limit_bytes AS CHAR) AS managerWeeklyLimitBytes, CAST(m.tweaks_monthly_limit_bytes AS CHAR) AS managerMonthlyLimitBytes
       FROM free_plugs p JOIN manager_period_limits m ON m.setting_id=1 WHERE p.id = ? LIMIT 1 FOR UPDATE`,
      [body.data.freePlugId],
    );
    const plug = plugs[0];
    if (!plug) { await connection.rollback(); res.status(404).json({ error: "free_plug_not_found" }); return; }
    const [priorRows] = await connection.execute<RowDataPacket[]>(
      `SELECT CAST(download_bytes AS CHAR) AS downloadBytes, CAST(upload_bytes AS CHAR) AS uploadBytes
       FROM free_plug_usage_sessions WHERE free_plug_id=? AND usage_session_id=? FOR UPDATE`,
      [body.data.freePlugId, body.data.usageSessionId],
    );
    const prior = priorRows[0];
    const delta = usageSnapshotDelta(String(prior?.downloadBytes ?? "0"), String(prior?.uploadBytes ?? "0"), body.data.downloadBytes, body.data.uploadBytes);
    await connection.execute(
      `INSERT INTO free_plug_usage_sessions (free_plug_id, usage_session_id, download_bytes, upload_bytes)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         download_bytes = GREATEST(download_bytes, VALUES(download_bytes)),
         upload_bytes = GREATEST(upload_bytes, VALUES(upload_bytes)),
         updated_at = UTC_TIMESTAMP(3)`,
      [body.data.freePlugId, body.data.usageSessionId, body.data.downloadBytes, body.data.uploadBytes],
    );
    const now = new Date();
    for (const period of USAGE_PERIODS) {
      await connection.execute(
        `INSERT INTO period_usage_totals(scope_type,customer_id,server_id,scope_id,period_type,period_start,download_bytes,upload_bytes)
         VALUES('free_plug','','',?,?,?, ?,?)
         ON DUPLICATE KEY UPDATE download_bytes=download_bytes+VALUES(download_bytes), upload_bytes=upload_bytes+VALUES(upload_bytes)`,
        [body.data.freePlugId, period, periodStartUtc(period, now), delta.download, delta.upload],
      );
    }
    const [totals] = await connection.execute<RowDataPacket[]>(
      `SELECT CAST(COALESCE(SUM(download_bytes) + SUM(upload_bytes), 0) AS CHAR) AS usedBytes
       FROM free_plug_usage_sessions WHERE free_plug_id = ?`, [body.data.freePlugId],
    );
    const quota = freePlugQuota(String(plug.dataLimitGb), String(totals[0]?.usedBytes ?? "0"));
    const [periodRows] = await connection.execute<RowDataPacket[]>(
      `SELECT period_type AS periodType, CAST(SUM(download_bytes+upload_bytes) AS CHAR) AS usedBytes
       FROM period_usage_totals WHERE scope_type='free_plug' AND scope_id=? AND period_start=
       CASE period_type WHEN 'daily' THEN UTC_DATE() WHEN 'weekly' THEN DATE_SUB(UTC_DATE(),INTERVAL WEEKDAY(UTC_DATE()) DAY) ELSE DATE_FORMAT(UTC_DATE(),'%Y-%m-01') END GROUP BY period_type`,
      [body.data.freePlugId],
    );
    const periodUsage = periodUsageFromRows(periodRows);
    const plugCaps = periodCapsFromRow(plug);
    const managerCaps = periodCapsFromRow(plug, "manager");
    const periodCapReached = allCapsReached(periodUsage, plugCaps) || allCapsReached(periodUsage, managerCaps);
    const plugExpired = Number(plug.active) !== 1 || quota.plugExpired || periodCapReached;
    await connection.commit();
    res.json({ ok: true, ...quota, sharedUsageBytes: quota.usedBytes, plugExpired, periodCapReached, periodUsage, plugPeriods: periodStatus(periodUsage, plugCaps), managerPeriods: periodStatus(periodUsage, managerCaps) });
  } catch {
    await connection.rollback().catch(() => undefined);
    res.status(503).json({ error: "free_plug_usage_unavailable" });
  } finally {
    connection.release();
  }
});

router.get("/free-plugs/messages", publicFreePlugLimiter, async (req, res) => {
  noStore(res);
  const query = z.object({ freePlugId: z.string().uuid() }).safeParse(req.query);
  if (!query.success) { res.status(400).json({ error: "invalid_free_plug_id" }); return; }
  try {
    const [plugs] = await getPool().execute<RowDataPacket[]>(
      `SELECT p.id FROM free_plugs p
       WHERE p.id = ? AND p.active = TRUE
         AND EXISTS (SELECT 1 FROM free_plug_servers fps JOIN vpn_servers s ON s.id = fps.server_id WHERE fps.free_plug_id = p.id AND s.active = TRUE)
       LIMIT 1`,
      [query.data.freePlugId],
    );
    if (!plugs[0]) { res.status(404).json({ error: "free_plug_not_found" }); return; }
    const [rows] = await getPool().execute<RowDataPacket[]>(
      `SELECT id, message_text AS message, sender_role AS senderRole, created_at AS createdAt
       FROM free_plug_messages ORDER BY created_at DESC LIMIT 50`,
    );
    res.json({ messages: rows });
  } catch {
    res.status(503).json({ error: "free_plug_messages_unavailable" });
  }
});

router.use("/customer", deviceApiLimiter);

// Tiny policy/config revision check for frequent Nexus Lite polling. Full encrypted
// configurations are downloaded only after this revision changes.
router.get("/customer/sync", async (req, res) => {
  noStore(res);
  const deviceId = normalizeCustomerDeviceId(req.get("x-device-id"));
  if (!deviceId) { res.status(401).json({ error: "invalid_device_id" }); return; }
  try {
    const [bans] = await getPool().execute<RowDataPacket[]>("SELECT device_id FROM banned_devices WHERE device_id = ? LIMIT 1", [deviceId]);
    if (bans.length) { res.status(403).json({ error: "device_banned" }); return; }
    const [rows] = await getPool().execute<RowDataPacket[]>(
      `SELECT c.id AS customerId, c.active AS customerActive, c.server_id AS serverId,
              c.expires_at AS expiresAt, CAST(c.data_limit_bytes AS CHAR) AS dataLimitBytes,
              c.updated_at AS customerUpdatedAt, s.protocol, s.active AS serverActive,
              s.updated_at AS serverUpdatedAt, manager.updated_at AS managerUpdatedAt,
              CAST(COALESCE((SELECT SUM(u.download_bytes) + SUM(u.upload_bytes)
                             FROM customer_usage_sessions u WHERE u.customer_id = c.id), 0) AS CHAR) AS usedBytes
       FROM vpn_customers c JOIN vpn_servers s ON s.id = c.server_id
       JOIN manager_period_limits manager ON manager.setting_id = 1
       WHERE c.device_id = ? LIMIT 1`, [deviceId],
    );
    const customer = rows[0];
    if (!customer) { res.json({ state: "unassigned", revision: "unassigned" }); return; }
    const [grants] = await getPool().execute<RowDataPacket[]>(
      "SELECT server_id AS serverId FROM customer_server_access WHERE customer_id = ? ORDER BY server_id",
      [customer.customerId],
    );
    const grantRevision = grants.map((row) => String(row.serverId)).join(",");
    const revision = createHash("sha256").update([customer.customerId, customer.customerActive, customer.serverId, customer.protocol,
      customer.expiresAt, customer.dataLimitBytes, customer.usedBytes, customer.customerUpdatedAt,
      customer.serverActive, customer.serverUpdatedAt, customer.managerUpdatedAt, grantRevision].map(String).join("|")).digest("hex");
    res.json({ state: "assigned", revision });
  } catch {
    res.status(503).json({ error: "customer_sync_unavailable" });
  }
});

router.post("/customer/login", async (_req, res) => {
  noStore(res);
  res.status(410).json({ error: "customer_login_disabled", message: "Customer access is now linked by the Device ID shown in Nexus Lite Settings." });
});

async function requireCustomer(req: Request, res: Response, next: NextFunction): Promise<void> {
  noStore(res);
  const deviceId = normalizeCustomerDeviceId(req.get("x-device-id"));
  if (!deviceId) { res.status(401).json({ error: "invalid_device_id" }); return; }
  try {
    const [bans] = await getPool().execute<RowDataPacket[]>("SELECT device_id FROM banned_devices WHERE device_id = ? LIMIT 1", [deviceId]);
    if (bans.length) { res.status(403).json({ error: "device_banned" }); return; }
    const [rows] = await getPool().execute<RowDataPacket[]>(
      `SELECT c.id AS customerId, c.name AS customerName, c.note, c.server_id AS serverId, c.expires_at AS customerExpiresAt,
              CAST(c.data_limit_bytes AS CHAR) AS dataLimitBytes,
              CAST(COALESCE((SELECT SUM(u.download_bytes) + SUM(u.upload_bytes)
                             FROM customer_usage_sessions u WHERE u.customer_id = c.id), 0) AS CHAR) AS usedBytes,
              c.active AS customerActive, s.name AS serverName, s.protocol, s.active AS serverActive,
              s.speed_tier AS speedTier, s.server_message AS serverMessage,
              s.configuration_ciphertext AS configurationCiphertext,
              CAST(s.daily_limit_bytes AS CHAR) AS dailyLimitBytes, CAST(s.weekly_limit_bytes AS CHAR) AS weeklyLimitBytes, CAST(s.monthly_limit_bytes AS CHAR) AS monthlyLimitBytes
       FROM vpn_customers c
       JOIN vpn_servers s ON s.id = c.server_id
       WHERE c.device_id = ? LIMIT 1`,
      [deviceId],
    );
    const customer = rows[0];
    if (!customer) { res.status(404).json({ error: "device_assignment_not_found" }); return; }
    if (!customer.customerActive || new Date(customer.customerExpiresAt as string | Date).getTime() <= Date.now()) {
      res.status(403).json({ error: "customer_assignment_inactive" }); return;
    }
    const quota = customerUsageQuota(String(customer.usedBytes ?? "0"), String(customer.dataLimitBytes ?? "0"));
    const usageReportingRequest = (req.path.endsWith("/customer/usage") && (req.method === "GET" || req.method === "POST")) || req.path.endsWith("/customer/server/select");
    const serverChoicesRequest = req.method === "GET" && req.path.endsWith("/customer/server-configs");
    // Period totals only include deltas recorded after migration 016; never infer them from legacy cumulative snapshots.
    // Manager caps aggregate this customer's usage across every assigned server.
    const [managerRows] = await getPool().execute<RowDataPacket[]>(
      `SELECT CAST(customer_daily_limit_bytes AS CHAR) AS dailyLimitBytes,
              CAST(customer_weekly_limit_bytes AS CHAR) AS weeklyLimitBytes,
              CAST(customer_monthly_limit_bytes AS CHAR) AS monthlyLimitBytes
       FROM manager_period_limits WHERE setting_id = 1 LIMIT 1`,
    );
    const [periodRows] = await getPool().execute<RowDataPacket[]>(
      `SELECT period_type AS periodType, CAST(SUM(download_bytes + upload_bytes) AS CHAR) AS usedBytes
       FROM period_usage_totals WHERE scope_type = 'customer_server' AND customer_id = ?
         AND period_start = CASE period_type WHEN 'daily' THEN UTC_DATE() WHEN 'weekly' THEN DATE_SUB(UTC_DATE(), INTERVAL WEEKDAY(UTC_DATE()) DAY) ELSE DATE_FORMAT(UTC_DATE(), '%Y-%m-01') END
       GROUP BY period_type`, [customer.customerId]);
    const periodUsage = periodUsageFromRows(periodRows);
    const managerCaps = periodCapsFromRow(managerRows[0] ?? {} as RowDataPacket);
    const managerPeriodCapReached = allCapsReached(periodUsage, managerCaps);
    const serverCaps = periodCapsFromRow(customer);
    const [serverPeriodRows] = await getPool().execute<RowDataPacket[]>(
      `SELECT period_type AS periodType, CAST(SUM(download_bytes + upload_bytes) AS CHAR) AS usedBytes
       FROM period_usage_totals WHERE scope_type='customer_server' AND customer_id=? AND server_id=?
         AND period_start=CASE period_type WHEN 'daily' THEN UTC_DATE() WHEN 'weekly' THEN DATE_SUB(UTC_DATE(),INTERVAL WEEKDAY(UTC_DATE()) DAY) ELSE DATE_FORMAT(UTC_DATE(),'%Y-%m-01') END
       GROUP BY period_type`, [customer.customerId, customer.serverId]);
    const serverPeriodUsage = periodUsageFromRows(serverPeriodRows);
    const serverPeriodCapReached = USAGE_PERIODS.some((period) => capReached(serverPeriodUsage[period], serverCaps[period]));
    const blocked = quota.dataLimitReached || managerPeriodCapReached || serverPeriodCapReached;
    if (!usageReportingRequest && !(serverChoicesRequest && serverPeriodCapReached && !quota.dataLimitReached && !managerPeriodCapReached) && blocked) {
      res.status(403).json({ error: managerPeriodCapReached ? "customer_manager_period_limit_reached" : serverPeriodCapReached ? "customer_server_period_limit_reached" : "customer_data_limit_reached", ...quota, periodUsage, managerPeriodCapReached, serverPeriodCapReached, managerPeriodStatus: periodStatus(periodUsage, managerCaps), serverPeriodStatus: periodStatus(serverPeriodUsage, serverCaps) }); return;
    }
    customer.periodUsage = periodUsage;
    customer.periodCapReached = managerPeriodCapReached || serverPeriodCapReached;
    customer.managerPeriodCapReached = managerPeriodCapReached;
    customer.serverPeriodCapReached = serverPeriodCapReached;
    customer.managerCaps = managerCaps;
    customer.managerPeriodStatus = periodStatus(periodUsage, managerCaps);
    customer.serverPeriodStatus = periodStatus(serverPeriodUsage, serverCaps);
    await getPool().execute("UPDATE vpn_customers SET last_seen_at = UTC_TIMESTAMP(3) WHERE id = ?", [customer.customerId]);
    res.locals.customer = customer;
    res.locals.customerUsageQuota = quota;
    next();
  } catch {
    res.status(503).json({ error: "customer_session_unavailable" });
  }
}

router.get("/customer/assignment", requireCustomer, async (_req, res) => {
  noStore(res);
  const customer = res.locals.customer as RowDataPacket;
  const quota = res.locals.customerUsageQuota as ReturnType<typeof customerUsageQuota>;
  try {
    const serverChoices = await listAssignedServers(customer.customerId as string, customer.serverId as string);
    if (!customer.serverActive || !serverChoices.some((server) =>
      server.active && (server.id === customer.serverId || ("serverId" in server && server.serverId === customer.serverId)),
    )) {
      res.status(409).json({ error: "selected_server_unavailable", customerName: customer.customerName, serverId: customer.serverId, serverName: customer.serverName, protocol: customer.protocol, speedTier: customer.speedTier ?? "FAST", serverMessage: customer.serverMessage ?? "", expiresAt: customer.customerExpiresAt, dataLimitBytes: customer.dataLimitBytes, note: customer.note ?? "", serverChoices });
      return;
    }
    if ((customer.protocol !== "vless" && customer.protocol !== "v2ray/tcp" && customer.protocol !== "vless_proxy" && customer.protocol !== "ssh" && customer.protocol !== "tls_sni") || !customer.configurationCiphertext) {
      res.status(422).json({ error: "server_configuration_unavailable", customerName: customer.customerName, serverId: customer.serverId, serverName: customer.serverName, protocol: customer.protocol, speedTier: customer.speedTier ?? "FAST", serverMessage: customer.serverMessage ?? "", expiresAt: customer.customerExpiresAt, dataLimitBytes: customer.dataLimitBytes, note: customer.note ?? "", serverChoices });
      return;
    }
    const configuration = parseCustomerServerConfiguration(customer.protocol, decryptServerConfig(customer.configurationCiphertext as string));
    if (configuration === null) {
      res.status(503).json({ error: "server_configuration_unavailable" });
      return;
    }
    res.json({
      customerName: customer.customerName,
      serverId: customer.serverId,
      serverName: customer.serverName,
      protocol: customer.protocol,
      speedTier: customer.speedTier ?? "FAST",
      serverMessage: customer.serverMessage ?? "",
      expiresAt: customer.customerExpiresAt,
      dataLimitBytes: customer.dataLimitBytes,
      usedBytes: quota.usedBytes,
      remainingBytes: quota.remainingBytes,
      note: customer.note ?? "",
      serverChoices,
      configuration,
    });
  } catch {
    res.status(503).json({ error: "server_configuration_unavailable" });
  }
});

router.get("/customer/server-configs", requireCustomer, async (_req, res) => {
  noStore(res);
  const customer = res.locals.customer as RowDataPacket;
  try {
    const [rows] = await getPool().execute<RowDataPacket[]>(
      `SELECT s.id AS serverId, s.name AS serverName, s.protocol, s.speed_tier AS speedTier, s.server_message AS serverMessage,
              s.configuration_ciphertext AS configurationCiphertext,
              CAST(s.daily_limit_bytes AS CHAR) AS dailyLimitBytes, CAST(s.weekly_limit_bytes AS CHAR) AS weeklyLimitBytes, CAST(s.monthly_limit_bytes AS CHAR) AS monthlyLimitBytes,
              CAST(COALESCE((SELECT SUM(t.download_bytes + t.upload_bytes) FROM period_usage_totals t WHERE t.scope_type='customer_server' AND t.customer_id=? AND t.server_id=s.id AND t.period_type='daily' AND t.period_start=UTC_DATE()),0) AS CHAR) AS dailyUsedBytes,
              CAST(COALESCE((SELECT SUM(t.download_bytes + t.upload_bytes) FROM period_usage_totals t WHERE t.scope_type='customer_server' AND t.customer_id=? AND t.server_id=s.id AND t.period_type='weekly' AND t.period_start=DATE_SUB(UTC_DATE(), INTERVAL WEEKDAY(UTC_DATE()) DAY)),0) AS CHAR) AS weeklyUsedBytes,
              CAST(COALESCE((SELECT SUM(t.download_bytes + t.upload_bytes) FROM period_usage_totals t WHERE t.scope_type='customer_server' AND t.customer_id=? AND t.server_id=s.id AND t.period_type='monthly' AND t.period_start=DATE_FORMAT(UTC_DATE(), '%Y-%m-01')),0) AS CHAR) AS monthlyUsedBytes
       FROM customer_server_access access
       JOIN vpn_servers s ON s.id = access.server_id
       WHERE access.customer_id = ? AND s.active = TRUE
         AND (NOT EXISTS (SELECT 1 FROM vpn_customers c JOIN admin_users au ON au.user_id = c.created_by_user_id AND au.role = 'admin' WHERE c.id = access.customer_id)
              OR EXISTS (SELECT 1 FROM vpn_customers c JOIN admin_server_access asa ON asa.admin_user_id = c.created_by_user_id AND asa.server_id = access.server_id WHERE c.id = access.customer_id))
         AND s.protocol IN ('vless', 'v2ray/tcp', 'vless_proxy', 'ssh', 'tls_sni')
         AND s.configuration_ciphertext IS NOT NULL
       ORDER BY s.name ASC`,
      [customer.customerId, customer.customerId, customer.customerId, customer.customerId],
    );
    const servers = rows.flatMap((server) => {
      if (USAGE_PERIODS.some((p) => capReached(String(server[`${p}UsedBytes`] ?? "0"), server[`${p}LimitBytes`] as string | null))) return [];
      try {
        const configuration = parseCustomerServerConfiguration(
          server.protocol as string,
          decryptServerConfig(server.configurationCiphertext as string),
        );
        return configuration === null ? [] : [{
          serverId: server.serverId,
          serverName: server.serverName,
          protocol: server.protocol,
          speedTier: String(server.speedTier ?? "FAST"),
          serverMessage: String(server.serverMessage ?? ""),
          configuration,
        }];
      } catch {
        return [];
      }
    });
    res.json({ servers });
  } catch {
    res.status(503).json({ error: "server_configurations_unavailable" });
  }
});

router.post("/customer/server/select", requireCustomer, async (req, res) => {
  noStore(res);
  const customer = res.locals.customer as RowDataPacket;
  const quota = res.locals.customerUsageQuota as ReturnType<typeof customerUsageQuota>;
  const serverId = typeof req.body?.serverId === "string" ? req.body.serverId : "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(serverId)) {
    res.status(400).json({ error: "invalid_server_selection" });
    return;
  }
  if (quota.dataLimitReached || customer.managerPeriodCapReached) {
    res.status(403).json({ error: customer.managerPeriodCapReached ? "customer_manager_period_limit_reached" : "customer_data_limit_reached", ...quota, periodUsage: customer.periodUsage });
    return;
  }
  const connection = await getPool().getConnection();
  try {
    await connection.beginTransaction();
    const [customerRows] = await connection.execute<RowDataPacket[]>(
      "SELECT id, active, expires_at AS expiresAt FROM vpn_customers WHERE id = ? FOR UPDATE",
      [customer.customerId],
    );
    const currentCustomer = customerRows[0];
    if (!currentCustomer || !currentCustomer.active || new Date(currentCustomer.expiresAt as string | Date).getTime() <= Date.now()) {
      await connection.rollback();
      res.status(403).json({ error: "customer_assignment_inactive" });
      return;
    }
    const [plugRows] = await connection.execute<RowDataPacket[]>(
      "SELECT p.server_id AS serverId FROM free_plugs p JOIN vpn_servers s ON s.id = p.server_id WHERE p.id = ? AND p.active = TRUE AND s.active = TRUE", [serverId],
    );
    const selectedServerId = plugRows[0]?.serverId as string | undefined ?? serverId;
    const [accessRows] = await connection.execute<RowDataPacket[]>(
      `SELECT access.server_id AS serverId FROM customer_server_access access
       WHERE access.customer_id = ? AND (NOT EXISTS (SELECT 1 FROM vpn_customers c JOIN admin_users au ON au.user_id = c.created_by_user_id AND au.role = 'admin' WHERE c.id = access.customer_id)
       OR EXISTS (SELECT 1 FROM vpn_customers c JOIN admin_server_access asa ON asa.admin_user_id = c.created_by_user_id AND asa.server_id = access.server_id WHERE c.id = access.customer_id)) FOR UPDATE`,
      [customer.customerId],
    );
    const assignedServerIds = accessRows.map((row) => row.serverId as string);
    if (!plugRows[0] && !customerMaySelectServer(serverId, assignedServerIds)) {
      await connection.rollback();
      res.status(403).json({ error: "server_not_assigned_or_inactive" });
      return;
    }
    const [serverRows] = await connection.execute<RowDataPacket[]>(
      `SELECT id AS serverId, name AS serverName, protocol, active AS serverActive,
              speed_tier AS speedTier, server_message AS serverMessage,
              CAST(daily_limit_bytes AS CHAR) AS dailyLimitBytes, CAST(weekly_limit_bytes AS CHAR) AS weeklyLimitBytes, CAST(monthly_limit_bytes AS CHAR) AS monthlyLimitBytes,
              configuration_ciphertext AS configurationCiphertext
       FROM vpn_servers WHERE id = ? FOR UPDATE`,
      [selectedServerId],
    );
    const selected = serverRows[0];
    if (!selected || !selected.serverActive) {
      await connection.rollback();
      res.status(403).json({ error: "server_not_assigned_or_inactive" });
      return;
    }
    // The target is checked only after it has been resolved; this permits switching away from the exhausted current server.
    const [usageRows] = await connection.execute<RowDataPacket[]>(
      `SELECT period_type AS periodType, CAST(SUM(download_bytes + upload_bytes) AS CHAR) AS usedBytes FROM period_usage_totals
       WHERE scope_type = 'customer_server' AND customer_id = ? AND server_id = ? AND period_start =
       CASE period_type WHEN 'daily' THEN UTC_DATE() WHEN 'weekly' THEN DATE_SUB(UTC_DATE(), INTERVAL WEEKDAY(UTC_DATE()) DAY) ELSE DATE_FORMAT(UTC_DATE(), '%Y-%m-01') END GROUP BY period_type`,
      [customer.customerId, selectedServerId]);
    const targetUsage: Record<string,string> = { daily: "0", weekly: "0", monthly: "0" };
    for (const row of usageRows) targetUsage[String(row.periodType)] = String(row.usedBytes ?? "0");
    if (USAGE_PERIODS.some((p) => capReached(targetUsage[p], selected[`${p}LimitBytes`] as string | null))) {
      await connection.rollback(); res.status(403).json({ error: "customer_server_period_limit_reached", serverId: selectedServerId, periodUsage: targetUsage }); return;
    }
    if ((selected.protocol !== "vless" && selected.protocol !== "v2ray/tcp" && selected.protocol !== "vless_proxy" && selected.protocol !== "ssh" && selected.protocol !== "tls_sni") || !selected.configurationCiphertext) {
      await connection.rollback();
      res.status(422).json({ error: "server_configuration_unavailable" });
      return;
    }
    const configuration = parseCustomerServerConfiguration(selected.protocol, decryptServerConfig(selected.configurationCiphertext as string));
    if (configuration === null) {
      await connection.rollback();
      res.status(503).json({ error: "server_configuration_unavailable" });
      return;
    }
    await connection.execute("UPDATE vpn_customers SET server_id = ? WHERE id = ?", [selectedServerId, customer.customerId]);
    await connection.commit();
    const serverChoices = await listAssignedServers(customer.customerId as string, selectedServerId);
    res.json({
      customerName: customer.customerName,
      serverId: selectedServerId,
      serverName: selected.serverName,
      protocol: selected.protocol,
      speedTier: selected.speedTier ?? "FAST",
      serverMessage: selected.serverMessage ?? "",
      expiresAt: customer.customerExpiresAt,
      dataLimitBytes: customer.dataLimitBytes,
      usedBytes: quota.usedBytes,
      remainingBytes: quota.remainingBytes,
      note: customer.note ?? "",
      serverChoices,
      periodUsage: targetUsage,
      periodCapReached: false,
      configuration,
    });
  } catch {
    await connection.rollback().catch(() => undefined);
    res.status(503).json({ error: "server_configuration_unavailable" });
  } finally {
    connection.release();
  }
});

router.get("/customer/messages", requireCustomer, async (_req, res) => {
  noStore(res);
  const customer = res.locals.customer as RowDataPacket;
  try {
    const [rows] = await getPool().execute<RowDataPacket[]>(
      `SELECT id, message_text AS message, sender_role AS senderRole,
              created_at AS createdAt, read_at AS readAt
       FROM customer_messages WHERE customer_id = ?
       ORDER BY created_at DESC LIMIT 50`,
      [customer.customerId],
    );
    res.json({ messages: rows.map((row) => ({ ...row, isRead: row.readAt !== null })) });
  } catch {
    res.status(503).json({ error: "customer_messages_unavailable" });
  }
});

router.get("/customer/usage", requireCustomer, async (_req, res) => {
  noStore(res);
  const customer = res.locals.customer as RowDataPacket;
  try {
    const [totals] = await getPool().execute<RowDataPacket[]>(
      `SELECT CAST(COALESCE(SUM(download_bytes),0) AS CHAR) AS downloadBytes, CAST(COALESCE(SUM(upload_bytes),0) AS CHAR) AS uploadBytes
       FROM customer_usage_sessions WHERE customer_id = ?`, [customer.customerId]);
    const [selectedTotals] = await getPool().execute<RowDataPacket[]>(
      `SELECT CAST(COALESCE(SUM(download_bytes),0) AS CHAR) AS downloadBytes, CAST(COALESCE(SUM(upload_bytes),0) AS CHAR) AS uploadBytes
       FROM customer_usage_sessions WHERE customer_id = ? AND server_id = ?`, [customer.customerId, customer.serverId]);
    const [periodRows] = await getPool().execute<RowDataPacket[]>(
      `SELECT period_type AS periodType, CAST(SUM(download_bytes) AS CHAR) AS downloadBytes, CAST(SUM(upload_bytes) AS CHAR) AS uploadBytes
       FROM period_usage_totals WHERE scope_type='customer_server' AND customer_id=? AND server_id=?
       AND period_start = CASE period_type WHEN 'daily' THEN UTC_DATE() WHEN 'weekly' THEN DATE_SUB(UTC_DATE(), INTERVAL WEEKDAY(UTC_DATE()) DAY) ELSE DATE_FORMAT(UTC_DATE(), '%Y-%m-01') END GROUP BY period_type`, [customer.customerId, customer.serverId]);
    // Display windows deliberately aggregate every assigned server. The daily buckets preserve exact UTC-day usage;
    // summing today plus the previous six dates makes the UI's "7 days" a rolling seven-day window, not week-to-date.
    const [dailyRows] = await getPool().execute<RowDataPacket[]>(
      `SELECT period_start AS periodStart, CAST(SUM(download_bytes) AS CHAR) AS downloadBytes, CAST(SUM(upload_bytes) AS CHAR) AS uploadBytes
       FROM period_usage_totals WHERE scope_type='customer_server' AND customer_id=? AND period_type='daily'
         AND period_start BETWEEN DATE_SUB(UTC_DATE(), INTERVAL 6 DAY) AND UTC_DATE() GROUP BY period_start`, [customer.customerId]);
    const today = new Date().toISOString().slice(0, 10);
    const { daily, rollingSevenDays } = aggregateCustomerUsageWindow(dailyRows.map((row) => ({
      periodStart: row.periodStart as string | Date,
      downloadBytes: String(row.downloadBytes ?? "0"),
      uploadBytes: String(row.uploadBytes ?? "0"),
    })), today);
    const usage: Record<string,{downloadBytes:string;uploadBytes:string}> = { daily:{downloadBytes:'0',uploadBytes:'0'}, weekly:{downloadBytes:'0',uploadBytes:'0'}, monthly:{downloadBytes:'0',uploadBytes:'0'} };
    for (const row of periodRows) usage[String(row.periodType)] = {downloadBytes:String(row.downloadBytes),uploadBytes:String(row.uploadBytes)};
    const limits: Record<string, string | null> = { daily: customer.dailyLimitBytes as string|null, weekly: customer.weeklyLimitBytes as string|null, monthly: customer.monthlyLimitBytes as string|null };
    const periods = Object.fromEntries(USAGE_PERIODS.map((p) => { const used=(BigInt(usage[p].downloadBytes)+BigInt(usage[p].uploadBytes)).toString(); return [p,{...usage[p],usedBytes:used,limitBytes:limits[p],remainingBytes:remainingPeriodBytes(used,limits[p]),resetAt:periodEndExclusiveUtc(p as any,new Date()),reached:capReached(used,limits[p])}]; }));
    const downloadBytes=String(totals[0]?.downloadBytes??'0'), uploadBytes=String(totals[0]?.uploadBytes??'0');
    res.json({ serverId: customer.serverId, downloadBytes: String(selectedTotals[0]?.downloadBytes ?? "0"), uploadBytes: String(selectedTotals[0]?.uploadBytes ?? "0"), lifetimeUsedBytes:(BigInt(downloadBytes)+BigInt(uploadBytes)).toString(), allServersDownloadBytes: downloadBytes, allServersUploadBytes: uploadBytes, dailyDownloadBytes: daily.downloadBytes, dailyUploadBytes: daily.uploadBytes, weeklyDownloadBytes: rollingSevenDays.downloadBytes.toString(), weeklyUploadBytes: rollingSevenDays.uploadBytes.toString(), rollingSevenDays: { downloadBytes: rollingSevenDays.downloadBytes.toString(), uploadBytes: rollingSevenDays.uploadBytes.toString(), usedBytes: (rollingSevenDays.downloadBytes + rollingSevenDays.uploadBytes).toString() }, periods, managerPeriodUsage: customer.periodUsage, managerPeriods: customer.managerPeriodStatus, serverPeriodCapReached: customer.serverPeriodCapReached, managerPeriodCapReached: customer.managerPeriodCapReached, ...customerUsageQuota((BigInt(downloadBytes)+BigInt(uploadBytes)).toString(),String(customer.dataLimitBytes??'0')) });
  } catch { res.status(503).json({ error: "customer_usage_unavailable" }); }
});

router.post("/customer/usage", requireCustomer, async (req, res) => {
  noStore(res);
  const customer = res.locals.customer as RowDataPacket;
  const body = req.body as { downloadBytes?: unknown; uploadBytes?: unknown; usageSessionId?: unknown; serverId?: unknown };
  const validCounter=(v:unknown):v is string|number=>(typeof v==='string'||typeof v==='number') && /^\d{1,30}$/.test(String(v));
  if(typeof body?.usageSessionId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.usageSessionId)||typeof body.serverId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.serverId)||!validCounter(body.downloadBytes)||!validCounter(body.uploadBytes)){res.status(400).json({error:'invalid_usage_counters'});return;}
  const connection=await getPool().getConnection();
  try {
    await connection.beginTransaction();
    const [lockedCustomers] = await connection.execute<RowDataPacket[]>("SELECT id FROM vpn_customers WHERE id = ? FOR UPDATE", [customer.customerId]);
    if (!lockedCustomers[0]) { await connection.rollback(); res.status(404).json({ error: "device_assignment_not_found" }); return; }
    const [grants]=await connection.execute<RowDataPacket[]>(`SELECT access.server_id FROM customer_server_access access WHERE access.customer_id=? AND access.server_id=?
      AND (NOT EXISTS (SELECT 1 FROM vpn_customers c JOIN admin_users au ON au.user_id=c.created_by_user_id AND au.role='admin' WHERE c.id=access.customer_id) OR EXISTS (SELECT 1 FROM vpn_customers c JOIN admin_server_access asa ON asa.admin_user_id=c.created_by_user_id AND asa.server_id=access.server_id WHERE c.id=access.customer_id)) LIMIT 1 FOR UPDATE`,[customer.customerId,body.serverId]);
    if(!grants[0]){await connection.rollback();res.status(403).json({error:'server_not_assigned_or_inactive'});return;}
    const usageRowId=customerUsageRowId(customer.customerId as string,body.usageSessionId);
    const [prior]=await connection.execute<RowDataPacket[]>("SELECT server_id AS serverId, CAST(download_bytes AS CHAR) AS downloadBytes, CAST(upload_bytes AS CHAR) AS uploadBytes FROM customer_usage_sessions WHERE session_id=? AND customer_id=? FOR UPDATE",[usageRowId,customer.customerId]);
    if(prior[0] && prior[0].serverId !== null && String(prior[0].serverId)!==body.serverId){await connection.rollback();res.status(409).json({error:'usage_session_server_mismatch'});return;}
    // A pre-migration row has no server attribution: claim it as the baseline, never count its historic snapshot into a period.
    const legacyBaseline = Boolean(prior[0] && prior[0].serverId === null);
    const previous=prior[0]??{downloadBytes:'0',uploadBytes:'0'};
    const delta=legacyBaseline ? { download: '0', upload: '0' } : usageSnapshotDelta(String(previous.downloadBytes),String(previous.uploadBytes),String(body.downloadBytes),String(body.uploadBytes));
    await connection.execute(`INSERT INTO customer_usage_sessions(session_id,customer_id,server_id,download_bytes,upload_bytes) VALUES(?,?,?,?,?) ON DUPLICATE KEY UPDATE server_id=COALESCE(server_id,VALUES(server_id)),download_bytes=GREATEST(download_bytes,VALUES(download_bytes)),upload_bytes=GREATEST(upload_bytes,VALUES(upload_bytes)),updated_at=UTC_TIMESTAMP(3)`,[usageRowId,customer.customerId,body.serverId,String(body.downloadBytes),String(body.uploadBytes)]);
    const now=new Date();
    for(const period of USAGE_PERIODS){const start=periodStartUtc(period,now);await connection.execute(`INSERT INTO period_usage_totals(scope_type,customer_id,server_id,scope_id,period_type,period_start,download_bytes,upload_bytes) VALUES('customer_server',?,?, '',?,?,?,?) ON DUPLICATE KEY UPDATE download_bytes=download_bytes+VALUES(download_bytes),upload_bytes=upload_bytes+VALUES(upload_bytes)`,[customer.customerId,body.serverId,period,start,delta.download,delta.upload]);}
    const [all]=await connection.execute<RowDataPacket[]>(`SELECT CAST(COALESCE(SUM(download_bytes),0) AS CHAR) AS downloadBytes,CAST(COALESCE(SUM(upload_bytes),0) AS CHAR) AS uploadBytes FROM customer_usage_sessions WHERE customer_id=?`,[customer.customerId]);
    const downloadBytes=String(all[0]?.downloadBytes??'0'),uploadBytes=String(all[0]?.uploadBytes??'0'),quota=customerUsageQuota((BigInt(downloadBytes)+BigInt(uploadBytes)).toString(),String(customer.dataLimitBytes??'0'));
    const [periodRows]=await connection.execute<RowDataPacket[]>(`SELECT period_type AS periodType,CAST(SUM(download_bytes+upload_bytes) AS CHAR) AS usedBytes FROM period_usage_totals WHERE scope_type='customer_server' AND customer_id=? AND server_id=? AND period_start=CASE period_type WHEN 'daily' THEN UTC_DATE() WHEN 'weekly' THEN DATE_SUB(UTC_DATE(),INTERVAL WEEKDAY(UTC_DATE()) DAY) ELSE DATE_FORMAT(UTC_DATE(),'%Y-%m-01') END GROUP BY period_type`,[customer.customerId,body.serverId]);
    const pUsage:Record<string,string>={daily:'0',weekly:'0',monthly:'0'};for(const row of periodRows)pUsage[String(row.periodType)]=String(row.usedBytes);
    const caps:Record<string,string|null>={daily:customer.dailyLimitBytes as string|null,weekly:customer.weeklyLimitBytes as string|null,monthly:customer.monthlyLimitBytes as string|null};
    const capped=USAGE_PERIODS.some(p=>capReached(pUsage[p],caps[p]));
    const [managerPeriodRows]=await connection.execute<RowDataPacket[]>(`SELECT period_type AS periodType,CAST(SUM(download_bytes+upload_bytes) AS CHAR) AS usedBytes FROM period_usage_totals WHERE scope_type='customer_server' AND customer_id=? AND period_start=CASE period_type WHEN 'daily' THEN UTC_DATE() WHEN 'weekly' THEN DATE_SUB(UTC_DATE(),INTERVAL WEEKDAY(UTC_DATE()) DAY) ELSE DATE_FORMAT(UTC_DATE(),'%Y-%m-01') END GROUP BY period_type`,[customer.customerId]);
    const managerPeriodUsage=periodUsageFromRows(managerPeriodRows);
    const managerCaps=customer.managerCaps as PeriodCaps;
    const managerCapped=allCapsReached(managerPeriodUsage,managerCaps);
    await connection.commit();
    res.json({ok:true,serverId:body.serverId,downloadBytes,uploadBytes,...quota,periodUsage:pUsage,periodCapReached:capped||managerCapped,managerPeriodUsage,managerPeriodCapReached:managerCapped,connectAllowed:!capped&&!managerCapped&&!quota.dataLimitReached});
  } catch {await connection.rollback().catch(()=>undefined);res.status(503).json({error:'customer_usage_unavailable'});} finally {connection.release();}
});

router.post("/customer/messages/read", requireCustomer, async (_req, res) => {
  noStore(res);
  const customer = res.locals.customer as RowDataPacket;
  try {
    await getPool().execute(
      "UPDATE customer_messages SET read_at = UTC_TIMESTAMP(3) WHERE customer_id = ? AND read_at IS NULL",
      [customer.customerId],
    );
    res.json({ ok: true });
  } catch {
    res.status(503).json({ error: "customer_messages_unavailable" });
  }
});

router.post("/customer/logout", async (_req, res) => {
  noStore(res);
  res.status(410).json({ error: "customer_sessions_disabled" });
});

export function registerCustomerAuthRoutes(target: Router): void {
  target.use(router);
}
