import { randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Request, Response, NextFunction } from "express";
import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { parse, serialize } from "cookie";
import { getPool, sha256, type RowDataPacket, type UserRecord } from "./db.js";

const scrypt = promisify(scryptCb);
const SESSION_COOKIE = "vpn_admin_session";
const SESSION_LIFETIME_MS = 8 * 60 * 60 * 1000;
const OWNER_USERNAME = "mdhplug";

type AuthenticatedUser = UserRecord;

function firstHeaderValue(value: string | undefined): string | undefined {
  return value?.split(",")[0]?.trim();
}

export function getPublicOrigin(req: Request): string {
  const proto = (firstHeaderValue(req.get("x-forwarded-proto")) ?? req.protocol).toLowerCase();
  const host = firstHeaderValue(req.get("x-forwarded-host")) ?? req.get("host");
  if (!host || !["https", "http"].includes(proto)) throw new Error("Could not determine the public application origin.");
  const origin = new URL(`${proto}://${host}`);
  if (origin.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)) throw new Error("Authentication requires HTTPS.");
  return origin.origin;
}

function cookieOptions(req: Request, maxAge: number) {
  const isHttps = new URL(getPublicOrigin(req)).protocol === "https:";
  return { httpOnly: true, secure: isHttps, sameSite: isHttps ? ("none" as const) : ("lax" as const), path: "/", maxAge: Math.floor(maxAge / 1000) };
}

function cookies(req: Request): Record<string, string | undefined> { return parse(req.headers.cookie ?? ""); }

export async function hashPanelPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, 64) as Buffer;
  return `scrypt$${salt.toString("base64url")}$${derived.toString("base64url")}`;
}

export async function verifyPanelPassword(password: string, encoded: string): Promise<boolean> {
  const [scheme, saltText, hashText] = encoded.split("$");
  if (scheme !== "scrypt" || !saltText || !hashText) return false;
  const expected = Buffer.from(hashText, "base64url");
  const actual = await scrypt(password, Buffer.from(saltText, "base64url"), expected.length) as Buffer;
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

async function ensureBootstrapOwner(): Promise<void> {
  const password = process.env.NEXUS_OWNER_BOOTSTRAP_PASSWORD;
  if (!password) throw new Error("Owner bootstrap secret is not configured.");
  const connection = await getPool().getConnection();
  try {
    await connection.beginTransaction();
    const [ownerCredentials] = await connection.execute<RowDataPacket[]>(
      `SELECT p.user_id AS userId, p.username
       FROM panel_credentials p JOIN admin_users a ON a.user_id = p.user_id
       WHERE a.role = 'owner' ORDER BY a.active DESC LIMIT 1 FOR UPDATE`,
    );
    const owner = ownerCredentials[0];
    const [usernameRows] = await connection.execute<RowDataPacket[]>(
      "SELECT user_id AS userId FROM panel_credentials WHERE username = ? FOR UPDATE", [OWNER_USERNAME],
    );
    if (usernameRows[0] && usernameRows[0].userId !== owner?.userId) {
      throw new Error("The requested Owner username is already assigned to another account.");
    }
    if (owner) {
      const userId = owner.userId as string;
      if (owner.username !== OWNER_USERNAME) {
        const hash = await hashPanelPassword(password);
        await connection.execute(
          "UPDATE panel_credentials SET username = ?, password_hash = ? WHERE user_id = ?",
          [OWNER_USERNAME, hash, userId],
        );
        await connection.execute("UPDATE app_users SET display_name = ? WHERE id = ?", [OWNER_USERNAME, userId]);
        await connection.execute("DELETE FROM app_sessions WHERE user_id = ?", [userId]);
      }
      await connection.commit();
      return;
    }
    const [ownerRows] = await connection.execute<RowDataPacket[]>(
      "SELECT user_id AS userId FROM admin_users WHERE role = 'owner' ORDER BY active DESC LIMIT 1 FOR UPDATE",
    );
    let userId = ownerRows[0]?.userId as string | undefined;
    if (!userId) {
      userId = randomUUID();
      await connection.execute("INSERT INTO app_users (id, open_id, email, display_name) VALUES (?, ?, NULL, ?)", [userId, `panel:${userId}`, OWNER_USERNAME]);
      await connection.execute("INSERT INTO admin_users (user_id, role, active) VALUES (?, 'owner', TRUE)", [userId]);
    }
    const hash = await hashPanelPassword(password);
    await connection.execute("INSERT INTO panel_credentials (user_id, username, password_hash, active) VALUES (?, ?, ?, TRUE)", [userId, OWNER_USERNAME, hash]);
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally { connection.release(); }
}

async function sessionUser(req: Request): Promise<AuthenticatedUser | null> {
  const token = cookies(req)[SESSION_COOKIE];
  if (!token || token.length < 32 || token.length > 256) return null;
  const [rows] = await getPool().execute<RowDataPacket[]>(
    `SELECT u.id, u.open_id AS openId, u.email, u.display_name AS displayName
     FROM app_sessions s JOIN app_users u ON u.id = s.user_id
     JOIN panel_credentials p ON p.user_id = u.id AND p.active = TRUE
     WHERE s.token_hash = ? AND s.expires_at > UTC_TIMESTAMP(3) LIMIT 1`, [sha256(token)],
  );
  const row = rows[0];
  return row ? { id: row.id as string, openId: row.openId as string, email: row.email as string | null, displayName: row.displayName as string } : null;
}

export async function authenticateUser(req: Request): Promise<AuthenticatedUser | null> {
  const authHeader = req.get("authorization");
  if (authHeader?.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token.length < 16 || token.length > 8192) return null;
    return upsertUser(await fetchManusIdentity(token));
  }
  return sessionUser(req);
}

export async function upsertUser(identity: ManusIdentity): Promise<AuthenticatedUser> {
  if (!identity.openId || identity.openId.length > 191) throw new Error("Identity provider returned an invalid user identifier.");
  const pool = getPool();
  const email = identity.email?.trim().toLowerCase() || null;
  const displayName = (identity.name || identity.displayName || email || "VPN user").slice(0, 191);
  await pool.execute(`INSERT INTO app_users (id, open_id, email, display_name) VALUES (?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE email = VALUES(email), display_name = VALUES(display_name)`, [randomUUID(), identity.openId, email, displayName]);
  const [rows] = await pool.execute<RowDataPacket[]>("SELECT id FROM app_users WHERE open_id = ? LIMIT 1", [identity.openId]);
  if (!rows[0]) throw new Error("Could not persist the authenticated user.");
  return { id: rows[0].id as string, openId: identity.openId, email, displayName };
}

export type ManusIdentity = { openId: string; email?: string | null; name?: string | null; displayName?: string | null };

export async function fetchManusIdentity(accessToken: string): Promise<ManusIdentity> {
  const base = process.env.MANUS_OAUTH_API_URL;
  if (!base) throw new Error("Android identity validation is not configured.");
  const response = await fetch(`${base.replace(/\/+$/, "")}/webdev.v1.WebDevAuthPublicService/GetUserInfo`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ accessToken }), signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error("Identity provider rejected the access token.");
  const data = await response.json() as ManusIdentity;
  if (!data?.openId) throw new Error("Identity provider returned an invalid identity.");
  return data;
}

export async function authenticateAdminSession(req: Request): Promise<AuthenticatedUser | null> {
  const user = await sessionUser(req);
  if (!user) return null;
  const [rows] = await getPool().execute<RowDataPacket[]>("SELECT role FROM admin_users WHERE user_id = ? AND active = TRUE LIMIT 1", [user.id]);
  return rows.length ? user : null;
}

export async function requireBearerUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const header = req.get("authorization");
    if (!header?.startsWith("Bearer ")) { res.status(401).json({ error: "bearer_authentication_required" }); return; }
    const token = header.slice(7).trim();
    if (token.length < 16 || token.length > 8192) { res.status(401).json({ error: "authentication_required" }); return; }
    res.locals.user = await upsertUser(await fetchManusIdentity(token));
    next();
  } catch { res.status(401).json({ error: "authentication_required" }); }
}

export async function requireUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const user = await authenticateUser(req);
    if (!user) { res.status(401).json({ error: "authentication_required" }); return; }
    res.locals.user = user; next();
  } catch { res.status(401).json({ error: "authentication_required" }); }
}

export async function requireAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const user = await authenticateAdminSession(req);
    if (!user) { res.status(403).json({ error: "administrator_access_required" }); return; }
    res.locals.user = user;
    const [rows] = await getPool().execute<RowDataPacket[]>("SELECT role FROM admin_users WHERE user_id = ? AND active = TRUE LIMIT 1", [user.id]);
    res.locals.adminRole = rows[0]?.role as string | undefined;
    next();
  } catch { res.status(403).json({ error: "administrator_access_required" }); }
}

export function requireOwner(_req: Request, res: Response, next: NextFunction): void {
  if (res.locals.adminRole !== "owner") { res.status(403).json({ error: "owner_access_required" }); return; }
  next();
}

/** Allows Owner or Super Admin workspace controls; routes must still enforce creator scoping for Super Admins. */
export function requireWorkspaceOwner(_req: Request, res: Response, next: NextFunction): void {
  if (res.locals.adminRole !== "owner" && res.locals.adminRole !== "super_admin") {
    res.status(403).json({ error: "workspace_owner_access_required" });
    return;
  }
  next();
}

export function requireSameOrigin(req: Request, res: Response, next: NextFunction): void {
  try {
    if (!req.get("origin") || req.get("origin") !== getPublicOrigin(req)) { res.status(403).json({ error: "same_origin_request_required" }); return; }
    next();
  } catch { res.status(403).json({ error: "same_origin_request_required" }); }
}

const panelLoginLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 8, standardHeaders: "draft-7", legacyHeaders: false, message: { error: "login_rate_limited" } });

export function registerAuthRoutes(router: Router): void {
  router.post("/auth/login", panelLoginLimiter, requireSameOrigin, async (req, res) => {
    try {
      await ensureBootstrapOwner();
      const accessCode = typeof req.body?.accessCode === "string" ? req.body.accessCode.trim().toUpperCase() : "";
      const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
      const password = typeof req.body?.password === "string" ? req.body.password : "";
      if (accessCode && !/^NEXUS-[0-9A-F]{36}$/.test(accessCode)) { res.status(401).json({ error: "invalid_credentials" }); return; }
      if (!accessCode && (!username || username.length > 64 || password.length < 1 || password.length > 1024)) { res.status(400).json({ error: "invalid_credentials" }); return; }
      const lookupField = accessCode ? "p.access_code_hash" : "p.username";
      const lookupValue = accessCode ? sha256(accessCode) : username.toLowerCase();
      const [rows] = await getPool().execute<RowDataPacket[]>(
        `SELECT p.user_id AS userId, p.password_hash AS passwordHash, p.active AS credentialActive,
                CASE WHEN p.access_code_hash IS NOT NULL THEN COALESCE(NULLIF(u.display_name, ''), CONCAT('Admin ', RIGHT(p.user_id, 8))) ELSE p.username END AS username,
                u.open_id AS openId, u.email, u.display_name AS displayName, a.role, a.active AS accountActive
         FROM panel_credentials p JOIN app_users u ON u.id = p.user_id
         JOIN admin_users a ON a.user_id = p.user_id
         WHERE ${lookupField} = ? LIMIT 1`, [lookupValue],
      );
      const row = rows[0];
      const credentialValid = accessCode ? Boolean(row) : Boolean(row && await verifyPanelPassword(password, row.passwordHash as string));
      if (!row || !row.credentialActive || !row.accountActive || !credentialValid) {
        res.status(401).json({ error: "invalid_credentials" }); return;
      }
      const rawSession = randomBytes(32).toString("base64url");
      await getPool().execute("INSERT INTO app_sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)", [randomUUID(), row.userId, sha256(rawSession), new Date(Date.now() + SESSION_LIFETIME_MS)]);
      res.setHeader("Set-Cookie", serialize(SESSION_COOKIE, rawSession, cookieOptions(req, SESSION_LIFETIME_MS)));
      res.setHeader("Cache-Control", "no-store");
      const displayName = row.username as string;
      res.json({ authenticated: true, isAdmin: true, role: row.role, user: { id: row.userId, username: displayName, displayName } });
    } catch (error) {
      res.status(503).json({ error: "panel_login_unavailable", message: error instanceof Error ? error.message : "Panel login unavailable." });
    }
  });

  router.get("/auth/me", async (req, res) => {
    try {
      const user = await sessionUser(req);
      if (!user) { res.status(401).json({ authenticated: false }); return; }
      const [[account]] = await getPool().execute<RowDataPacket[]>("SELECT CASE WHEN p.access_code_hash IS NOT NULL THEN COALESCE(NULLIF(u.display_name, ''), CONCAT('Admin ', RIGHT(p.user_id, 8))) ELSE p.username END AS username, a.role FROM panel_credentials p JOIN admin_users a ON a.user_id = p.user_id LEFT JOIN app_users u ON u.id = p.user_id WHERE p.user_id = ? AND p.active = TRUE AND a.active = TRUE LIMIT 1", [user.id]);
      if (!account) { res.status(401).json({ authenticated: false }); return; }
      res.setHeader("Cache-Control", "no-store");
      res.json({ authenticated: true, isAdmin: true, role: account.role, user: { id: user.id, username: account.username, displayName: account.username } });
    } catch { res.status(401).json({ authenticated: false }); }
  });

  router.post("/auth/logout", requireSameOrigin, async (req, res) => {
    const token = cookies(req)[SESSION_COOKIE];
    if (token) await getPool().execute("DELETE FROM app_sessions WHERE token_hash = ?", [sha256(token)]).catch(() => undefined);
    res.setHeader("Set-Cookie", serialize(SESSION_COOKIE, "", cookieOptions(req, 0)));
    res.json({ ok: true });
  });
}
