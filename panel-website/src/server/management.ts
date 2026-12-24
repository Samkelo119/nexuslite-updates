import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { addAuditEvent, getPool, sha256, type PoolConnection, type RowDataPacket, type UserRecord } from "./db.js";
import { hashPanelPassword, requireAdmin, requireOwner, requireSameOrigin, requireWorkspaceOwner } from "./auth.js";
import { normalizeCustomerServerIds } from "./customer-servers.js";
import { normalizeCustomerDeviceId } from "./customer-device.js";
import { broadcastAudienceAllowedForRole, broadcastCounts, broadcastRequestSchema, broadcastUsesAllCustomerWorkspaces, broadcastWritesCustomers, broadcastWritesFreePlugs } from "./broadcast.js";
import { ownerMayDeleteSuperAdminDirectly } from "./team-account-policy.js";
import { requestedCustomerCreatorId } from "./customer-scope.js";
import { freePlugNoteSchema } from "./free-plug-note.js";
import { freePlugActiveSchema } from "./free-plug-validation.js";
import { freePlugQuota } from "./free-plug-usage.js";
import { durationSecondsSelect, isMissingDurationSecondsColumn } from "./free-plug-schema.js";
import { parseUsageWeekStart } from "./usage-week.js";
import { serverConfigurationError } from "./server-config-validation.js";
import { parseServerDisplayUpdate } from "./server-display.js";
import { bytesToDecimalGb, decimalGbToBytes, parseCanonicalBytes, applyByteDelta } from "./data-limits.js";

const uuidSchema = z.string().uuid();
const wrap = (handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => { void handler(req, res, next).catch(next); };
const actor = (res: Response) => res.locals.user as UserRecord;
const noStore = (res: Response) => res.setHeader("Cache-Control", "no-store");
const MAX_CUSTOMER_LIMIT_BYTES = 100_000_000_000_000n;
const MAX_TWEAK_LIMIT_BYTES = 1_000_000_000_000_000n;
const managerLimitBodySchema = z.object({
  customerDailyLimitBytes: z.union([z.string().regex(/^(?:0|[1-9]\d{0,29})$/), z.null()]),
  customerWeeklyLimitBytes: z.union([z.string().regex(/^(?:0|[1-9]\d{0,29})$/), z.null()]),
  customerMonthlyLimitBytes: z.union([z.string().regex(/^(?:0|[1-9]\d{0,29})$/), z.null()]),
  tweaksDailyLimitBytes: z.union([z.string().regex(/^(?:0|[1-9]\d{0,29})$/), z.null()]),
  tweaksWeeklyLimitBytes: z.union([z.string().regex(/^(?:0|[1-9]\d{0,29})$/), z.null()]),
  tweaksMonthlyLimitBytes: z.union([z.string().regex(/^(?:0|[1-9]\d{0,29})$/), z.null()]),
}).strict();
function managerLimitResponse(row: RowDataPacket) {
  return {
    customerDailyLimitBytes: row.customerDailyLimitBytes == null ? null : String(row.customerDailyLimitBytes),
    customerWeeklyLimitBytes: row.customerWeeklyLimitBytes == null ? null : String(row.customerWeeklyLimitBytes),
    customerMonthlyLimitBytes: row.customerMonthlyLimitBytes == null ? null : String(row.customerMonthlyLimitBytes),
    tweaksDailyLimitBytes: row.tweaksDailyLimitBytes == null ? null : String(row.tweaksDailyLimitBytes),
    tweaksWeeklyLimitBytes: row.tweaksWeeklyLimitBytes == null ? null : String(row.tweaksWeeklyLimitBytes),
    tweaksMonthlyLimitBytes: row.tweaksMonthlyLimitBytes == null ? null : String(row.tweaksMonthlyLimitBytes),
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : row.updatedAt == null ? null : String(row.updatedAt),
  };
}
const TWEAK_SERVER_PROTOCOLS = ["vless", "v2ray/tcp", "vless_proxy", "ssh"] as const;
function uniqueServerIds(serverIds: string[] | undefined, legacyServerId?: string): string[] {
  return [...new Set(serverIds?.length ? serverIds : legacyServerId ? [legacyServerId] : [])];
}
function requestedDataLimitBytes(data: { dataLimitBytes?: string; dataLimitGb?: number }, maximum: bigint): bigint | null {
  try {
    const value = data.dataLimitBytes ? parseCanonicalBytes(data.dataLimitBytes) : data.dataLimitGb !== undefined ? decimalGbToBytes(String(data.dataLimitGb)) : 0n;
    return value > 0n && value <= maximum ? value : null;
  } catch { return null; }
}
export async function resolveCustomerCreatorId(role: string | undefined, userId: string, requestedId?: string): Promise<{ creatorId: string } | { error: "owner_access_required" | "admin_account_not_found" }> {
  const decision = requestedCustomerCreatorId(role, userId, requestedId);
  if ("error" in decision) return decision;
  const creatorId = decision.creatorId;
  if (creatorId !== userId) {
    const [rows] = role === "super_admin"
      ? await getPool().execute<RowDataPacket[]>("SELECT a.user_id FROM admin_users a JOIN panel_credentials p ON p.user_id = a.user_id WHERE a.user_id = ? AND a.role = 'admin' AND p.created_by_user_id = ? LIMIT 1", [creatorId, userId])
      : await getPool().execute<RowDataPacket[]>("SELECT user_id FROM admin_users WHERE user_id = ? AND role = 'admin' LIMIT 1", [creatorId]);
    if (!rows[0]) return { error: "admin_account_not_found" };
  }
  return { creatorId };
}
async function allowedServerIdsForAdmin(userId: string): Promise<string[]> {
  const [rows] = await getPool().execute<RowDataPacket[]>("SELECT server_id AS serverId FROM admin_server_access WHERE admin_user_id = ? ORDER BY server_id", [userId]);
  return rows.map((row) => String(row.serverId));
}
function serverConfigurationMessage(code: string): string {
  switch (code) {
    case "invalid_server_configuration_json": return "Configuration must be valid JSON. Check the brackets, commas, and quotation marks.";
    case "invalid_vless_configuration": return "VLESS / V2Ray JSON must contain a non-empty outbounds array accepted by the app.";
    case "invalid_v2ray_tcp_configuration": return "V2RAY/TCP configuration must be a JSON object with a non-empty outbounds array.";
    case "invalid_vless_proxy_configuration": return "Check the target host and port, UUID, SNI hostname, proxy host and port, and CONNECT payload. The payload must include a request line and headers.";
    case "invalid_ssh_configuration": return "Check the SSH host, port (1–65535), username, password or private key, and optional SNI hostname.";
    case "invalid_tls_sni_configuration": return "Check the TLS/SNI engine JSON: address, port, SNI hostname, WebSocket URL, TLS options, token, and host_headers must use supported values.";
    default: return "This server protocol is not supported.";
  }
}
function encryptServerConfig(value: string): string {
  const secret = process.env.NEXUS_SERVER_CONFIG_KEY;
  if (!secret) throw new Error("Server configuration encryption key is not configured.");
  const key = createHash("sha256").update(secret).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return `${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${ciphertext.toString("base64url")}`;
}

export function decryptServerConfig(value: string): string {
  const secret = process.env.NEXUS_SERVER_CONFIG_KEY;
  if (!secret) throw new Error("Server configuration encryption key is not configured.");
  const [ivText, tagText, dataText] = value.split(".");
  const decipher = createDecipheriv("aes-256-gcm", createHash("sha256").update(secret).digest(), Buffer.from(ivText, "base64url"));
  decipher.setAuthTag(Buffer.from(tagText, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(dataText, "base64url")), decipher.final()]).toString("utf8");
}

function expiryFromDate(value: string): Date | null {
  const [year, month, day] = value.split("-").map(Number);
  const expiry = new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999));
  return Number.isNaN(expiry.getTime()) || expiry.toISOString().slice(0, 10) !== value ? null : expiry;
}

async function audit(connection: PoolConnection, userId: string, action: string, details: Record<string, unknown>): Promise<void> {
  await addAuditEvent({ actorUserId: userId, action, outcome: "success", details }, connection);
}

function isMissingFreePlugUsageTable(error: unknown): boolean {
  const details = error as { code?: unknown; message?: unknown } | null;
  return details?.code === "ER_NO_SUCH_TABLE" &&
    typeof details.message === "string" &&
    details.message.includes("free_plug_usage_sessions");
}

export function registerManagementRoutes(router: Router): void {
  router.get("/admin/device-bans", requireAdmin, requireOwner, wrap(async (_req, res) => {
    noStore(res);
    const [rows] = await getPool().execute<RowDataPacket[]>(
      `SELECT b.device_id AS deviceId, b.reason, b.banned_at AS bannedAt, u.display_name AS bannedBy
       FROM banned_devices b JOIN app_users u ON u.id = b.banned_by_user_id ORDER BY b.banned_at DESC LIMIT 500`,
    );
    res.json({ bans: rows });
  }));

  router.post("/admin/device-bans", requireAdmin, requireOwner, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const body = z.object({ deviceId: z.string().uuid(), reason: z.string().trim().max(500).default("") }).safeParse(req.body);
    if (!body.success) { res.status(400).json({ error: "invalid_device_id" }); return; }
    const user = actor(res), deviceId = body.data.deviceId.toLowerCase();
    await getPool().execute(`INSERT INTO banned_devices (device_id, banned_by_user_id, reason) VALUES (?, ?, ?)
      ON DUPLICATE KEY UPDATE banned_by_user_id = VALUES(banned_by_user_id), reason = VALUES(reason), banned_at = UTC_TIMESTAMP(3)`,
      [deviceId, user.id, body.data.reason]);
    await addAuditEvent({ actorUserId: user.id, action: "device.ban", outcome: "success", details: { deviceId, reason: body.data.reason } });
    res.json({ deviceId, banned: true });
  }));

  router.delete("/admin/device-bans/:deviceId", requireAdmin, requireOwner, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const params = z.object({ deviceId: z.string().uuid() }).safeParse(req.params);
    if (!params.success) { res.status(400).json({ error: "invalid_device_id" }); return; }
    const user = actor(res), deviceId = params.data.deviceId.toLowerCase();
    const [result] = await getPool().execute<any>("DELETE FROM banned_devices WHERE device_id = ?", [deviceId]);
    await addAuditEvent({ actorUserId: user.id, action: "device.unban", outcome: "success", details: { deviceId } });
    res.json({ deviceId, banned: false, changed: result.affectedRows > 0 });
  }));
  router.get("/admin/free-plugs", requireAdmin, wrap(async (req, res) => {
    noStore(res);
    const weekStart = parseUsageWeekStart(req.query.weekStart);
    if (weekStart === null) { res.status(400).json({ error: "invalid_usage_week_start" }); return; }
    const role = String(res.locals.adminRole ?? ""), user = actor(res);
    const workspaceClause = role === "owner" ? "" : " WHERE p.created_by_user_id = ?";
    // TWEAKS usage is intentionally exposed only as one shared aggregate per plug;
    // it contains no device, customer, or per-session identifiers.
    let usageAvailable = true;
    let hasDurationSeconds = true;
    let rows: RowDataPacket[];
    for (let attempt = 0; attempt < 3; attempt++) {
      const usageSelect = usageAvailable
        ? `CAST(COALESCE((SELECT SUM(u.download_bytes) + SUM(u.upload_bytes) FROM free_plug_usage_sessions u WHERE u.free_plug_id = p.id), 0) AS CHAR) AS usedBytes,
           CAST(COALESCE((SELECT SUM(t.download_bytes) + SUM(t.upload_bytes) FROM period_usage_totals t WHERE t.scope_type = 'free_plug' AND t.scope_id = p.id AND t.period_type = 'daily' AND t.period_start = UTC_DATE()), 0) AS CHAR) AS todayUsedBytes,
           CAST(COALESCE((SELECT SUM(t.download_bytes) + SUM(t.upload_bytes) FROM period_usage_totals t WHERE t.scope_type = 'free_plug' AND t.scope_id = p.id AND t.period_type = 'daily' AND t.period_start BETWEEN DATE_SUB(UTC_DATE(), INTERVAL 6 DAY) AND UTC_DATE()), 0) AS CHAR) AS rollingSevenDaysUsedBytes,
           CAST(COALESCE((SELECT SUM(t.download_bytes) + SUM(t.upload_bytes) FROM period_usage_totals t
             WHERE t.scope_type = 'free_plug' AND t.scope_id = p.id AND t.period_type = 'daily'
               AND t.period_start >= DATE(?) AND t.period_start < DATE_ADD(DATE(?), INTERVAL 7 DAY)), 0) AS CHAR) AS weeklyUsedBytes`
        : `CAST('0' AS CHAR) AS usedBytes, CAST('0' AS CHAR) AS todayUsedBytes, CAST('0' AS CHAR) AS rollingSevenDaysUsedBytes, CAST('0' AS CHAR) AS weeklyUsedBytes`;
      const sql = `SELECT p.id, p.name, p.server_id AS serverId, s.name AS serverName, s.protocol, s.active AS serverActive,
                p.days, ${durationSecondsSelect(hasDurationSeconds)}, CAST(p.data_limit_gb AS CHAR) AS dataLimitGb, CAST(p.daily_limit_bytes AS CHAR) AS dailyLimitBytes, CAST(p.weekly_limit_bytes AS CHAR) AS weeklyLimitBytes, CAST(p.monthly_limit_bytes AS CHAR) AS monthlyLimitBytes, p.note, p.speed_tier AS speedTier,
                s.server_message AS serverMessage, p.active, p.created_at AS createdAt, ${usageSelect}
         FROM free_plugs p JOIN vpn_servers s ON s.id = p.server_id${workspaceClause} ORDER BY p.created_at DESC`;
      try {
        const [result] = await getPool().execute<RowDataPacket[]>(sql, [...(usageAvailable ? [weekStart, weekStart] : []), ...(role !== "owner" ? [user.id] : [])]);
        rows = result;
        break;
      } catch (error) {
        if (hasDurationSeconds && isMissingDurationSecondsColumn(error)) {
          hasDurationSeconds = false;
          continue;
        }
        if (usageAvailable && isMissingFreePlugUsageTable(error)) {
          usageAvailable = false;
          continue;
        }
        throw error;
      }
    }
    if (!rows!) throw new Error("Could not read TWEAKS records.");
    const ids = rows.map((row) => String(row.id));
    const serversByPlug = new Map<string, Array<{ serverId: string; serverName: string; protocol: string; active: boolean }>>();
    if (ids.length) {
      const [links] = await getPool().execute<RowDataPacket[]>(
        `SELECT fps.free_plug_id AS freePlugId, fps.server_id AS serverId, fps.display_order AS displayOrder,
                s.name AS serverName, s.protocol, s.active
         FROM free_plug_servers fps JOIN vpn_servers s ON s.id = fps.server_id
         WHERE fps.free_plug_id IN (${ids.map(() => "?").join(",")}) ORDER BY fps.display_order ASC`, ids,
      );
      for (const link of links) {
        const list = serversByPlug.get(String(link.freePlugId)) ?? [];
        list.push({ serverId: String(link.serverId), serverName: String(link.serverName), protocol: String(link.protocol), active: Number(link.active) === 1 });
        serversByPlug.set(String(link.freePlugId), list);
      }
    }
    res.json({ freePlugs: rows.map((plug) => {
      const quota = freePlugQuota(String(plug.dataLimitGb), String(plug.usedBytes ?? "0"));
      return {
        ...plug,
        active: Number(plug.active) === 1,
        serverActive: Number(plug.serverActive) === 1,
        ...quota,
        weeklyUsedBytes: String(plug.weeklyUsedBytes ?? "0"),
        plugExpired: usageAvailable && quota.plugExpired,
        usageAvailable,
        servers: serversByPlug.get(String(plug.id)) ?? [{ serverId: String(plug.serverId), serverName: String(plug.serverName), protocol: String(plug.protocol), active: Number(plug.serverActive) === 1 }],
      };
    }) });
  }));

  router.post("/admin/free-plugs", requireAdmin, requireWorkspaceOwner, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const body = z.object({
      name: z.string().trim().min(1).max(120), serverId: uuidSchema.optional(), serverIds: z.array(uuidSchema).min(1).max(100).optional(),
      days: z.coerce.number().int().min(1).max(36500).optional(), durationSeconds: z.coerce.number().int().min(1).max(3153600000).optional(), dataLimitBytes: z.string().regex(/^(?:0|[1-9]\d*)$/).optional(),
      dataLimitGb: z.coerce.number().finite().positive().max(1000000).optional(), dailyLimitBytes: z.string().regex(/^(?:0|[1-9]\d*)$/).nullable().optional(), weeklyLimitBytes: z.string().regex(/^(?:0|[1-9]\d*)$/).nullable().optional(), monthlyLimitBytes: z.string().regex(/^(?:0|[1-9]\d*)$/).nullable().optional(), note: freePlugNoteSchema,
      speedTier: z.enum(["FAST", "SLOW"]).default("FAST"),
    }).refine((value) => (value.serverId || value.serverIds?.length) && (value.durationSeconds !== undefined || value.days !== undefined), "Select server(s) and duration.").safeParse(req.body);
    if (!body.success) { res.status(400).json({ error: "invalid_request", details: body.error.flatten() }); return; }
    const serverIds = uniqueServerIds(body.data.serverIds, body.data.serverId);
    if (!serverIds.length || serverIds.length !== (body.data.serverIds?.length ?? serverIds.length)) { res.status(400).json({ error: "invalid_server_selection" }); return; }
    const durationSeconds = body.data.durationSeconds ?? body.data.days! * 86400;
    const durationDays = Math.ceil(durationSeconds / 86400);
    const limitBytes = requestedDataLimitBytes(body.data, MAX_TWEAK_LIMIT_BYTES);
    if (!limitBytes) { res.status(400).json({ error: "invalid_data_limit" }); return; }
    const user = actor(res), id = randomUUID(), connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      const serverWorkspace = res.locals.adminRole === "super_admin" ? " AND created_by_user_id = ?" : "";
      const [servers] = await connection.execute<RowDataPacket[]>(
        `SELECT id, protocol FROM vpn_servers WHERE id IN (${serverIds.map(() => "?").join(",")}) AND active = TRUE${serverWorkspace} FOR UPDATE`, [...serverIds, ...(serverWorkspace ? [user.id] : [])],
      );
      if (servers.length !== serverIds.length) { await connection.rollback(); res.status(400).json({ error: "server_not_available" }); return; }
      if (servers.some((server) => !TWEAK_SERVER_PROTOCOLS.includes(String(server.protocol) as typeof TWEAK_SERVER_PROTOCOLS[number]))) { await connection.rollback(); res.status(400).json({ error: "tweak_requires_supported_server" }); return; }
      await connection.execute(
        "INSERT INTO free_plugs (id, name, server_id, days, duration_seconds, data_limit_gb, daily_limit_bytes, weekly_limit_bytes, monthly_limit_bytes, note, speed_tier, created_by_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [id, body.data.name, serverIds[0], durationDays, durationSeconds, bytesToDecimalGb(limitBytes), body.data.dailyLimitBytes ?? null, body.data.weeklyLimitBytes ?? null, body.data.monthlyLimitBytes ?? null, body.data.note, body.data.speedTier, user.id],
      );
      for (const [displayOrder, serverId] of serverIds.entries()) await connection.execute(
        "INSERT INTO free_plug_servers (free_plug_id, server_id, display_order) VALUES (?, ?, ?)", [id, serverId, displayOrder],
      );
      await audit(connection, user.id, "tweak.created", { id, name: body.data.name, serverIds, days: durationDays, durationSeconds, dataLimitBytes: limitBytes.toString() });
      await connection.commit(); res.status(201).json({ id, name: body.data.name, serverIds, days: durationDays, durationSeconds, dataLimitBytes: limitBytes.toString(), active: true });
    } catch (error) { await connection.rollback().catch(() => undefined); if (isMissingDurationSecondsColumn(error)) { res.status(503).json({ error: "exact_duration_migration_required", message: "TWEAKS exact expiry is unavailable until migration 018 is applied." }); return; } if ((error as { code?: string })?.code === "ER_DUP_ENTRY") { res.status(409).json({ error: "tweak_name_already_exists" }); return; } throw error; } finally { connection.release(); }
  }));

  router.put("/admin/free-plugs/:id", requireAdmin, requireWorkspaceOwner, requireSameOrigin, wrap(async (req, res) => {
    noStore(res); const params = z.object({ id: uuidSchema }).safeParse(req.params);
    const body = z.object({
      name: z.string().trim().min(1).max(120), serverId: uuidSchema.optional(), serverIds: z.array(uuidSchema).min(1).max(100).optional(),
      days: z.coerce.number().int().min(1).max(36500).optional(), durationSeconds: z.coerce.number().int().min(1).max(3153600000).optional(), dataLimitBytes: z.string().regex(/^(?:0|[1-9]\d*)$/).optional(),
      dataLimitGb: z.coerce.number().finite().positive().max(1000000).optional(), dailyLimitBytes: z.string().regex(/^(?:0|[1-9]\d*)$/).nullable().optional(), weeklyLimitBytes: z.string().regex(/^(?:0|[1-9]\d*)$/).nullable().optional(), monthlyLimitBytes: z.string().regex(/^(?:0|[1-9]\d*)$/).nullable().optional(), active: freePlugActiveSchema,
      note: freePlugNoteSchema, speedTier: z.enum(["FAST", "SLOW"]).default("FAST"),
    }).refine((value) => (value.serverId || value.serverIds?.length) && (value.durationSeconds !== undefined || value.days !== undefined), "Select server(s) and duration.").safeParse(req.body);
    if (!params.success || !body.success) { res.status(400).json({ error: "invalid_request" }); return; }
    const durationSeconds = body.data.durationSeconds ?? body.data.days! * 86400;
    const durationDays = Math.ceil(durationSeconds / 86400);
    const serverIds = uniqueServerIds(body.data.serverIds, body.data.serverId);
    if (!serverIds.length || serverIds.length !== (body.data.serverIds?.length ?? serverIds.length)) { res.status(400).json({ error: "invalid_server_selection" }); return; }
    const limitBytes = requestedDataLimitBytes(body.data, MAX_TWEAK_LIMIT_BYTES);
    if (!limitBytes) { res.status(400).json({ error: "invalid_data_limit" }); return; }
    const user = actor(res), connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      const plugWorkspace = res.locals.adminRole === "super_admin" ? " AND created_by_user_id = ?" : "";
      const [plugs] = await connection.execute<RowDataPacket[]>(`SELECT id, name FROM free_plugs WHERE id = ?${plugWorkspace} FOR UPDATE`, [params.data.id, ...(plugWorkspace ? [user.id] : [])]);
      if (!plugs[0]) { await connection.rollback(); res.status(404).json({ error: "tweak_not_found" }); return; }
      const [oldLinks] = await connection.execute<RowDataPacket[]>("SELECT server_id AS serverId FROM free_plug_servers WHERE free_plug_id = ?", [params.data.id]);
      const existingIds = new Set(oldLinks.map((link) => String(link.serverId)));
      const serverWorkspace = res.locals.adminRole === "super_admin" ? " AND created_by_user_id = ?" : "";
      const [servers] = await connection.execute<RowDataPacket[]>(
        `SELECT id, protocol, active FROM vpn_servers WHERE id IN (${serverIds.map(() => "?").join(",")})${serverWorkspace} FOR UPDATE`, [...serverIds, ...(serverWorkspace ? [user.id] : [])],
      );
      if (servers.length !== serverIds.length || servers.some((server) => !TWEAK_SERVER_PROTOCOLS.includes(String(server.protocol) as typeof TWEAK_SERVER_PROTOCOLS[number]) || (Number(server.active) !== 1 && !existingIds.has(String(server.id))))) {
        await connection.rollback(); res.status(400).json({ error: "server_not_available" }); return;
      }
      await connection.execute(
        "UPDATE free_plugs SET name = ?, server_id = ?, days = ?, duration_seconds = ?, data_limit_gb = ?, daily_limit_bytes = ?, weekly_limit_bytes = ?, monthly_limit_bytes = ?, active = ?, note = ?, speed_tier = ? WHERE id = ?",
        [body.data.name, serverIds[0], durationDays, durationSeconds, bytesToDecimalGb(limitBytes), body.data.dailyLimitBytes ?? null, body.data.weeklyLimitBytes ?? null, body.data.monthlyLimitBytes ?? null, body.data.active, body.data.note, body.data.speedTier, params.data.id],
      );
      await connection.execute("DELETE FROM free_plug_servers WHERE free_plug_id = ?", [params.data.id]);
      for (const [displayOrder, serverId] of serverIds.entries()) await connection.execute(
        "INSERT INTO free_plug_servers (free_plug_id, server_id, display_order) VALUES (?, ?, ?)", [params.data.id, serverId, displayOrder],
      );
      await audit(connection, user.id, "tweak.updated", { id: params.data.id, previousName: plugs[0].name, name: body.data.name, serverIds, days: durationDays, durationSeconds, dataLimitBytes: limitBytes.toString(), active: body.data.active });
      await connection.commit();
      res.json({ id: params.data.id, name: body.data.name, serverIds, days: durationDays, durationSeconds, dataLimitBytes: limitBytes.toString(), active: body.data.active });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (isMissingDurationSecondsColumn(error)) { res.status(503).json({ error: "exact_duration_migration_required", message: "TWEAKS exact expiry is unavailable until migration 018 is applied." }); return; }
      if ((error as { code?: string })?.code === "ER_DUP_ENTRY") { res.status(409).json({ error: "tweak_name_already_exists" }); return; }
      throw error;
    } finally { connection.release(); }
  }));

  router.post("/admin/free-plugs/:id/adjust", requireAdmin, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const params = z.object({ id: uuidSchema }).safeParse(req.params);
    const body = z.object({ daysDelta: z.coerce.number().int().min(-36500).max(36500), dataDeltaBytes: z.string().regex(/^-?(?:0|[1-9]\d*)$/) })
      .refine((value) => value.daysDelta !== 0 || BigInt(value.dataDeltaBytes) !== 0n).safeParse(req.body);
    if (!params.success || !body.success) { res.status(400).json({ error: "invalid_adjustment" }); return; }
    const user = actor(res), connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      const plugWorkspace = res.locals.adminRole === "owner" ? "" : " AND created_by_user_id = ?";
      const [rows] = await connection.execute<RowDataPacket[]>(`SELECT id, name, days, duration_seconds AS durationSeconds, CAST(data_limit_gb AS CHAR) AS dataLimitGb FROM free_plugs WHERE id = ?${plugWorkspace} FOR UPDATE`, [params.data.id, ...(plugWorkspace ? [user.id] : [])]);
      if (!rows[0]) { await connection.rollback(); res.status(404).json({ error: "tweak_not_found" }); return; }
      const days = Number(rows[0].days) + body.data.daysDelta;
      const durationSeconds = Number(rows[0].durationSeconds ?? Number(rows[0].days) * 86400) + body.data.daysDelta * 86400;
      let limit: bigint;
      try { limit = applyByteDelta(decimalGbToBytes(String(rows[0].dataLimitGb)).toString(), body.data.dataDeltaBytes) ? BigInt(applyByteDelta(decimalGbToBytes(String(rows[0].dataLimitGb)).toString(), body.data.dataDeltaBytes)) : 0n; }
      catch { await connection.rollback(); res.status(400).json({ error: "data_limit_would_be_invalid" }); return; }
      if (days < 1 || days > 36500 || durationSeconds < 1 || limit < 1n || limit > MAX_TWEAK_LIMIT_BYTES) { await connection.rollback(); res.status(400).json({ error: "adjustment_out_of_range" }); return; }
      await connection.execute("UPDATE free_plugs SET days = ?, duration_seconds = ?, data_limit_gb = ? WHERE id = ?", [days, durationSeconds, bytesToDecimalGb(limit), params.data.id]);
      await audit(connection, user.id, "tweak.allowance_adjusted", { id: params.data.id, name: rows[0].name, daysDelta: body.data.daysDelta, previousDays: Number(rows[0].days), days, dataDeltaBytes: body.data.dataDeltaBytes, dataLimitBytes: limit.toString() });
      await connection.commit();
      res.json({ id: params.data.id, days, dataLimitBytes: limit.toString() });
    } catch (error) { await connection.rollback().catch(() => undefined); if (isMissingDurationSecondsColumn(error)) { res.status(503).json({ error: "exact_duration_migration_required", message: "TWEAKS exact expiry is unavailable until migration 018 is applied." }); return; } throw error; }
    finally { connection.release(); }
  }));

  router.delete("/admin/free-plugs/:id", requireAdmin, requireWorkspaceOwner, requireSameOrigin, wrap(async (req, res) => {
    noStore(res); const params = z.object({ id: uuidSchema }).safeParse(req.params); if (!params.success) { res.status(400).json({ error: "invalid_request" }); return; }
    const user = actor(res), workspaceClause = res.locals.adminRole === "super_admin" ? " AND created_by_user_id = ?" : "";
    const [result] = await getPool().execute(`DELETE FROM free_plugs WHERE id = ?${workspaceClause}`, [params.data.id, ...(workspaceClause ? [user.id] : [])]); if (!(result as { affectedRows?: number }).affectedRows) { res.status(404).json({ error: "free_plug_not_found" }); return; } res.json({ id: params.data.id, deleted: true });
  }));
  router.get("/admin/servers", requireAdmin, wrap(async (_req, res) => {
    noStore(res);
    const role = String(res.locals.adminRole ?? ""), user = actor(res);
    const scopeClause = role === "owner" ? "" : role === "super_admin" ? "WHERE created_by_user_id = ?" : "WHERE active = TRUE AND id IN (SELECT server_id FROM admin_server_access WHERE admin_user_id = ?)";
    const [rows] = await getPool().execute<RowDataPacket[]>(
      `SELECT id, name, protocol, active, CAST(daily_limit_bytes AS CHAR) AS dailyLimitBytes, CAST(weekly_limit_bytes AS CHAR) AS weeklyLimitBytes, CAST(monthly_limit_bytes AS CHAR) AS monthlyLimitBytes, speed_tier AS speedTier, server_message AS serverMessage, created_at AS createdAt
       FROM vpn_servers ${scopeClause}
       ORDER BY active DESC, name ASC`,
      role === "super_admin" || role === "admin" ? [user.id] : [],
    );
    res.json({ servers: rows });
  }));

  router.put("/admin/servers/:id/limits", requireAdmin, requireWorkspaceOwner, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const params = z.object({ id: uuidSchema }).safeParse(req.params);
    const body = z.object({ dailyLimitBytes: z.string().regex(/^(?:0|[1-9]\d{0,29})$/).nullable(), weeklyLimitBytes: z.string().regex(/^(?:0|[1-9]\d{0,29})$/).nullable(), monthlyLimitBytes: z.string().regex(/^(?:0|[1-9]\d{0,29})$/).nullable() }).partial().safeParse(req.body);
    if (!params.success || !body.success || !Object.keys(body.data).length) { res.status(400).json({ error: "invalid_request" }); return; }
    const fields: string[] = [], values: unknown[] = [];
    for (const period of ["daily", "weekly", "monthly"] as const) if (Object.prototype.hasOwnProperty.call(body.data, `${period}LimitBytes`)) { fields.push(`${period}_limit_bytes = ?`); values.push(body.data[`${period}LimitBytes`]); }
    const connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      const scopeClause = res.locals.adminRole === "super_admin" ? " AND created_by_user_id = ?" : "";
      const [rows] = await connection.execute<RowDataPacket[]>(`SELECT id FROM vpn_servers WHERE id = ?${scopeClause} FOR UPDATE`, [params.data.id, ...(scopeClause ? [actor(res).id] : [])]);
      if (!rows[0]) { await connection.rollback(); res.status(404).json({ error: "server_not_found" }); return; }
      await connection.execute(`UPDATE vpn_servers SET ${fields.join(", ")} WHERE id = ?${scopeClause}`, [...values, params.data.id, ...(scopeClause ? [actor(res).id] : [])]);
      await audit(connection, actor(res).id, "server.period_limits_updated", { serverId: params.data.id, ...body.data });
      await connection.commit();
      res.json({ id: params.data.id, ...body.data });
    } catch (error) { await connection.rollback().catch(() => undefined); throw error; }
    finally { connection.release(); }
  }));

  router.put("/admin/servers/:id/display", requireAdmin, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const params = z.object({ id: uuidSchema }).safeParse(req.params);
    if (!params.success) { res.status(400).json({ error: "invalid_request" }); return; }
    const role = String(res.locals.adminRole ?? "");
    const update = parseServerDisplayUpdate(role, req.body);
    if (!update.ok) {
      res.status(update.reason === "owner_required" ? 403 : 400).json({ error: update.reason === "owner_required" ? "owner_required" : "invalid_request" });
      return;
    }
    const scopeClause = role === "super_admin" ? " AND created_by_user_id = ?" : role === "admin" ? " AND id IN (SELECT server_id FROM admin_server_access WHERE admin_user_id = ?)" : "";
    const [servers] = await getPool().execute<RowDataPacket[]>(`SELECT id FROM vpn_servers WHERE id = ?${scopeClause} LIMIT 1`, [params.data.id, ...(scopeClause ? [actor(res).id] : [])]);
    if (!servers[0]) { res.status(404).json({ error: "server_not_found" }); return; }
    const fields: string[] = [];
    const values: unknown[] = [];
    if (update.value.speedTier !== undefined) { fields.push("speed_tier = ?"); values.push(update.value.speedTier); }
    if (update.value.serverMessage !== undefined) { fields.push("server_message = ?"); values.push(update.value.serverMessage); }
    await getPool().execute(`UPDATE vpn_servers SET ${fields.join(", ")} WHERE id = ?${scopeClause}`, [...values, params.data.id, ...(scopeClause ? [actor(res).id] : [])]);
    await addAuditEvent({ actorUserId: actor(res).id, action: "server.display_updated", outcome: "success", details: {
      serverId: params.data.id,
      ...(update.value.speedTier !== undefined ? { speedTier: update.value.speedTier } : {}),
      ...(update.value.serverMessage !== undefined ? { serverMessageChanged: true } : {}),
    } });
    res.json({ id: params.data.id, ...update.value });
  }));

  router.post("/admin/servers", requireAdmin, requireWorkspaceOwner, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const input = z.object({
      name: z.string().trim().min(1).max(120),
      protocol: z.enum(["vless", "v2ray/tcp", "vless_proxy", "ssh", "tls_sni"]),
      configuration: z.string().min(2).max(50_000),
      dailyLimitBytes: z.string().regex(/^(?:0|[1-9]\d{0,29})$/).nullable().optional(), weeklyLimitBytes: z.string().regex(/^(?:0|[1-9]\d{0,29})$/).nullable().optional(), monthlyLimitBytes: z.string().regex(/^(?:0|[1-9]\d{0,29})$/).nullable().optional(),
    }).safeParse(req.body);
    if (!input.success) {
      res.status(400).json({ error: "invalid_request", details: input.error.flatten() });
      return;
    }
    const configError = serverConfigurationError(input.data.protocol, input.data.configuration);
    if (configError) { res.status(400).json({ error: configError, message: serverConfigurationMessage(configError) }); return; }
    const user = actor(res);
    const id = randomUUID();
    let encryptedConfig: string;
    try { encryptedConfig = encryptServerConfig(input.data.configuration); }
    catch { res.status(503).json({ error: "server_configuration_encryption_unavailable" }); return; }
    const connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute(
        "INSERT INTO vpn_servers (id, name, protocol, active, created_by_user_id, configuration_ciphertext, daily_limit_bytes, weekly_limit_bytes, monthly_limit_bytes) VALUES (?, ?, ?, TRUE, ?, ?, ?, ?, ?)",
        [id, input.data.name, input.data.protocol, user.id, encryptedConfig, input.data.dailyLimitBytes ?? null, input.data.weeklyLimitBytes ?? null, input.data.monthlyLimitBytes ?? null],
      );
      await audit(connection, user.id, "server.created", { serverId: id, name: input.data.name, protocol: input.data.protocol, dailyLimitBytes: input.data.dailyLimitBytes ?? null, weeklyLimitBytes: input.data.weeklyLimitBytes ?? null, monthlyLimitBytes: input.data.monthlyLimitBytes ?? null });
      await connection.commit();
      res.status(201).json({ id, name: input.data.name, protocol: input.data.protocol, active: true, dailyLimitBytes: input.data.dailyLimitBytes ?? null, weeklyLimitBytes: input.data.weeklyLimitBytes ?? null, monthlyLimitBytes: input.data.monthlyLimitBytes ?? null });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if ((error as { code?: string })?.code === "ER_DUP_ENTRY") {
        res.status(409).json({ error: "server_name_already_exists" });
        return;
      }
      throw error;
    } finally {
      connection.release();
    }
  }));

  router.get("/admin/servers/:id/config", requireAdmin, requireWorkspaceOwner, wrap(async (req, res) => {
    noStore(res);
    const params = z.object({ id: uuidSchema }).safeParse(req.params);
    if (!params.success) { res.status(400).json({ error: "invalid_request" }); return; }
    const scopeClause = res.locals.adminRole === "super_admin" ? " AND created_by_user_id = ?" : "";
    const [rows] = await getPool().execute<RowDataPacket[]>(`SELECT name, protocol, configuration_ciphertext AS config FROM vpn_servers WHERE id = ?${scopeClause} LIMIT 1`, [params.data.id, ...(scopeClause ? [actor(res).id] : [])]);
    if (!rows[0]) { res.status(404).json({ error: "server_not_found" }); return; }
    try { res.json({ name: rows[0].name, protocol: rows[0].protocol, configuration: rows[0].config ? decryptServerConfig(rows[0].config as string) : "{}" }); }
    catch { res.status(503).json({ error: "server_configuration_unavailable" }); }
  }));

  router.put("/admin/servers/:id/config", requireAdmin, requireWorkspaceOwner, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const params = z.object({ id: uuidSchema }).safeParse(req.params);
    const body = z.object({ name: z.string().trim().min(1).max(120).optional(), configuration: z.string().min(2).max(50_000), dailyLimitBytes: z.string().regex(/^(?:0|[1-9]\d{0,29})$/).nullable().optional(), weeklyLimitBytes: z.string().regex(/^(?:0|[1-9]\d{0,29})$/).nullable().optional(), monthlyLimitBytes: z.string().regex(/^(?:0|[1-9]\d{0,29})$/).nullable().optional() }).safeParse(req.body);
    if (!params.success || !body.success) {
      const issues = [
        ...(!params.success ? params.error.issues.map((issue) => ({ field: `id${issue.path.length ? `.${issue.path.join(".")}` : ""}`, message: issue.message })) : []),
        ...(!body.success ? body.error.issues.map((issue) => ({ field: issue.path.length ? issue.path.join(".") : "request", message: issue.message })) : []),
      ];
      res.status(400).json({ error: "invalid_request", message: issues.map((issue) => `${issue.field}: ${issue.message}`).join("; "), details: issues });
      return;
    }
    const user = actor(res);
    let encrypted: string;
    try { encrypted = encryptServerConfig(body.data.configuration); }
    catch { res.status(503).json({ error: "server_configuration_encryption_unavailable" }); return; }
    const connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      const scopeClause = res.locals.adminRole === "super_admin" ? " AND created_by_user_id = ?" : "";
      const [rows] = await connection.execute<RowDataPacket[]>(`SELECT id, name, protocol FROM vpn_servers WHERE id = ?${scopeClause} FOR UPDATE`, [params.data.id, ...(scopeClause ? [user.id] : [])]);
      const server = rows[0];
      if (!server) { await connection.rollback(); res.status(404).json({ error: "server_not_found" }); return; }
      const configError = serverConfigurationError(String(server.protocol), body.data.configuration);
      if (configError) { await connection.rollback(); res.status(400).json({ error: configError, message: serverConfigurationMessage(configError) }); return; }
      const name = body.data.name ?? String(server.name);
      await connection.execute(`UPDATE vpn_servers SET name = ?, configuration_ciphertext = ?, daily_limit_bytes = COALESCE(?, daily_limit_bytes), weekly_limit_bytes = COALESCE(?, weekly_limit_bytes), monthly_limit_bytes = COALESCE(?, monthly_limit_bytes) WHERE id = ?${scopeClause}`, [name, encrypted, body.data.dailyLimitBytes ?? null, body.data.weeklyLimitBytes ?? null, body.data.monthlyLimitBytes ?? null, params.data.id, ...(scopeClause ? [user.id] : [])]);
      await audit(connection, user.id, "server.updated", { serverId: params.data.id, previousName: server.name, name, protocol: server.protocol, dailyLimitBytes: body.data.dailyLimitBytes, weeklyLimitBytes: body.data.weeklyLimitBytes, monthlyLimitBytes: body.data.monthlyLimitBytes });
      await connection.commit();
      res.json({ id: params.data.id, name, protocol: server.protocol, saved: true });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if ((error as { code?: string })?.code === "ER_DUP_ENTRY") { res.status(409).json({ error: "server_name_already_exists" }); return; }
      throw error;
    } finally { connection.release(); }
  }));

  router.post("/admin/servers/:id/status", requireAdmin, requireWorkspaceOwner, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const params = z.object({ id: uuidSchema }).safeParse(req.params);
    const body = z.object({ active: z.boolean() }).safeParse(req.body);
    if (!params.success || !body.success) {
      res.status(400).json({ error: "invalid_request" });
      return;
    }
    const user = actor(res);
    const connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      const scopeClause = res.locals.adminRole === "super_admin" ? " AND created_by_user_id = ?" : "";
      const [rows] = await connection.execute<RowDataPacket[]>(`SELECT id, name, active FROM vpn_servers WHERE id = ?${scopeClause} FOR UPDATE`, [params.data.id, ...(scopeClause ? [user.id] : [])]);
      const server = rows[0];
      if (!server) {
        await connection.rollback();
        res.status(404).json({ error: "server_not_found" });
        return;
      }
      await connection.execute(`UPDATE vpn_servers SET active = ? WHERE id = ?${scopeClause}`, [body.data.active, server.id, ...(scopeClause ? [user.id] : [])]);
      await audit(connection, user.id, body.data.active ? "server.enabled" : "server.disabled", { serverId: server.id, name: server.name });
      await connection.commit();
      res.json({ id: server.id, active: body.data.active });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally {
      connection.release();
    }
  }));

  router.delete("/admin/servers/:id", requireAdmin, requireWorkspaceOwner, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const params = z.object({ id: uuidSchema }).safeParse(req.params);
    if (!params.success) { res.status(400).json({ error: "invalid_request" }); return; }
    const user = actor(res);
    const connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      const [serverRows] = await connection.execute<RowDataPacket[]>(
        `SELECT id, name FROM vpn_servers WHERE id = ?${res.locals.adminRole === "super_admin" ? " AND created_by_user_id = ?" : ""} FOR UPDATE`,
        [params.data.id, ...(res.locals.adminRole === "super_admin" ? [user.id] : [])],
      );
      const server = serverRows[0];
      if (!server) {
        await connection.rollback();
        res.status(404).json({ error: "server_not_found", message: "Server not found." });
        return;
      }
      const [customerRows] = await connection.execute<RowDataPacket[]>("SELECT COUNT(*) AS total FROM vpn_customers WHERE server_id = ?", [server.id]);
      const [grantRows] = await connection.execute<RowDataPacket[]>("SELECT COUNT(*) AS total FROM customer_server_access WHERE server_id = ?", [server.id]);
      const [plugRows] = await connection.execute<RowDataPacket[]>("SELECT COUNT(*) AS total FROM free_plugs WHERE server_id = ?", [server.id]);
      const [plugServerRows] = await connection.execute<RowDataPacket[]>("SELECT COUNT(*) AS total FROM free_plug_servers WHERE server_id = ?", [server.id]);
      const customerCount = Number(customerRows[0]?.total ?? 0);
      const grantCount = Number(grantRows[0]?.total ?? 0);
      const plugCount = Number(plugRows[0]?.total ?? 0);
      const plugServerCount = Number(plugServerRows[0]?.total ?? 0);
      if (customerCount > 0 || grantCount > 0 || plugCount > 0 || plugServerCount > 0) {
        await connection.rollback();
        res.status(409).json({
          error: "server_in_use",
          message: "Remove this server from customer assignments and TWEAKS configurations before deleting it.",
        });
        return;
      }
      const scopeClause = res.locals.adminRole === "super_admin" ? " AND created_by_user_id = ?" : "";
      await connection.execute(`DELETE FROM vpn_servers WHERE id = ?${scopeClause}`, [server.id, ...(scopeClause ? [user.id] : [])]);
      await audit(connection, user.id, "server.deleted", { serverId: server.id, name: server.name });
      await connection.commit();
      res.json({ id: server.id, deleted: true });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if ((error as { code?: string })?.code === "ER_ROW_IS_REFERENCED_2") {
        res.status(409).json({ error: "server_in_use", message: "Remove this server from customer assignments and Free Plugs before deleting it." });
        return;
      }
      throw error;
    } finally {
      connection.release();
    }
  }));

  router.get("/admin/customers", requireAdmin, wrap(async (req, res) => {
    noStore(res);
    const weekStart = parseUsageWeekStart(req.query.weekStart);
    if (weekStart === null) { res.status(400).json({ error: "invalid_usage_week_start" }); return; }
    const query = z.object({ ownerUserId: uuidSchema.optional(), q: z.string().trim().max(100).optional() }).safeParse(req.query);
    if (!query.success) { res.status(400).json({ error: "invalid_owner_user_id" }); return; }
    const scope = await resolveCustomerCreatorId(String(res.locals.adminRole ?? ""), actor(res).id, query.data.ownerUserId);
    if ("error" in scope) { res.status(scope.error === "owner_access_required" ? 403 : 404).json({ error: scope.error }); return; }
    const [rows] = await getPool().execute<RowDataPacket[]>(
      `SELECT c.id, c.name, c.device_id IS NOT NULL AS deviceLinked, c.device_id AS deviceId, c.server_id AS serverId, c.note,
              c.expires_at AS expiresAt, CAST(c.data_limit_bytes AS CHAR) AS dataLimitBytes, CAST(s.daily_limit_bytes AS CHAR) AS dailyLimitBytes, CAST(s.weekly_limit_bytes AS CHAR) AS weeklyLimitBytes, CAST(s.monthly_limit_bytes AS CHAR) AS monthlyLimitBytes,
              CAST(COALESCE((SELECT SUM(t.download_bytes) FROM period_usage_totals t WHERE t.scope_type = 'customer_server'
                AND t.customer_id = c.id AND t.period_type = 'daily' AND t.period_start >= DATE(?)
                AND t.period_start < DATE_ADD(DATE(?), INTERVAL 7 DAY)), 0) AS CHAR) AS downloadBytes,
              CAST(COALESCE((SELECT SUM(t.upload_bytes) FROM period_usage_totals t WHERE t.scope_type = 'customer_server'
                AND t.customer_id = c.id AND t.period_type = 'daily' AND t.period_start >= DATE(?)
                AND t.period_start < DATE_ADD(DATE(?), INTERVAL 7 DAY)), 0) AS CHAR) AS uploadBytes,
              CAST(COALESCE((SELECT SUM(t.download_bytes) FROM period_usage_totals t WHERE t.scope_type = 'customer_server' AND t.customer_id = c.id AND t.period_type = 'daily' AND t.period_start = UTC_DATE()), 0) AS CHAR) AS todayDownloadBytes,
              CAST(COALESCE((SELECT SUM(t.upload_bytes) FROM period_usage_totals t WHERE t.scope_type = 'customer_server' AND t.customer_id = c.id AND t.period_type = 'daily' AND t.period_start = UTC_DATE()), 0) AS CHAR) AS todayUploadBytes,
              CAST(COALESCE((SELECT SUM(t.download_bytes) FROM period_usage_totals t WHERE t.scope_type = 'customer_server' AND t.customer_id = c.id AND t.period_type = 'daily' AND t.period_start BETWEEN DATE_SUB(UTC_DATE(), INTERVAL 6 DAY) AND UTC_DATE()), 0) AS CHAR) AS rollingSevenDaysDownloadBytes,
              CAST(COALESCE((SELECT SUM(t.upload_bytes) FROM period_usage_totals t WHERE t.scope_type = 'customer_server' AND t.customer_id = c.id AND t.period_type = 'daily' AND t.period_start BETWEEN DATE_SUB(UTC_DATE(), INTERVAL 6 DAY) AND UTC_DATE()), 0) AS CHAR) AS rollingSevenDaysUploadBytes,
              CAST(COALESCE((SELECT SUM(u.download_bytes) FROM customer_usage_sessions u WHERE u.customer_id = c.id), 0) AS CHAR) AS lifetimeDownloadBytes,
              CAST(COALESCE((SELECT SUM(u.upload_bytes) FROM customer_usage_sessions u WHERE u.customer_id = c.id), 0) AS CHAR) AS lifetimeUploadBytes,
              c.last_seen_at AS lastSeenAt,
              c.active, c.created_at AS createdAt, s.name AS serverName, s.protocol AS serverProtocol,
              s.active AS serverActive,
              CASE WHEN c.active = FALSE THEN 'suspended'
                   WHEN c.expires_at <= UTC_TIMESTAMP(3) THEN 'expired'
                   ELSE 'active' END AS status
       FROM vpn_customers c
       JOIN vpn_servers s ON s.id = c.server_id
       WHERE c.created_by_user_id = ?
         AND (? = '' OR c.name LIKE ? OR c.device_id LIKE ?)
       ORDER BY c.created_at DESC LIMIT 500`,
      [weekStart, weekStart, weekStart, weekStart, scope.creatorId, query.data.q ?? "", `%${query.data.q ?? ""}%`, `%${query.data.q ?? ""}%`],
    );
    if (rows.length > 0) {
      const customerIds = rows.map((row) => row.id as string);
      const placeholders = customerIds.map(() => "?").join(", ");
      const [accessRows] = await getPool().execute<RowDataPacket[]>(
        `SELECT customer_id AS customerId, server_id AS serverId
         FROM customer_server_access WHERE customer_id IN (${placeholders})`,
        customerIds,
      );
      const serversByCustomer = new Map<string, string[]>();
      for (const access of accessRows) {
        const customerId = access.customerId as string;
        const assigned = serversByCustomer.get(customerId) ?? [];
        assigned.push(access.serverId as string);
        serversByCustomer.set(customerId, assigned);
      }
      for (const customer of rows) {
        customer.serverIds = serversByCustomer.get(customer.id as string) ?? [customer.serverId as string];
      }
    }
    res.json({ customers: rows });
  }));

  router.post("/admin/customers/:id/status", requireAdmin, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const params = z.object({ id: uuidSchema }).safeParse(req.params);
    const body = z.object({ active: z.boolean(), ownerUserId: uuidSchema.optional() }).safeParse(req.body);
    const query = z.object({ ownerUserId: uuidSchema.optional() }).safeParse(req.query);
    if (!params.success || !body.success || !query.success) { res.status(400).json({ error: "invalid_request" }); return; }
    const user = actor(res);
    const scope = await resolveCustomerCreatorId(String(res.locals.adminRole ?? ""), user.id, body.data.ownerUserId ?? query.data.ownerUserId);
    if ("error" in scope) { res.status(scope.error === "owner_access_required" ? 403 : 404).json({ error: scope.error }); return; }
    const connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute<RowDataPacket[]>(
        "SELECT id, name, active FROM vpn_customers WHERE id = ? AND created_by_user_id = ? FOR UPDATE",
        [params.data.id, scope.creatorId],
      );
      const customer = rows[0];
      if (!customer) { await connection.rollback(); res.status(404).json({ error: "customer_not_found" }); return; }
      await connection.execute("UPDATE vpn_customers SET active = ? WHERE id = ?", [body.data.active, customer.id]);
      await audit(connection, user.id, body.data.active ? "customer.unlocked" : "customer.locked", {
        customerId: customer.id, name: customer.name, workspaceOwnerUserId: scope.creatorId,
      });
      await connection.commit();
      res.json({ id: customer.id, active: body.data.active, status: body.data.active ? "active" : "suspended" });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally { connection.release(); }
  }));

  router.post("/admin/customers", requireAdmin, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const input = z.object({
      name: z.string().trim().min(1).max(191),
      deviceId: z.string().trim().min(36).max(36).refine((value) => normalizeCustomerDeviceId(value) !== null, "Enter a valid Device ID from Nexus Lite Settings.").transform((value) => normalizeCustomerDeviceId(value)!),
      note: z.string().trim().max(1000).default(""),
      serverId: uuidSchema,
      serverIds: z.array(uuidSchema).min(1).optional(),
      ownerUserId: uuidSchema.optional(),
      expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      durationSeconds: z.coerce.number().int().min(1).max(3153600000).optional(),
      dataLimitBytes: z.string().regex(/^(?:0|[1-9]\d*)$/).optional(),
      dataLimitGb: z.coerce.number().finite().positive().max(100000).optional(), dailyLimitBytes: z.string().regex(/^(?:0|[1-9]\d*)$/).nullable().optional(), weeklyLimitBytes: z.string().regex(/^(?:0|[1-9]\d*)$/).nullable().optional(), monthlyLimitBytes: z.string().regex(/^(?:0|[1-9]\d*)$/).nullable().optional(),
    }).refine((value) => (value.durationSeconds !== undefined || value.expiresAt !== undefined) && (value.dataLimitBytes !== undefined || value.dataLimitGb !== undefined)).safeParse(req.body);
    if (!input.success) {
      res.status(400).json({ error: "invalid_request", details: input.error.flatten() });
      return;
    }
    const serverIds = normalizeCustomerServerIds(input.data.serverId, input.data.serverIds);
    if (!serverIds) {
      res.status(400).json({ error: "default_server_must_be_assigned" });
      return;
    }
    const expiry = input.data.durationSeconds !== undefined ? new Date(Date.now() + input.data.durationSeconds * 1000) : expiryFromDate(input.data.expiresAt!);
    if (!expiry || expiry.getTime() <= Date.now()) {
      res.status(400).json({ error: "invalid_duration_or_expiry" });
      return;
    }
    const [banned] = await getPool().execute<RowDataPacket[]>("SELECT device_id FROM banned_devices WHERE device_id = ? LIMIT 1", [input.data.deviceId]);
    if (banned.length) { res.status(403).json({ error: "device_banned", message: "This Device ID is banned and cannot receive a configuration." }); return; }
    const dataLimit = requestedDataLimitBytes(input.data, MAX_CUSTOMER_LIMIT_BYTES);
    if (!dataLimit) { res.status(400).json({ error: "invalid_data_limit" }); return; }
    const dataLimitBytes = dataLimit.toString();
    const user = actor(res);
    const scope = await resolveCustomerCreatorId(String(res.locals.adminRole ?? ""), user.id, input.data.ownerUserId);
    if ("error" in scope) { res.status(scope.error === "owner_access_required" ? 403 : 404).json({ error: scope.error }); return; }
    const connection = await getPool().getConnection();
    const customerId = randomUUID();
    try {
      await connection.beginTransaction();
      const serverWorkspace = res.locals.adminRole === "super_admin" ? " AND created_by_user_id = ?" : "";
      const adminRestriction = res.locals.adminRole === "admin" ? " AND id IN (SELECT server_id FROM admin_server_access WHERE admin_user_id = ?)" : "";
      const [servers] = await connection.execute<RowDataPacket[]>(
        `SELECT id, name, protocol FROM vpn_servers
         WHERE id IN (${serverIds.map(() => "?").join(", ")}) AND active = TRUE${serverWorkspace}${adminRestriction} FOR UPDATE`,
        [...serverIds, ...(serverWorkspace ? [user.id] : []), ...(adminRestriction ? [user.id] : [])],
      );
      if (servers.length !== serverIds.length) {
        await connection.rollback();
        res.status(400).json({ error: "server_not_available" });
        return;
      }
      const defaultServer = servers.find((server) => server.id === input.data.serverId)!;
      await connection.execute(
        `INSERT INTO vpn_customers
         (id, name, device_id, server_id, expires_at, data_limit_bytes, active, created_by_user_id, note)
         VALUES (?, ?, ?, ?, ?, ?, TRUE, ?, ?)`,
        [customerId, input.data.name, input.data.deviceId, input.data.serverId, expiry, dataLimitBytes, scope.creatorId, input.data.note],
      );
      for (const assignedServerId of serverIds) {
        await connection.execute(
          "INSERT INTO customer_server_access (customer_id, server_id) VALUES (?, ?)",
          [customerId, assignedServerId],
        );
      }
      await addAuditEvent({
        actorUserId: user.id,
        action: "customer.created",
        outcome: "success",
        details: { customerId, name: input.data.name, deviceLinked: true, serverId: input.data.serverId, serverIds, serverName: defaultServer.name, durationSeconds: input.data.durationSeconds ?? null, expiresAt: expiry.toISOString(), dataLimitBytes },
      }, connection);
      await connection.commit();
      res.status(201).json({
        id: customerId,
        name: input.data.name,
        deviceLinked: true,
        note: input.data.note,
        serverId: input.data.serverId,
        serverIds,
        serverName: defaultServer.name,
        serverProtocol: defaultServer.protocol,
        expiresAt: expiry.toISOString(),
        dataLimitBytes,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if ((error as { code?: string })?.code === "ER_DUP_ENTRY") {
        res.status(409).json({ error: "device_id_already_exists" });
        return;
      }
      throw error;
    } finally {
      connection.release();
    }
  }));

  router.put("/admin/customers/:id", requireAdmin, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const params = z.object({ id: uuidSchema }).safeParse(req.params);
    const input = z.object({
      name: z.string().trim().min(1).max(191),
      deviceId: z.string().trim().min(36).max(36).refine((value) => normalizeCustomerDeviceId(value) !== null, "Enter a valid Device ID from Nexus Lite Settings.").transform((value) => normalizeCustomerDeviceId(value)!).optional(),
      note: z.string().trim().max(1000).default(""),
      serverId: uuidSchema,
      serverIds: z.array(uuidSchema).min(1).optional(),
      ownerUserId: uuidSchema.optional(),
      expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      durationSeconds: z.coerce.number().int().min(1).max(3153600000).optional(),
      dataLimitBytes: z.string().regex(/^(?:0|[1-9]\d*)$/).optional(),
      dataLimitGb: z.coerce.number().finite().positive().max(100000).optional(), dailyLimitBytes: z.string().regex(/^(?:0|[1-9]\d*)$/).nullable().optional(), weeklyLimitBytes: z.string().regex(/^(?:0|[1-9]\d*)$/).nullable().optional(), monthlyLimitBytes: z.string().regex(/^(?:0|[1-9]\d*)$/).nullable().optional(),
    }).refine((value) => (value.durationSeconds !== undefined || value.expiresAt !== undefined) && (value.dataLimitBytes !== undefined || value.dataLimitGb !== undefined)).safeParse(req.body);
    if (!params.success || !input.success) { res.status(400).json({ error: "invalid_request" }); return; }
    const serverIds = normalizeCustomerServerIds(input.data.serverId, input.data.serverIds);
    if (!serverIds) { res.status(400).json({ error: "default_server_must_be_assigned" }); return; }
    const expiry = input.data.durationSeconds !== undefined ? new Date(Date.now() + input.data.durationSeconds * 1000) : expiryFromDate(input.data.expiresAt!);
    if (!expiry || expiry.getTime() <= Date.now()) { res.status(400).json({ error: "invalid_duration_or_expiry" }); return; }
    const dataLimit = requestedDataLimitBytes(input.data, MAX_CUSTOMER_LIMIT_BYTES);
    if (!dataLimit) { res.status(400).json({ error: "invalid_data_limit" }); return; }
    const dataLimitBytes = dataLimit.toString();
    const user = actor(res);
    const scope = await resolveCustomerCreatorId(String(res.locals.adminRole ?? ""), user.id, input.data.ownerUserId);
    if ("error" in scope) { res.status(scope.error === "owner_access_required" ? 403 : 404).json({ error: scope.error }); return; }
    const connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute<RowDataPacket[]>(
        "SELECT id, name, server_id, device_id FROM vpn_customers WHERE id = ? AND created_by_user_id = ? FOR UPDATE",
        [params.data.id, scope.creatorId],
      );
      const customer = rows[0];
      if (!customer) { await connection.rollback(); res.status(404).json({ error: "customer_not_found" }); return; }
      if (!input.data.deviceId && !customer.device_id) { await connection.rollback(); res.status(400).json({ error: "customer_device_id_required" }); return; }
      const serverWorkspace = res.locals.adminRole === "super_admin" ? " AND created_by_user_id = ?" : "";
      const adminRestriction = res.locals.adminRole === "admin" ? " AND id IN (SELECT server_id FROM admin_server_access WHERE admin_user_id = ?)" : "";
      const [servers] = await connection.execute<RowDataPacket[]>(
        `SELECT id, name, protocol FROM vpn_servers
         WHERE id IN (${serverIds.map(() => "?").join(", ")}) AND active = TRUE${serverWorkspace}${adminRestriction} FOR UPDATE`,
        [...serverIds, ...(serverWorkspace ? [user.id] : []), ...(adminRestriction ? [user.id] : [])],
      );
      if (servers.length !== serverIds.length) { await connection.rollback(); res.status(400).json({ error: "server_not_available" }); return; }
      const defaultServer = servers.find((server) => server.id === input.data.serverId)!;
      await connection.execute(
        "UPDATE vpn_customers SET name = ?, device_id = ?, server_id = ?, expires_at = ?, data_limit_bytes = ?, note = ? WHERE id = ?",
        [input.data.name, input.data.deviceId ?? customer.device_id, input.data.serverId, expiry, dataLimitBytes, input.data.note, customer.id],
      );
      await connection.execute("DELETE FROM customer_server_access WHERE customer_id = ?", [customer.id]);
      for (const assignedServerId of serverIds) {
        await connection.execute(
          "INSERT INTO customer_server_access (customer_id, server_id) VALUES (?, ?)",
          [customer.id, assignedServerId],
        );
      }
      await addAuditEvent({
        actorUserId: user.id,
        action: "customer.updated",
        outcome: "success",
        details: {
          customerId: customer.id,
          deviceIdUpdated: Boolean(input.data.deviceId),
          previousServerId: customer.server_id,
          serverId: input.data.serverId,
          serverIds,
          serverName: defaultServer.name,
          expiresAt: expiry.toISOString(),
          dataLimitBytes,
          noteUpdated: true,
        },
      }, connection);
      await connection.commit();
      res.json({ id: customer.id, name: input.data.name, deviceLinked: true, note: input.data.note, serverId: input.data.serverId, serverIds, serverName: defaultServer.name, serverProtocol: defaultServer.protocol, expiresAt: expiry.toISOString(), dataLimitBytes });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if ((error as { code?: string })?.code === "ER_DUP_ENTRY") { res.status(409).json({ error: "device_id_already_exists" }); return; }
      throw error;
    } finally { connection.release(); }
  }));

  router.post("/admin/customers/:id/adjust", requireAdmin, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const params = z.object({ id: uuidSchema }).safeParse(req.params);
    const body = z.object({ daysDelta: z.coerce.number().int().min(-36500).max(36500), dataDeltaBytes: z.string().regex(/^-?(?:0|[1-9]\d*)$/) })
      .refine((value) => value.daysDelta !== 0 || BigInt(value.dataDeltaBytes) !== 0n).safeParse(req.body);
    const query = z.object({ ownerUserId: uuidSchema.optional() }).safeParse(req.query);
    if (!params.success || !body.success || !query.success) { res.status(400).json({ error: "invalid_adjustment" }); return; }
    const user = actor(res);
    const scope = await resolveCustomerCreatorId(String(res.locals.adminRole ?? ""), user.id, query.data.ownerUserId);
    if ("error" in scope) { res.status(scope.error === "owner_access_required" ? 403 : 404).json({ error: scope.error }); return; }
    const connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute<RowDataPacket[]>(
        "SELECT id, name, expires_at AS expiresAt, CAST(data_limit_bytes AS CHAR) AS dataLimitBytes FROM vpn_customers WHERE id = ? AND created_by_user_id = ? FOR UPDATE",
        [params.data.id, scope.creatorId],
      );
      const customer = rows[0];
      if (!customer) { await connection.rollback(); res.status(404).json({ error: "customer_not_found" }); return; }
      const previousExpiry = new Date(customer.expiresAt as string | Date);
      const dayBase = body.data.daysDelta > 0 ? Math.max(Date.now(), previousExpiry.getTime()) : previousExpiry.getTime();
      const nextExpiry = new Date(dayBase + body.data.daysDelta * 86_400_000);
      if (!Number.isFinite(nextExpiry.getTime())) { await connection.rollback(); res.status(400).json({ error: "adjustment_out_of_range" }); return; }
      let nextLimit: bigint;
      try { nextLimit = BigInt(applyByteDelta(String(customer.dataLimitBytes), body.data.dataDeltaBytes)); }
      catch { await connection.rollback(); res.status(400).json({ error: "data_limit_would_be_invalid" }); return; }
      if (nextLimit > MAX_CUSTOMER_LIMIT_BYTES) { await connection.rollback(); res.status(400).json({ error: "adjustment_out_of_range" }); return; }
      await connection.execute("UPDATE vpn_customers SET expires_at = ?, data_limit_bytes = ? WHERE id = ?", [nextExpiry, nextLimit.toString(), customer.id]);
      await audit(connection, user.id, "customer.allowance_adjusted", {
        customerId: customer.id, name: customer.name, daysDelta: body.data.daysDelta,
        previousExpiresAt: previousExpiry.toISOString(), expiresAt: nextExpiry.toISOString(),
        dataDeltaBytes: body.data.dataDeltaBytes, previousDataLimitBytes: String(customer.dataLimitBytes), dataLimitBytes: nextLimit.toString(),
      });
      await connection.commit();
      res.json({ id: customer.id, expiresAt: nextExpiry.toISOString(), dataLimitBytes: nextLimit.toString() });
    } catch (error) { await connection.rollback().catch(() => undefined); throw error; }
    finally { connection.release(); }
  }));

  router.post("/admin/customers/:id/extend", requireAdmin, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const params = z.object({ id: uuidSchema }).safeParse(req.params);
    const body = z.object({ days: z.coerce.number().int().min(1).max(3650) }).safeParse(req.body);
    if (!params.success || !body.success) { res.status(400).json({ error: "invalid_request" }); return; }
    const user = actor(res);
    const query = z.object({ ownerUserId: uuidSchema.optional() }).safeParse(req.query);
    if (!query.success) { res.status(400).json({ error: "invalid_owner_user_id" }); return; }
    const scope = await resolveCustomerCreatorId(String(res.locals.adminRole ?? ""), user.id, query.data.ownerUserId);
    if ("error" in scope) { res.status(scope.error === "owner_access_required" ? 403 : 404).json({ error: scope.error }); return; }
    const connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute<RowDataPacket[]>(
        "SELECT id, name, expires_at FROM vpn_customers WHERE id = ? AND created_by_user_id = ? FOR UPDATE",
        [params.data.id, scope.creatorId],
      );
      const customer = rows[0];
      if (!customer) { await connection.rollback(); res.status(404).json({ error: "customer_not_found" }); return; }
      const previousExpiry = new Date(customer.expires_at as string | Date);
      const nextExpiry = new Date(Math.max(Date.now(), previousExpiry.getTime()) + body.data.days * 24 * 60 * 60 * 1000);
      await connection.execute("UPDATE vpn_customers SET expires_at = ? WHERE id = ?", [nextExpiry, customer.id]);
      await addAuditEvent({
        actorUserId: user.id,
        action: "customer.expiry_extended",
        outcome: "success",
        details: { customerId: customer.id, days: body.data.days, previousExpiresAt: previousExpiry.toISOString(), expiresAt: nextExpiry.toISOString() },
      }, connection);
      await connection.commit();
      res.json({ id: customer.id, expiresAt: nextExpiry.toISOString(), daysAdded: body.data.days });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally { connection.release(); }
  }));

  router.post("/admin/customers/:id/messages", requireAdmin, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const params = z.object({ id: uuidSchema }).safeParse(req.params);
    const body = z.object({ message: z.string().trim().min(1).max(1000) }).safeParse(req.body);
    if (!params.success || !body.success) { res.status(400).json({ error: "invalid_request" }); return; }
    const user = actor(res);
    const senderRole = res.locals.adminRole === "owner" ? "owner" : "admin";
    const query = z.object({ ownerUserId: uuidSchema.optional() }).safeParse(req.query);
    if (!query.success) { res.status(400).json({ error: "invalid_owner_user_id" }); return; }
    const scope = await resolveCustomerCreatorId(String(res.locals.adminRole ?? ""), user.id, query.data.ownerUserId);
    if ("error" in scope) { res.status(scope.error === "owner_access_required" ? 403 : 404).json({ error: scope.error }); return; }
    const connection = await getPool().getConnection();
    const messageId = randomUUID();
    try {
      await connection.beginTransaction();
      const [customers] = await connection.execute<RowDataPacket[]>(
        "SELECT id FROM vpn_customers WHERE id = ? AND created_by_user_id = ? FOR UPDATE",
        [params.data.id, scope.creatorId],
      );
      if (!customers[0]) {
        await connection.rollback();
        res.status(404).json({ error: "customer_not_found" });
        return;
      }
      await connection.execute(
        `INSERT INTO customer_messages (id, customer_id, sender_user_id, sender_role, message_text)
         VALUES (?, ?, ?, ?, ?)`,
        [messageId, params.data.id, user.id, senderRole, body.data.message],
      );
      await audit(connection, user.id, "customer.message_sent", {
        customerId: params.data.id,
        messageId,
        senderRole,
      });
      await connection.commit();
      res.status(201).json({ id: messageId, senderRole, message: body.data.message });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally { connection.release(); }
  }));

  router.post("/admin/messages/broadcast", requireAdmin, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const body = broadcastRequestSchema.safeParse(req.body);
    if (!body.success) { res.status(400).json({ error: "invalid_request", details: body.error.flatten() }); return; }
    const user = actor(res);
    const senderRole = res.locals.adminRole === "owner" ? "owner" : "admin";
    if (!broadcastAudienceAllowedForRole(senderRole, body.data.audience)) { res.status(403).json({ error: "owner_access_required" }); return; }
    const allWorkspaces = broadcastUsesAllCustomerWorkspaces(body.data.audience);
    if (allWorkspaces && body.data.ownerUserId) { res.status(400).json({ error: "workspace_scope_not_allowed_for_all_users" }); return; }
    let customerCreatorId: string | null = null;
    if (!allWorkspaces) {
      const scope = await resolveCustomerCreatorId(String(res.locals.adminRole ?? ""), user.id, body.data.ownerUserId);
      if ("error" in scope) { res.status(scope.error === "owner_access_required" ? 403 : 404).json({ error: scope.error }); return; }
      customerCreatorId = scope.creatorId;
    }
    const connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      let customerRecipientCount = 0;
      let activePublicPlugCount = 0;
      if (broadcastWritesCustomers(body.data.audience)) {
        const creatorFilter = allWorkspaces ? "" : " AND c.created_by_user_id = ?";
        const params = [user.id, senderRole, body.data.message, ...(customerCreatorId ? [customerCreatorId] : [])];
        const [result] = await connection.execute(
          `INSERT INTO customer_messages (id, customer_id, sender_user_id, sender_role, message_text)
           SELECT UUID(), c.id, ?, ?, ?
           FROM vpn_customers c
           JOIN vpn_servers s ON s.id = c.server_id AND s.active = TRUE
           WHERE c.device_id IS NOT NULL AND c.active = TRUE AND c.expires_at > UTC_TIMESTAMP(3)
             ${creatorFilter}`,
          params,
        );
        customerRecipientCount = (result as { affectedRows?: number }).affectedRows ?? 0;
      }
      if (broadcastWritesFreePlugs(body.data.audience)) {
        const [[plugCount]] = await connection.execute<RowDataPacket[]>(
          `SELECT COUNT(*) AS total FROM free_plugs p
           JOIN vpn_servers s ON s.id = p.server_id
           WHERE p.active = TRUE AND s.active = TRUE`,
        );
        activePublicPlugCount = Number(plugCount?.total ?? 0);
        await connection.execute(
          `INSERT INTO free_plug_messages (id, sender_user_id, sender_role, message_text)
           VALUES (?, ?, ?, ?)`,
          [randomUUID(), user.id, senderRole, body.data.message],
        );
      }
      if (body.data.audience === "customers" && customerRecipientCount === 0) {
        await connection.rollback();
        res.status(409).json({ error: "no_active_customers_to_message" });
        return;
      }
      if (customerRecipientCount === 0 && activePublicPlugCount === 0) {
        await connection.rollback();
        res.status(409).json({ error: "no_active_broadcast_audience" });
        return;
      }
      await audit(connection, user.id, body.data.audience === "customers" ? "customer.messages_broadcast_sent" : "messages.broadcast_sent", {
        ...(body.data.audience === "customers" ? { recipientCount: customerRecipientCount } : {}),
        audience: body.data.audience,
        customerRecipientCount,
        activePublicPlugCount,
        senderRole,
      });
      await connection.commit();
      res.status(201).json({ audience: body.data.audience, ...broadcastCounts(customerRecipientCount, activePublicPlugCount), ...(body.data.audience === "customers" ? { recipientCount: customerRecipientCount } : {}), senderRole });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally { connection.release(); }
  }));

  router.delete("/admin/customers/:id", requireAdmin, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const params = z.object({ id: uuidSchema }).safeParse(req.params);
    if (!params.success) { res.status(400).json({ error: "invalid_request" }); return; }
    const user = actor(res);
    const query = z.object({ ownerUserId: uuidSchema.optional() }).safeParse(req.query);
    if (!query.success) { res.status(400).json({ error: "invalid_owner_user_id" }); return; }
    const scope = await resolveCustomerCreatorId(String(res.locals.adminRole ?? ""), user.id, query.data.ownerUserId);
    if ("error" in scope) { res.status(scope.error === "owner_access_required" ? 403 : 404).json({ error: scope.error }); return; }
    const connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute<RowDataPacket[]>(
        "SELECT id, name FROM vpn_customers WHERE id = ? AND created_by_user_id = ? FOR UPDATE",
        [params.data.id, scope.creatorId],
      );
      const customer = rows[0];
      if (!customer) {
        await connection.rollback();
        res.status(404).json({ error: "customer_not_found" });
        return;
      }
      await connection.execute("DELETE FROM vpn_customers WHERE id = ?", [customer.id]);
      await addAuditEvent({
        actorUserId: user.id,
        action: "customer.deleted",
        outcome: "success",
        details: { customerId: customer.id, name: customer.name },
      }, connection);
      await connection.commit();
      res.json({ id: params.data.id, deleted: true });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally {
      connection.release();
    }
  }));

  router.get("/admin/team", requireAdmin, requireWorkspaceOwner, wrap(async (_req, res) => {
    noStore(res);
    const user = actor(res), role = String(res.locals.adminRole ?? "");
    const scopeClause = role === "super_admin" ? "WHERE p.created_by_user_id = ? AND a.role = 'admin'" : "";
    const [accounts] = await getPool().execute<RowDataPacket[]>(
      `SELECT p.user_id AS userId,
              CASE WHEN p.access_code_hash IS NOT NULL THEN COALESCE(NULLIF(u.display_name, ''), CONCAT('Admin ', RIGHT(p.user_id, 8))) ELSE p.username END AS username,
              p.access_code_hash IS NOT NULL AS codeLogin, p.active AS credentialActive, a.role, a.active AS accountActive, p.created_at AS createdAt
       FROM panel_credentials p JOIN admin_users a ON a.user_id = p.user_id
       LEFT JOIN app_users u ON u.id = p.user_id
       ${scopeClause}
       ORDER BY FIELD(a.role, 'owner', 'admin'), p.username`,
      role === "super_admin" ? [user.id] : [],
    );
    const ids = accounts.filter((account) => account.role === "admin").map((account) => String(account.userId));
    const accessRows = ids.length ? (await getPool().execute<RowDataPacket[]>(`SELECT admin_user_id AS userId, server_id AS serverId FROM admin_server_access WHERE admin_user_id IN (${ids.map(() => "?").join(",")})`, ids))[0] : [];
    const byAdmin = new Map<string, string[]>();
    for (const row of accessRows) byAdmin.set(String(row.userId), [...(byAdmin.get(String(row.userId)) ?? []), String(row.serverId)]);
    res.json({ accounts: accounts.map((account) => ({ ...account, serverIds: byAdmin.get(String(account.userId)) ?? [] })) });
  }));

  router.post("/admin/team/:userId/servers", requireAdmin, requireOwner, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const params = z.object({ userId: uuidSchema }).safeParse(req.params);
    const body = z.object({ serverIds: z.array(uuidSchema).max(100) }).strict().safeParse(req.body);
    if (!params.success || !body.success || new Set(body.data.serverIds).size !== body.data.serverIds.length) { res.status(400).json({ error: "invalid_server_access" }); return; }
    const owner = actor(res), connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      const [targets] = await connection.execute<RowDataPacket[]>("SELECT a.role FROM admin_users a JOIN panel_credentials p ON p.user_id = a.user_id WHERE a.user_id = ? FOR UPDATE", [params.data.userId]);
      if (!targets[0] || targets[0].role !== "admin") { await connection.rollback(); res.status(404).json({ error: "admin_account_not_found" }); return; }
      if (body.data.serverIds.length) {
        const [available] = await connection.execute<RowDataPacket[]>(`SELECT id FROM vpn_servers WHERE active = TRUE AND id IN (${body.data.serverIds.map(() => "?").join(",")}) FOR UPDATE`, body.data.serverIds);
        if (available.length !== body.data.serverIds.length) { await connection.rollback(); res.status(400).json({ error: "server_not_available" }); return; }
      }
      await connection.execute("DELETE FROM admin_server_access WHERE admin_user_id = ?", [params.data.userId]);
      for (const serverId of body.data.serverIds) await connection.execute("INSERT INTO admin_server_access (admin_user_id, server_id) VALUES (?, ?)", [params.data.userId, serverId]);
      await audit(connection, owner.id, "admin.server_access_updated", { adminUserId: params.data.userId, serverIds: body.data.serverIds });
      await connection.commit();
      res.json({ userId: params.data.userId, serverIds: body.data.serverIds });
    } catch (error) { await connection.rollback().catch(() => undefined); throw error; }
    finally { connection.release(); }
  }));

  router.post("/admin/team", requireAdmin, requireWorkspaceOwner, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const currentRole = String(res.locals.adminRole ?? "");
    const body = z.object({ role: z.enum(["admin", "super_admin"]).optional(), name: z.string().trim().min(1).max(120), username: z.string().trim().min(3).max(64).regex(/^[A-Za-z0-9._-]+$/).optional(), password: z.string().min(12).max(1024).optional() }).strict().safeParse(req.body);
    if (!body.success) { res.status(400).json({ error: "invalid_admin_account", message: "Enter a valid display name; Super Admins need a username and a password of at least 12 characters." }); return; }
    const targetRole = body.data.role ?? "admin";
    if ((currentRole === "super_admin" && targetRole !== "admin") || (targetRole === "super_admin" && currentRole !== "owner")) { res.status(403).json({ error: "owner_access_required" }); return; }
    if (targetRole === "super_admin" && (!body.data.username || !body.data.password)) { res.status(400).json({ error: "username_and_password_required" }); return; }
    if (targetRole === "admin" && (body.data.username !== undefined || body.data.password !== undefined)) { res.status(400).json({ error: "admin_uses_access_code" }); return; }
    const creator = actor(res); const userId = randomUUID();
    const username = targetRole === "super_admin" ? body.data.username!.trim().toLowerCase() : `admin-${userId.slice(0, 8)}`;
    const accessCode = targetRole === "admin" ? `NEXUS-${randomBytes(18).toString("hex").toUpperCase()}` : null;
    const accessCodeHash = accessCode ? sha256(accessCode) : null;
    const passwordHash = await hashPanelPassword(targetRole === "super_admin" ? body.data.password! : randomBytes(32).toString("base64url"));
    const connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute("INSERT INTO app_users (id, open_id, email, display_name) VALUES (?, ?, NULL, ?)", [userId, `panel:${userId}`, body.data.name]);
      await connection.execute("INSERT INTO admin_users (user_id, role, active) VALUES (?, ?, TRUE)", [userId, targetRole]);
      await connection.execute("INSERT INTO panel_credentials (user_id, username, password_hash, access_code_hash, active, created_by_user_id) VALUES (?, ?, ?, ?, TRUE, ?)", [userId, username, passwordHash, accessCodeHash, creator.id]);
      await audit(connection, creator.id, targetRole === "super_admin" ? "super_admin.account_created" : "admin.account_created", { userId, name: body.data.name, role: targetRole, loginType: targetRole === "admin" ? "access_code" : "password" });
      await connection.commit();
      res.status(201).json({ userId, name: body.data.name, ...(accessCode ? { accessCode } : { username }), role: targetRole, active: true });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if ((error as { code?: string }).code === "ER_DUP_ENTRY") { res.status(409).json({ error: "username_already_exists" }); return; }
      throw error;
    } finally { connection.release(); }
  }));

  router.post("/admin/team/:userId/access-code", requireAdmin, requireWorkspaceOwner, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const params = z.object({ userId: uuidSchema }).safeParse(req.params);
    if (!params.success) { res.status(400).json({ error: "invalid_request" }); return; }
    const owner = actor(res); const connection = await getPool().getConnection();
    const accessCode = `NEXUS-${randomBytes(18).toString("hex").toUpperCase()}`;
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute<RowDataPacket[]>(
        "SELECT p.active AS credentialActive, p.created_by_user_id AS createdByUserId, a.role, a.active AS accountActive FROM panel_credentials p JOIN admin_users a ON a.user_id = p.user_id WHERE p.user_id = ? FOR UPDATE",
        [params.data.userId],
      );
      if (!rows[0] || rows[0].role !== "admin" || (res.locals.adminRole === "super_admin" && rows[0].createdByUserId !== owner.id)) { await connection.rollback(); res.status(404).json({ error: "admin_account_not_found" }); return; }
      if (!rows[0].credentialActive || !rows[0].accountActive) { await connection.rollback(); res.status(409).json({ error: "admin_account_inactive" }); return; }
      await connection.execute("UPDATE panel_credentials SET access_code_hash = ? WHERE user_id = ?", [sha256(accessCode), params.data.userId]);
      await connection.execute("DELETE FROM app_sessions WHERE user_id = ?", [params.data.userId]);
      await audit(connection, owner.id, "admin.access_code_rotated", { userId: params.data.userId });
      await connection.commit();
      res.json({ userId: params.data.userId, accessCode, active: true });
    } catch (error) { await connection.rollback().catch(() => undefined); throw error; }
    finally { connection.release(); }
  }));

  router.delete("/admin/team/:userId", requireAdmin, requireWorkspaceOwner, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const params = z.object({ userId: uuidSchema }).safeParse(req.params);
    if (!params.success) { res.status(400).json({ error: "invalid_request" }); return; }
    const owner = actor(res), connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute<RowDataPacket[]>("SELECT p.username, p.active AS credentialActive, p.created_by_user_id AS createdByUserId, a.role, a.active AS accountActive FROM panel_credentials p JOIN admin_users a ON a.user_id = p.user_id WHERE p.user_id = ? FOR UPDATE", [params.data.userId]);
      const directSuperAdminDelete = ownerMayDeleteSuperAdminDirectly(String(res.locals.adminRole ?? ""), rows[0]?.role);
      const manageableRole = rows[0]?.role === "admin" || directSuperAdminDelete;
      if (!rows[0] || !manageableRole || (res.locals.adminRole === "super_admin" && rows[0].createdByUserId !== owner.id)) { await connection.rollback(); res.status(404).json({ error: "admin_account_not_found" }); return; }
      if ((rows[0].credentialActive || rows[0].accountActive) && !directSuperAdminDelete) {
        await connection.execute("UPDATE panel_credentials SET active = FALSE WHERE user_id = ?", [params.data.userId]);
        await connection.execute("UPDATE admin_users SET active = FALSE WHERE user_id = ?", [params.data.userId]);
        await connection.execute("DELETE FROM app_sessions WHERE user_id = ?", [params.data.userId]);
        await audit(connection, owner.id, "admin.account_revoked", { username: String(rows[0].username), source: "legacy_delete_action" });
        await connection.commit();
        res.json({ userId: params.data.userId, deleted: false, revoked: true, active: false });
        return;
      }
      if (directSuperAdminDelete) await connection.execute("UPDATE admin_users SET active = FALSE WHERE user_id = ?", [params.data.userId]);
      await connection.execute("DELETE FROM panel_credentials WHERE user_id = ?", [params.data.userId]);
      await connection.execute("DELETE FROM app_sessions WHERE user_id = ?", [params.data.userId]);
      await audit(connection, owner.id, directSuperAdminDelete ? "super_admin.account_deleted" : "admin.account_deleted", { userId: params.data.userId, username: String(rows[0].username), retainedCustomerHistory: true, loginCredentialsRemoved: true });
      await connection.commit();
      res.json({ userId: params.data.userId, deleted: true, retainedCustomerHistory: true, retainedWorkspaceData: directSuperAdminDelete });
    } catch (error) { await connection.rollback().catch(() => undefined); throw error; }
    finally { connection.release(); }
  }));

  router.get("/admin/manager-limits", requireAdmin, requireOwner, wrap(async (_req, res) => {
    noStore(res);
    try {
      const [rows] = await getPool().execute<RowDataPacket[]>(
        `SELECT CAST(customer_daily_limit_bytes AS CHAR) AS customerDailyLimitBytes,
                CAST(customer_weekly_limit_bytes AS CHAR) AS customerWeeklyLimitBytes,
                CAST(customer_monthly_limit_bytes AS CHAR) AS customerMonthlyLimitBytes,
                CAST(tweaks_daily_limit_bytes AS CHAR) AS tweaksDailyLimitBytes,
                CAST(tweaks_weekly_limit_bytes AS CHAR) AS tweaksWeeklyLimitBytes,
                CAST(tweaks_monthly_limit_bytes AS CHAR) AS tweaksMonthlyLimitBytes,
                updated_at AS updatedAt
         FROM manager_period_limits WHERE setting_id = 1 LIMIT 1`,
      );
      if (!rows[0]) { res.status(503).json({ error: "manager_limits_unavailable" }); return; }
      res.json(managerLimitResponse(rows[0]));
    } catch {
      res.status(503).json({ error: "manager_limits_unavailable" });
    }
  }));

  router.put("/admin/manager-limits", requireAdmin, requireOwner, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const body = managerLimitBodySchema.safeParse(req.body);
    if (!body.success) { res.status(400).json({ error: "invalid_manager_limits" }); return; }
    const owner = actor(res);
    const connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      const [settings] = await connection.execute<RowDataPacket[]>(
        "SELECT setting_id FROM manager_period_limits WHERE setting_id = 1 FOR UPDATE",
      );
      if (!settings[0]) { await connection.rollback(); res.status(503).json({ error: "manager_limits_unavailable" }); return; }
      const values = body.data;
      await connection.execute(
        `UPDATE manager_period_limits SET
           customer_daily_limit_bytes = ?, customer_weekly_limit_bytes = ?, customer_monthly_limit_bytes = ?,
           tweaks_daily_limit_bytes = ?, tweaks_weekly_limit_bytes = ?, tweaks_monthly_limit_bytes = ?,
           updated_by_user_id = ?
         WHERE setting_id = 1`,
        [values.customerDailyLimitBytes, values.customerWeeklyLimitBytes, values.customerMonthlyLimitBytes,
          values.tweaksDailyLimitBytes, values.tweaksWeeklyLimitBytes, values.tweaksMonthlyLimitBytes, owner.id],
      );
      await audit(connection, owner.id, "manager.period_limits_updated", { ...values });
      const [updated] = await connection.execute<RowDataPacket[]>(
        `SELECT CAST(customer_daily_limit_bytes AS CHAR) AS customerDailyLimitBytes,
                CAST(customer_weekly_limit_bytes AS CHAR) AS customerWeeklyLimitBytes,
                CAST(customer_monthly_limit_bytes AS CHAR) AS customerMonthlyLimitBytes,
                CAST(tweaks_daily_limit_bytes AS CHAR) AS tweaksDailyLimitBytes,
                CAST(tweaks_weekly_limit_bytes AS CHAR) AS tweaksWeeklyLimitBytes,
                CAST(tweaks_monthly_limit_bytes AS CHAR) AS tweaksMonthlyLimitBytes,
                updated_at AS updatedAt
         FROM manager_period_limits WHERE setting_id = 1 LIMIT 1`,
      );
      await connection.commit();
      res.json(managerLimitResponse(updated[0]));
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally {
      connection.release();
    }
  }));

  router.post("/admin/team/:userId/revoke", requireAdmin, requireWorkspaceOwner, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const params = z.object({ userId: uuidSchema }).safeParse(req.params);
    if (!params.success) { res.status(400).json({ error: "invalid_request" }); return; }
    const owner = actor(res); const connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute<RowDataPacket[]>("SELECT p.username, p.created_by_user_id AS createdByUserId, a.role FROM panel_credentials p JOIN admin_users a ON a.user_id = p.user_id WHERE p.user_id = ? FOR UPDATE", [params.data.userId]);
      const manageableRole = rows[0]?.role === "admin" || (res.locals.adminRole === "owner" && rows[0]?.role === "super_admin");
      if (!rows[0] || !manageableRole || (res.locals.adminRole === "super_admin" && rows[0].createdByUserId !== owner.id)) { await connection.rollback(); res.status(404).json({ error: "admin_account_not_found" }); return; }
      await connection.execute("UPDATE panel_credentials SET active = FALSE WHERE user_id = ?", [params.data.userId]);
      await connection.execute("UPDATE admin_users SET active = FALSE WHERE user_id = ?", [params.data.userId]);
      await connection.execute("DELETE FROM app_sessions WHERE user_id = ?", [params.data.userId]);
      await audit(connection, owner.id, "admin.account_revoked", { username: rows[0].username as string });
      await connection.commit(); res.json({ userId: params.data.userId, active: false });
    } catch (error) { await connection.rollback().catch(() => undefined); throw error; }
    finally { connection.release(); }
  }));

  router.post("/admin/team/:userId/access", requireAdmin, requireWorkspaceOwner, requireSameOrigin, wrap(async (req, res) => {
    noStore(res);
    const params = z.object({ userId: uuidSchema }).safeParse(req.params);
    const body = z.object({ active: z.boolean() }).strict().safeParse(req.body);
    if (!params.success || !body.success) { res.status(400).json({ error: "invalid_request" }); return; }
    const owner = actor(res), currentRole = String(res.locals.adminRole ?? "");
    const connection = await getPool().getConnection();
    let freshAccessCode: string | null = null;
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute<RowDataPacket[]>(
        `SELECT p.username, p.active AS credentialActive, p.created_by_user_id AS createdByUserId,
                a.role, a.active AS accountActive
         FROM panel_credentials p JOIN admin_users a ON a.user_id = p.user_id
         WHERE p.user_id = ? FOR UPDATE`, [params.data.userId],
      );
      const target = rows[0];
      const manageableRole = target?.role === "admin" || (currentRole === "owner" && target?.role === "super_admin");
      if (!target || !manageableRole || (currentRole === "super_admin" && target.createdByUserId !== owner.id)) {
        await connection.rollback(); res.status(404).json({ error: "admin_account_not_found" }); return;
      }
      if (body.data.active) {
        freshAccessCode = target.role === "admin" ? `NEXUS-${randomBytes(18).toString("hex").toUpperCase()}` : null;
        if (target.role === "admin" && !freshAccessCode) { await connection.rollback(); res.status(500).json({ error: "access_code_generation_failed" }); return; }
        await connection.execute("UPDATE panel_credentials SET active = TRUE, access_code_hash = COALESCE(?, access_code_hash) WHERE user_id = ?", [freshAccessCode ? sha256(freshAccessCode) : null, params.data.userId]);
        await connection.execute("UPDATE admin_users SET active = TRUE WHERE user_id = ?", [params.data.userId]);
        await connection.execute("DELETE FROM app_sessions WHERE user_id = ?", [params.data.userId]);
        await audit(connection, owner.id, target.role === "super_admin" ? "super_admin.access_enabled" : "admin.access_enabled", { userId: params.data.userId, username: String(target.username) });
      } else {
        await connection.execute("UPDATE panel_credentials SET active = FALSE WHERE user_id = ?", [params.data.userId]);
        await connection.execute("UPDATE admin_users SET active = FALSE WHERE user_id = ?", [params.data.userId]);
        await connection.execute("DELETE FROM app_sessions WHERE user_id = ?", [params.data.userId]);
        await audit(connection, owner.id, target.role === "super_admin" ? "super_admin.access_disabled" : "admin.access_disabled", { userId: params.data.userId, username: String(target.username) });
      }
      await connection.commit();
      res.json({ userId: params.data.userId, active: body.data.active, ...(freshAccessCode ? { accessCode: freshAccessCode } : {}) });
    } catch (error) { await connection.rollback().catch(() => undefined); throw error; }
    finally { connection.release(); }
  }));
}
