import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { Router, type Request, type Response, type NextFunction } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { addAuditEvent, getPool, type DeviceStatus, type PoolConnection, type RowDataPacket, type UserRecord } from "./db.js";
import { registerAuthRoutes, requireAdmin, requireBearerUser, requireSameOrigin } from "./auth.js";
import { registerManagementRoutes, resolveCustomerCreatorId } from "./management.js";
import { registerCustomerAuthRoutes } from "./customer-auth.js";
import { parseCustomerServerConfiguration } from "./customer-config.js";
import { activityWorkspaceScope } from "./activity-scope.js";

const router = Router();
const uuidSchema = z.string().uuid();
const deviceStatusSchema = z.enum(["pending", "approved", "rejected", "revoked"]);
const deviceStatusLimiter = rateLimit({ windowMs: 60_000, limit: 180, standardHeaders: "draft-7", legacyHeaders: false, message: { error: "device_status_rate_limited" } });

function wrap(handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => {
    void handler(req, res, next).catch(next);
  };
}

function currentUser(res: Response): UserRecord {
  return res.locals.user as UserRecord;
}

function setNoStore(res: Response): void {
  res.setHeader("Cache-Control", "no-store");
}

function normalizedPublicKey(pem: string): { pem: string; fingerprint: string } {
  if (pem.length < 80 || pem.length > 4096) throw new Error("invalid_public_key");
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("unsupported_public_key");
  }
  const der = key.export({ type: "spki", format: "der" });
  return { pem: key.export({ type: "spki", format: "pem" }).toString(), fingerprint: createHash("sha256").update(der).digest("hex") };
}

function signedMessage(input: { challengeId: string; nonce: string; userId: string; deviceId: string }): string {
  return `vpn-device-v1\n${input.challengeId}\n${input.nonce}\n${input.userId}\n${input.deviceId}`;
}

function verifySignature(publicKeyPem: string, message: string, signatureBase64: string): boolean {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(signatureBase64) || signatureBase64.length < 80 || signatureBase64.length > 256) return false;
  try {
    return verify("sha256", Buffer.from(message, "utf8"), publicKeyPem, Buffer.from(signatureBase64, "base64"));
  } catch {
    return false;
  }
}

async function saveAuditWithConnection(connection: PoolConnection, actorUserId: string, deviceRowId: string, action: string, outcome: "success" | "denied" | "failure", details?: Record<string, unknown>): Promise<void> {
  await addAuditEvent({ actorUserId, targetDeviceId: deviceRowId, action, outcome, details }, connection);
}

const retiredDeviceAccessPaths = new Set([
  "/devices/challenge", "/devices/enroll", "/devices/authorize",
  "/nexus/devices/challenge", "/nexus/devices/enroll", "/nexus/devices/authorize",
]);
router.use((req, res, next) => {
  if (req.method === "POST" && retiredDeviceAccessPaths.has(req.path)) {
    setNoStore(res);
    res.status(410).json({ error: "customer_login_required", message: "Sign in with your customer username and password in Nexus Lite." });
    return;
  }
  next();
});

registerAuthRoutes(router);
registerManagementRoutes(router);
registerCustomerAuthRoutes(router);

router.get("/health", (_req, res) => {
  res.json({ ok: true, service: "vpn-device-control" });
});

const challengeLimiter = rateLimit({
  windowMs: 60_000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "rate_limit_exceeded" },
});
const proofLimiter = rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: "draft-7", legacyHeaders: false, message: { error: "rate_limit_exceeded" } });

router.post("/devices/challenge", challengeLimiter, requireBearerUser, wrap(async (_req, res) => {
  setNoStore(res);
  const user = currentUser(res);
  const body = z.object({
    deviceId: uuidSchema,
    publicKeyPem: z.string().min(80).max(4096).optional(),
  }).safeParse(_req.body);
  if (!body.success) {
    res.status(400).json({ error: "invalid_request", details: body.error.flatten() });
    return;
  }

  const pool = getPool();
  const [bans] = await pool.execute<RowDataPacket[]>("SELECT device_id FROM banned_devices WHERE device_id = ? LIMIT 1", [body.data.deviceId.toLowerCase()]);
  if (bans.length) { res.status(403).json({ error: "device_banned" }); return; }
  const [devices] = await pool.execute<RowDataPacket[]>(
    "SELECT id, user_id, public_key_pem, status FROM device_registrations WHERE device_id = ? LIMIT 1",
    [body.data.deviceId],
  );
  let purpose: "enroll" | "authorize";
  let publicKeyPem: string;
  if (devices.length > 0) {
    const device = devices[0];
    if (device.user_id !== user.id) {
      res.status(409).json({ error: "device_id_already_registered" });
      return;
    }
    if (device.status === "revoked") {
      res.status(409).json({ error: "device_revoked" });
      return;
    }
    purpose = "authorize";
    publicKeyPem = device.public_key_pem as string;
  } else {
    if (!body.data.publicKeyPem) {
      res.status(404).json({ error: "device_not_registered_public_key_required" });
      return;
    }
    try {
      publicKeyPem = normalizedPublicKey(body.data.publicKeyPem).pem;
    } catch {
      res.status(400).json({ error: "invalid_public_key", expected: "EC P-256 SubjectPublicKeyInfo PEM" });
      return;
    }
    purpose = "enroll";
  }

  const challengeId = randomUUID();
  const nonce = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + 2 * 60_000);
  await pool.execute(
    `INSERT INTO device_challenges (id, user_id, device_id, purpose, nonce, public_key_pem, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [challengeId, user.id, body.data.deviceId, purpose, nonce, publicKeyPem, expiresAt],
  );
  res.status(201).json({
    challengeId,
    deviceId: body.data.deviceId,
    purpose,
    messageToSign: signedMessage({ challengeId, nonce, userId: user.id, deviceId: body.data.deviceId }),
    expiresAt: expiresAt.toISOString(),
    signatureAlgorithm: "SHA256withECDSA",
  });
}));

router.post("/devices/enroll", proofLimiter, requireBearerUser, wrap(async (req, res) => {
  setNoStore(res);
  const user = currentUser(res);
  const body = z.object({
    challengeId: uuidSchema,
    signatureBase64: z.string().min(80).max(256),
    label: z.string().trim().min(1).max(80).default("Android device"),
  }).safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "invalid_request", details: body.error.flatten() });
    return;
  }

  const connection = await getPool().getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT id, device_id, purpose, nonce, public_key_pem, expires_at, used_at
       FROM device_challenges WHERE id = ? AND user_id = ? FOR UPDATE`,
      [body.data.challengeId, user.id],
    );
    const challenge = rows[0];
    if (!challenge || challenge.purpose !== "enroll" || challenge.used_at || new Date(challenge.expires_at).getTime() <= Date.now()) {
      await connection.rollback();
      res.status(410).json({ error: "challenge_expired_or_invalid" });
      return;
    }
    const message = signedMessage({ challengeId: challenge.id as string, nonce: challenge.nonce as string, userId: user.id, deviceId: challenge.device_id as string });
    if (!verifySignature(challenge.public_key_pem as string, message, body.data.signatureBase64)) {
      await connection.rollback();
      res.status(401).json({ error: "device_key_proof_invalid" });
      return;
    }

    const [bans] = await connection.execute<RowDataPacket[]>("SELECT device_id FROM banned_devices WHERE device_id = ? LIMIT 1", [String(challenge.device_id).toLowerCase()]);
    if (bans.length) { await connection.commit(); res.status(403).json({ authorized: false, error: "device_banned" }); return; }
    await connection.execute("UPDATE device_challenges SET used_at = UTC_TIMESTAMP(3) WHERE id = ?", [challenge.id]);
    const [assignments] = await connection.execute<RowDataPacket[]>(
      `SELECT c.id FROM vpn_customers c JOIN vpn_servers s ON s.id = c.server_id
       WHERE c.device_id = ? AND c.active = TRUE AND c.expires_at > UTC_TIMESTAMP(3) AND s.active = TRUE
       LIMIT 1 FOR UPDATE`,
      [challenge.device_id],
    );
    const hasActiveCustomer = assignments.length > 0;
    const [existingRows] = await connection.execute<RowDataPacket[]>(
      "SELECT id, user_id, key_fingerprint, status FROM device_registrations WHERE device_id = ? FOR UPDATE",
      [challenge.device_id],
    );
    let deviceRowId: string;
    let status: DeviceStatus;
    if (existingRows.length > 0) {
      const existing = existingRows[0];
      if (existing.user_id !== user.id) {
        await connection.rollback();
        res.status(409).json({ error: "device_id_already_registered" });
        return;
      }
      const submittedFingerprint = normalizedPublicKey(challenge.public_key_pem as string).fingerprint;
      if (existing.key_fingerprint !== submittedFingerprint) {
        await connection.rollback();
        res.status(409).json({ error: "device_key_mismatch" });
        return;
      }
      deviceRowId = existing.id as string;
      status = existing.status as DeviceStatus;
      await connection.execute("UPDATE device_registrations SET last_seen_at = UTC_TIMESTAMP(3), label = ? WHERE id = ?", [body.data.label, deviceRowId]);
    } else {
      deviceRowId = randomUUID();
      const normalizedKey = normalizedPublicKey(challenge.public_key_pem as string);
      status = "pending";
      await connection.execute(
        `INSERT INTO device_registrations (id, device_id, user_id, label, public_key_pem, key_fingerprint, status, approved_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, IF(? = 'approved', UTC_TIMESTAMP(3), NULL), UTC_TIMESTAMP(3))`,
        [deviceRowId, challenge.device_id, user.id, body.data.label, normalizedKey.pem, normalizedKey.fingerprint, status, status],
      );
      await saveAuditWithConnection(connection, user.id, deviceRowId, "device.enrolled", "success", { status, customerAssignmentMatched: hasActiveCustomer, fingerprint: normalizedKey.fingerprint.slice(0, 16) });
    }

    await connection.commit();
    res.status(existingRows.length > 0 ? 200 : 201).json({
      deviceId: challenge.device_id,
      status,
      requiresAdminApproval: status === "pending",
      tunnelAccessGranted: status === "approved",
    });
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
}));

router.post("/devices/authorize", proofLimiter, requireBearerUser, wrap(async (req, res) => {
  setNoStore(res);
  const user = currentUser(res);
  const body = z.object({ challengeId: uuidSchema, signatureBase64: z.string().min(80).max(256) }).safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "invalid_request", details: body.error.flatten() });
    return;
  }

  const connection = await getPool().getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT c.id, c.device_id, c.nonce, c.public_key_pem, c.expires_at, c.used_at, d.id AS device_row_id, d.status
       FROM device_challenges c JOIN device_registrations d ON d.device_id = c.device_id
       WHERE c.id = ? AND c.user_id = ? AND d.user_id = ? FOR UPDATE`,
      [body.data.challengeId, user.id, user.id],
    );
    const challenge = rows[0];
    if (!challenge || challenge.used_at || new Date(challenge.expires_at).getTime() <= Date.now()) {
      await connection.rollback();
      res.status(410).json({ error: "challenge_expired_or_invalid" });
      return;
    }
    const message = signedMessage({ challengeId: challenge.id as string, nonce: challenge.nonce as string, userId: user.id, deviceId: challenge.device_id as string });
    if (!verifySignature(challenge.public_key_pem as string, message, body.data.signatureBase64)) {
      await connection.rollback();
      res.status(401).json({ error: "device_key_proof_invalid" });
      return;
    }
    await connection.execute("UPDATE device_challenges SET used_at = UTC_TIMESTAMP(3) WHERE id = ?", [challenge.id]);
    await connection.execute("UPDATE device_registrations SET last_seen_at = UTC_TIMESTAMP(3) WHERE id = ?", [challenge.device_row_id]);
    const [assignments] = await connection.execute<RowDataPacket[]>(
      `SELECT c.id AS customer_id, c.expires_at, s.id AS server_id, s.name AS server_name, s.protocol, s.configuration_ciphertext
       FROM vpn_customers c JOIN vpn_servers s ON s.id = c.server_id
       WHERE c.device_id = ? AND c.active = TRUE AND c.expires_at > UTC_TIMESTAMP(3) AND s.active = TRUE
         AND (NOT EXISTS (SELECT 1 FROM admin_users au WHERE au.user_id = c.created_by_user_id AND au.role = 'admin')
              OR EXISTS (SELECT 1 FROM admin_server_access asa WHERE asa.admin_user_id = c.created_by_user_id AND asa.server_id = s.id))
       LIMIT 1 FOR UPDATE`,
      [challenge.device_id],
    );
    const assignment = assignments[0];
    const allowed = challenge.status === "approved" && !!assignment;
    await saveAuditWithConnection(connection, user.id, challenge.device_row_id as string, "device.authorization_checked", allowed ? "success" : "denied", { status: challenge.status as string, customerAssignmentMatched: !!assignment, protocol: assignment?.protocol });
    if (!allowed) {
      await connection.commit();
      res.status(403).json({ authorized: false, status: challenge.status, error: "assignment_or_approval_inactive" });
      return;
    }
    if (!["vless", "v2ray/tcp", "vless_proxy", "ssh", "tls_sni"].includes(assignment.protocol as string) || !assignment.configuration_ciphertext) {
      await connection.commit();
      res.status(422).json({ authorized: false, status: challenge.status, protocol: assignment.protocol, error: assignment.protocol === "ssh" ? "ssh_client_unavailable" : "server_configuration_unavailable" });
      return;
    }
    let configuration: unknown;
    try {
      const { decryptServerConfig } = await import("./management.js");
      configuration = JSON.parse(decryptServerConfig(assignment.configuration_ciphertext as string));
      if (parseCustomerServerConfiguration(assignment.protocol as string, JSON.stringify(configuration)) === null) throw new Error("bad_server_config");
    } catch {
      await saveAuditWithConnection(connection, user.id, challenge.device_row_id as string, "device.configuration_delivery", "failure", { reason: "invalid_or_unavailable_xray_config" });
      await connection.commit();
      res.status(503).json({ authorized: false, error: "server_configuration_unavailable" });
      return;
    }
    await saveAuditWithConnection(connection, user.id, challenge.device_row_id as string, "device.configuration_delivered", "success", { serverId: assignment.server_id, protocol: assignment.protocol });
    await connection.commit();
    res.json({ authorized: true, status: challenge.status, protocol: assignment.protocol, serverName: assignment.server_name, expiresAt: assignment.expires_at, configuration });
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
}));


// Nexus Lite device-key API. This flow intentionally does not use Manus bearer tokens.
async function deviceIdentity(deviceId: string): Promise<{id:string; device?: RowDataPacket}> {
  const pool = getPool();
  const [rows] = await pool.execute<RowDataPacket[]>("SELECT id, user_id, public_key_pem, key_fingerprint, status FROM device_registrations WHERE device_id = ? LIMIT 1", [deviceId]);
  if (rows[0]) return { id: rows[0].user_id as string, device: rows[0] };
  const id = randomUUID();
  await pool.execute("INSERT INTO app_users (id, open_id, email, display_name) VALUES (?, ?, NULL, 'Nexus Lite device') ON DUPLICATE KEY UPDATE id = id", [id, `nexus-device:${deviceId}`]);
  const [users] = await pool.execute<RowDataPacket[]>("SELECT id FROM app_users WHERE open_id = ? LIMIT 1", [`nexus-device:${deviceId}`]);
  return { id: users[0].id as string };
}

router.get("/nexus/device-status", deviceStatusLimiter, wrap(async (req, res) => {
  setNoStore(res);
  const query = z.object({ deviceId: uuidSchema }).safeParse(req.query);
  if (!query.success) { res.status(400).json({ error: "invalid_device_id" }); return; }
  const [rows] = await getPool().execute<RowDataPacket[]>("SELECT device_id FROM banned_devices WHERE device_id = ? LIMIT 1", [query.data.deviceId.toLowerCase()]);
  res.json({ banned: rows.length > 0 });
}));

router.post("/nexus/devices/challenge", challengeLimiter, wrap(async (req,res) => {
  setNoStore(res);
  const body=z.object({deviceId:uuidSchema,publicKeyPem:z.string().min(80).max(4096).optional()}).safeParse(req.body);
  if(!body.success){res.status(400).json({error:"invalid_request"});return;}
  const [bans] = await getPool().execute<RowDataPacket[]>("SELECT device_id FROM banned_devices WHERE device_id = ? LIMIT 1", [body.data.deviceId.toLowerCase()]);
  if (bans.length) { res.status(403).json({ error: "device_banned" }); return; }
  const identity=await deviceIdentity(body.data.deviceId); const device=identity.device;
  if(device && device.status === "revoked"){res.status(403).json({error:"device_revoked"});return;}
  let purpose:"enroll"|"authorize"; let pem:string;
  if(device){purpose="authorize"; pem=device.public_key_pem as string;
    if(body.data.publicKeyPem && normalizedPublicKey(body.data.publicKeyPem).fingerprint !== device.key_fingerprint){res.status(409).json({error:"device_key_mismatch"});return;}
  } else { if(!body.data.publicKeyPem){res.status(400).json({error:"public_key_required"});return;} try{pem=normalizedPublicKey(body.data.publicKeyPem).pem;}catch{res.status(400).json({error:"invalid_public_key"});return;} purpose="enroll"; }
  const id=randomUUID(), nonce=randomBytes(32).toString("hex"), expires=new Date(Date.now()+120000);
  await getPool().execute("INSERT INTO device_challenges (id,user_id,device_id,purpose,nonce,public_key_pem,expires_at) VALUES (?,?,?,?,?,?,?)",[id,identity.id,body.data.deviceId,purpose,nonce,pem,expires]);
  res.status(201).json({challengeId:id,deviceId:body.data.deviceId,purpose,messageToSign:signedMessage({challengeId:id,nonce,userId:identity.id,deviceId:body.data.deviceId}),expiresAt:expires.toISOString(),signatureAlgorithm:"SHA256withECDSA"});
}));

router.post("/nexus/devices/enroll", proofLimiter, wrap(async(req,res)=>{
	 setNoStore(res); const b=z.object({challengeId:uuidSchema,signatureBase64:z.string().min(80).max(256),label:z.string().trim().min(1).max(80).default("Name not provided")}).safeParse(req.body); if(!b.success){res.status(400).json({error:"invalid_request"});return;}
 const c=await getPool().getConnection(); try { await c.beginTransaction(); const [rows]=await c.execute<RowDataPacket[]>("SELECT id,user_id,device_id,purpose,nonce,public_key_pem,expires_at,used_at FROM device_challenges WHERE id=? FOR UPDATE",[b.data.challengeId]); const ch=rows[0];
 if(!ch||ch.purpose!=="enroll"||ch.used_at||new Date(ch.expires_at).getTime()<=Date.now()){await c.rollback();res.status(410).json({error:"challenge_expired_or_invalid"});return;}
 if(!verifySignature(ch.public_key_pem as string,signedMessage({challengeId:ch.id as string,nonce:ch.nonce as string,userId:ch.user_id as string,deviceId:ch.device_id as string}),b.data.signatureBase64)){await c.rollback();res.status(401).json({error:"device_key_proof_invalid"});return;}
 await c.execute("UPDATE device_challenges SET used_at=UTC_TIMESTAMP(3) WHERE id=?",[ch.id]); const [existing]=await c.execute<RowDataPacket[]>("SELECT id,user_id,key_fingerprint,status FROM device_registrations WHERE device_id=? FOR UPDATE",[ch.device_id]); const fp=normalizedPublicKey(ch.public_key_pem as string).fingerprint;
 if(existing.length){await c.rollback();res.status(409).json({error:"device_id_already_registered"});return;}
 const rowId=randomUUID(); await c.execute("INSERT INTO device_registrations (id,device_id,user_id,label,public_key_pem,key_fingerprint,status,last_seen_at) VALUES (?,?,?,?,?,?, 'pending',UTC_TIMESTAMP(3))",[rowId,ch.device_id,ch.user_id,b.data.label,normalizedPublicKey(ch.public_key_pem as string).pem,fp]);
 await saveAuditWithConnection(c,ch.user_id as string,rowId,"device.enrolled","success",{status:"pending",fingerprint:fp.slice(0,16)}); await c.commit(); res.status(201).json({deviceId:ch.device_id,status:"pending",requiresAdminApproval:true,tunnelAccessGranted:false});
 } catch(e){await c.rollback().catch(()=>{});throw e;} finally{c.release();}
}));

router.post("/nexus/devices/authorize", proofLimiter, wrap(async(req,res)=>{
 setNoStore(res); const b=z.object({challengeId:uuidSchema,signatureBase64:z.string().min(80).max(256)}).safeParse(req.body); if(!b.success){res.status(400).json({error:"invalid_request"});return;} const c=await getPool().getConnection();
 try{await c.beginTransaction(); const [rows]=await c.execute<RowDataPacket[]>(`SELECT x.id,x.user_id,x.device_id,x.nonce,x.public_key_pem,x.expires_at,x.used_at,d.id AS row_id,d.status,d.key_fingerprint FROM device_challenges x JOIN device_registrations d ON d.device_id=x.device_id AND d.user_id=x.user_id WHERE x.id=? AND x.purpose='authorize' FOR UPDATE`,[b.data.challengeId]); const x=rows[0];
 if(!x||x.used_at||new Date(x.expires_at).getTime()<=Date.now()){await c.rollback();res.status(410).json({error:"challenge_expired_or_invalid"});return;}
 if(normalizedPublicKey(x.public_key_pem as string).fingerprint!==x.key_fingerprint||!verifySignature(x.public_key_pem as string,signedMessage({challengeId:x.id as string,nonce:x.nonce as string,userId:x.user_id as string,deviceId:x.device_id as string}),b.data.signatureBase64)){await c.rollback();res.status(401).json({error:"device_key_proof_invalid"});return;}
 const [bans]=await c.execute<RowDataPacket[]>("SELECT device_id FROM banned_devices WHERE device_id=? LIMIT 1",[String(x.device_id).toLowerCase()]); if(bans.length){await c.commit();res.status(403).json({authorized:false,error:"device_banned"});return;}
 await c.execute("UPDATE device_challenges SET used_at=UTC_TIMESTAMP(3) WHERE id=?",[x.id]); await c.execute("UPDATE device_registrations SET last_seen_at=UTC_TIMESTAMP(3) WHERE id=?",[x.row_id]);
 const [as]=await c.execute<RowDataPacket[]>(`SELECT c.id AS customer_id,c.expires_at,s.id AS server_id,s.name AS server_name,s.protocol,s.configuration_ciphertext FROM vpn_customers c JOIN vpn_servers s ON s.id=c.server_id WHERE c.device_id=? AND c.active=TRUE AND c.expires_at>UTC_TIMESTAMP(3) AND s.active=TRUE AND (NOT EXISTS (SELECT 1 FROM admin_users au WHERE au.user_id=c.created_by_user_id AND au.role='admin') OR EXISTS (SELECT 1 FROM admin_server_access asa WHERE asa.admin_user_id=c.created_by_user_id AND asa.server_id=s.id)) LIMIT 1 FOR UPDATE`,[x.device_id]); const a=as[0], allowed=x.status==="approved"&&!!a;
 await saveAuditWithConnection(c,x.user_id as string,x.row_id as string,"device.authorization_checked",allowed?"success":"denied",{status:x.status,customerAssignmentMatched:!!a,protocol:a?.protocol});
 if(!allowed){await c.commit();res.status(403).json({authorized:false,status:x.status,error:"assignment_or_approval_inactive"});return;}
 if(!["vless","v2ray/tcp","vless_proxy","ssh","tls_sni"].includes(a.protocol as string)||!a.configuration_ciphertext){await c.commit();res.status(422).json({authorized:false,protocol:a.protocol,error:"server_configuration_unavailable"});return;}
 let configuration:unknown; try{const {decryptServerConfig}=await import("./management.js");const serialized=decryptServerConfig(a.configuration_ciphertext as string);configuration=parseCustomerServerConfiguration(a.protocol as string,serialized);if(configuration===null)throw Error();}catch{await saveAuditWithConnection(c,x.user_id as string,x.row_id as string,"device.configuration_delivery","failure",{reason:"invalid_or_unavailable_server_config"});await c.commit();res.status(503).json({authorized:false,error:"server_configuration_unavailable"});return;}
 await saveAuditWithConnection(c,x.user_id as string,x.row_id as string,"device.configuration_delivered","success",{serverId:a.server_id,protocol:a.protocol}); await c.commit();res.setHeader("Cache-Control","no-store");res.json({authorized:true,status:x.status,protocol:a.protocol,serverName:a.server_name,expiresAt:a.expires_at,configuration});
 }catch(e){await c.rollback().catch(()=>{});throw e;}finally{c.release();}
}));

router.get("/devices/me", requireBearerUser, wrap(async (_req, res) => {
  setNoStore(res);
  const user = currentUser(res);
  const [rows] = await getPool().execute<RowDataPacket[]>(
    `SELECT d.device_id AS deviceId, d.label, d.status, d.created_at AS createdAt, d.approved_at AS approvedAt,
            d.revoked_at AS revokedAt, d.last_seen_at AS lastSeenAt, d.key_fingerprint AS keyFingerprint,
            c.name AS customerName, c.expires_at AS customerExpiresAt, CAST(c.data_limit_bytes AS CHAR) AS dataLimitBytes,
            s.id AS serverId, s.name AS serverName, s.protocol AS serverProtocol
     FROM device_registrations d
     LEFT JOIN vpn_customers c ON c.device_id = d.device_id
     LEFT JOIN vpn_servers s ON s.id = c.server_id
     WHERE d.user_id = ? ORDER BY d.created_at DESC`,
    [user.id],
  );
  res.json({ devices: rows });
}));

router.get("/admin/overview", requireAdmin, wrap(async (_req, res) => {
  setNoStore(res);
  const role = String(res.locals.adminRole ?? "");
  const owner = role === "owner";
  const workspaceOwner = owner || role === "super_admin";
  const userId = currentUser(res).id;
  const customerOwnerFilter = " WHERE c.created_by_user_id = ?";
  const ownerParams = [userId];

  const [[customerCountRow]] = await getPool().execute<RowDataPacket[]>(
    `SELECT COUNT(*) AS total FROM vpn_customers c${customerOwnerFilter}`,
    ownerParams,
  );
  const [[serverCountRow]] = owner
    ? await getPool().execute<RowDataPacket[]>("SELECT COUNT(*) AS total FROM vpn_servers WHERE active = TRUE")
    : role === "super_admin"
      ? await getPool().execute<RowDataPacket[]>("SELECT COUNT(*) AS total FROM vpn_servers WHERE active = TRUE AND created_by_user_id = ?", [userId])
    : await getPool().execute<RowDataPacket[]>(
      `SELECT COUNT(DISTINCT COALESCE(a.server_id, c.server_id)) AS total FROM vpn_customers c
       LEFT JOIN customer_server_access a ON a.customer_id = c.id
       JOIN vpn_servers s ON s.id = COALESCE(a.server_id, c.server_id) AND s.active = TRUE
       WHERE c.created_by_user_id = ?`, [userId],
    );

  const [counts] = await getPool().execute<RowDataPacket[]>(
    `SELECT d.status, COUNT(*) AS total FROM device_registrations d
     WHERE EXISTS (SELECT 1 FROM vpn_customers c WHERE c.device_id = d.device_id AND c.created_by_user_id = ?)
     GROUP BY d.status`, [userId],
  );
  const totals: Record<string, number> = { pending: 0, approved: 0, rejected: 0, revoked: 0 };
  for (const row of counts) totals[row.status as string] = Number(row.total);
  const [[deviceCount]] = await getPool().execute<RowDataPacket[]>(
    `SELECT COUNT(*) AS total FROM device_registrations d
     WHERE EXISTS (SELECT 1 FROM vpn_customers c WHERE c.device_id = d.device_id AND c.created_by_user_id = ?)`, [userId],
  );
  const [[userCount]] = await getPool().execute<RowDataPacket[]>(
    `SELECT COUNT(DISTINCT d.user_id) AS total FROM device_registrations d
     WHERE EXISTS (SELECT 1 FROM vpn_customers c WHERE c.device_id = d.device_id AND c.created_by_user_id = ?)`, [userId],
  );

  let customerUsageAvailable = true;
  let customerSummary: RowDataPacket | null = null;
  let customerSessions: RowDataPacket[] = [];
  try {
    const [customerSummaryRows] = await getPool().execute<RowDataPacket[]>(
      `SELECT CAST(COALESCE(SUM(u.download_bytes), 0) AS CHAR) AS downloadBytes,
              CAST(COALESCE(SUM(u.upload_bytes), 0) AS CHAR) AS uploadBytes,
              CAST(COALESCE(SUM(CASE WHEN u.updated_at >= UTC_TIMESTAMP(3) - INTERVAL 120 SECOND THEN 1 ELSE 0 END), 0) AS CHAR) AS recentSessionCount
       FROM customer_usage_sessions u
       JOIN vpn_customers c ON c.id = u.customer_id WHERE c.created_by_user_id = ?`,
      ownerParams,
    );
    customerSummary = customerSummaryRows[0] ?? null;
    const [sessions] = await getPool().execute<RowDataPacket[]>(
      `SELECT u.session_id AS sessionId, c.name AS label, COALESCE(s.name, 'Unknown server') AS serverName,
              CAST(u.download_bytes AS CHAR) AS downloadBytes, CAST(u.upload_bytes AS CHAR) AS uploadBytes,
              u.updated_at AS updatedAt
       FROM customer_usage_sessions u
       JOIN vpn_customers c ON c.id = u.customer_id
       LEFT JOIN vpn_servers s ON s.id = c.server_id
       WHERE u.updated_at >= UTC_TIMESTAMP(3) - INTERVAL 120 SECOND AND c.created_by_user_id = ?
       ORDER BY u.updated_at DESC LIMIT 200`,
      ownerParams,
    );
    customerSessions = sessions;
  } catch (error) {
    const details = error as { code?: unknown; message?: unknown } | null;
    if (details?.code !== "ER_NO_SUCH_TABLE" || typeof details.message !== "string" || !details.message.includes("customer_usage_sessions")) throw error;
    customerUsageAvailable = false;
  }

  let freePlugUsageAvailable: boolean | null = workspaceOwner ? true : null;
  let freePlugSummary: RowDataPacket | null = null;
  let freePlugSessions: RowDataPacket[] = [];
  if (workspaceOwner) {
    try {
      const plugFilter = role === "super_admin" ? " WHERE p.created_by_user_id = ?" : "";
      const plugParams = role === "super_admin" ? [userId] : [];
      const [summaryRows] = await getPool().execute<RowDataPacket[]>(
        `SELECT CAST(COALESCE(SUM(u.download_bytes), 0) AS CHAR) AS downloadBytes,
                CAST(COALESCE(SUM(u.upload_bytes), 0) AS CHAR) AS uploadBytes,
                CAST(COALESCE(SUM(CASE WHEN u.updated_at >= UTC_TIMESTAMP(3) - INTERVAL 120 SECOND THEN 1 ELSE 0 END), 0) AS CHAR) AS recentSessionCount
         FROM free_plug_usage_sessions u JOIN free_plugs p ON p.id = u.free_plug_id${plugFilter}`,
        plugParams,
      );
      freePlugSummary = summaryRows[0] ?? null;
      const [sessions] = await getPool().execute<RowDataPacket[]>(
        `SELECT u.usage_session_id AS sessionId, p.name AS label, COALESCE(s.name, 'Unknown server') AS serverName,
                CAST(u.download_bytes AS CHAR) AS downloadBytes, CAST(u.upload_bytes AS CHAR) AS uploadBytes,
                u.updated_at AS updatedAt
         FROM free_plug_usage_sessions u
         JOIN free_plugs p ON p.id = u.free_plug_id
         LEFT JOIN vpn_servers s ON s.id = p.server_id
         WHERE u.updated_at >= UTC_TIMESTAMP(3) - INTERVAL 120 SECOND${role === "super_admin" ? " AND p.created_by_user_id = ?" : ""}
         ORDER BY u.updated_at DESC LIMIT 200`,
        plugParams,
      );
      freePlugSessions = sessions;
    } catch (error) {
      const details = error as { code?: unknown; message?: unknown } | null;
      if (details?.code !== "ER_NO_SUCH_TABLE" || typeof details.message !== "string" || !details.message.includes("free_plug_usage_sessions")) throw error;
      freePlugUsageAvailable = false;
    }
  }

  const customerDownload = String(customerSummary?.downloadBytes ?? "0");
  const customerUpload = String(customerSummary?.uploadBytes ?? "0");
  const plugDownload = String(freePlugSummary?.downloadBytes ?? "0");
  const plugUpload = String(freePlugSummary?.uploadBytes ?? "0");
  const addBytes = (left: string, right: string) => (BigInt(left || "0") + BigInt(right || "0")).toString();
  const recentSessions = [
    ...customerSessions.map((row) => ({ sessionId: String(row.sessionId), label: String(row.label), serverName: String(row.serverName), downloadBytes: String(row.downloadBytes), uploadBytes: String(row.uploadBytes), updatedAt: row.updatedAt, source: "customer" })),
    ...freePlugSessions.map((row) => ({ sessionId: String(row.sessionId), label: String(row.label), serverName: String(row.serverName), downloadBytes: String(row.downloadBytes), uploadBytes: String(row.uploadBytes), updatedAt: row.updatedAt, source: "free_plug" })),
  ].sort((left, right) => new Date(String(right.updatedAt)).getTime() - new Date(String(left.updatedAt)).getTime()).slice(0, 200);
  res.json({
    totals,
    deviceCount: Number(deviceCount.total),
    userCount: Number(userCount.total),
    customerCount: Number(customerCountRow.total),
    activeServerCount: Number(serverCountRow.total),
    reportingWindowSeconds: 120,
    refreshedAt: new Date().toISOString(),
    activeSessionCount: (customerUsageAvailable ? Number(customerSummary?.recentSessionCount ?? 0) : 0) + (workspaceOwner && freePlugUsageAvailable ? Number(freePlugSummary?.recentSessionCount ?? 0) : 0),
    bandwidth: {
      downloadBytes: addBytes(customerDownload, workspaceOwner && freePlugUsageAvailable ? plugDownload : "0"),
      uploadBytes: addBytes(customerUpload, workspaceOwner && freePlugUsageAvailable ? plugUpload : "0"),
      combinedBytes: addBytes(addBytes(customerDownload, customerUpload), workspaceOwner && freePlugUsageAvailable ? addBytes(plugDownload, plugUpload) : "0"),
    },
    usageTablesAvailable: { customer: customerUsageAvailable, freePlug: freePlugUsageAvailable },
    recentSessions,
  });
}));

router.get("/admin/activity", requireAdmin, wrap(async (req, res) => {
  setNoStore(res);
  const role = String(res.locals.adminRole ?? "");
  const query = z.object({ ownerUserId: uuidSchema.optional() }).safeParse(req.query);
  if (!query.success) { res.status(400).json({ error: "invalid_workspace_scope" }); return; }
  const resolved = await resolveCustomerCreatorId(role, currentUser(res).id, query.data.ownerUserId);
  if ("error" in resolved) {
    res.status(resolved.error === "owner_access_required" ? 403 : 404).json({ error: resolved.error });
    return;
  }
  const scope = activityWorkspaceScope(role, currentUser(res).id, resolved.creatorId);
  const pool = getPool();
  const [devices] = await pool.execute<RowDataPacket[]>(
    `SELECT c.device_id AS deviceId, d.label AS label,
            COALESCE(d.status, 'not_registered') AS status, d.created_at AS registeredAt,
            d.last_seen_at AS lastSeenAt, c.name AS customerName, c.active AS customerActive,
            c.expires_at AS customerExpiresAt, s.name AS serverName, s.active AS serverActive
     FROM vpn_customers c
     LEFT JOIN device_registrations d ON d.device_id = c.device_id
     LEFT JOIN vpn_servers s ON s.id = c.server_id
     WHERE c.created_by_user_id = ? AND c.device_id IS NOT NULL AND c.device_id <> ''
     ORDER BY c.created_at DESC`,
    [scope.creatorId],
  );

  let customerUsageAvailable = true;
  let sessions: RowDataPacket[] = [];
  try {
    const [rows] = await pool.execute<RowDataPacket[]>(
      `SELECT u.session_id AS sessionId, c.device_id AS deviceId, c.name AS customerName,
              COALESCE(s.name, 'Unknown server') AS serverName,
              CAST(u.download_bytes AS CHAR) AS downloadBytes,
              CAST(u.upload_bytes AS CHAR) AS uploadBytes, u.updated_at AS updatedAt
       FROM customer_usage_sessions u
       JOIN vpn_customers c ON c.id = u.customer_id AND c.created_by_user_id = ?
       LEFT JOIN device_registrations d ON d.device_id = c.device_id
       JOIN vpn_servers s ON s.id = COALESCE(u.server_id, c.server_id) AND s.active = TRUE
       WHERE c.device_id IS NOT NULL AND c.device_id <> ''
         AND c.active = TRUE AND c.expires_at > UTC_TIMESTAMP(3)
         AND (d.status = 'approved' OR d.device_id IS NULL)
         AND u.updated_at >= UTC_TIMESTAMP(3) - INTERVAL 30 SECOND
       ORDER BY u.updated_at DESC`,
      [scope.creatorId],
    );
    sessions = rows;
  } catch (error) {
    const details = error as { code?: unknown; message?: unknown } | null;
    if (details?.code !== "ER_NO_SUCH_TABLE" || typeof details.message !== "string" || !details.message.includes("customer_usage_sessions")) throw error;
    customerUsageAvailable = false;
  }

  let freePlugUsageAvailable: boolean | null = scope.includeFreePlugSessions ? true : null;
  let freePlugSessions: RowDataPacket[] = [];
  if (scope.includeFreePlugSessions) {
    try {
      const [rows] = await pool.execute<RowDataPacket[]>(
        `SELECT u.usage_session_id AS sessionId, p.id AS freePlugId, p.name AS plugName,
                COALESCE((SELECT s2.name FROM free_plug_servers fps2
                          JOIN vpn_servers s2 ON s2.id = fps2.server_id AND s2.active = TRUE
                          WHERE fps2.free_plug_id = p.id ORDER BY fps2.display_order LIMIT 1), s.name) AS serverName,
                CAST(u.download_bytes AS CHAR) AS downloadBytes,
                CAST(u.upload_bytes AS CHAR) AS uploadBytes, u.updated_at AS updatedAt
         FROM free_plug_usage_sessions u
         JOIN free_plugs p ON p.id = u.free_plug_id AND p.active = TRUE
         JOIN vpn_servers s ON s.id = p.server_id
         WHERE (s.active = TRUE OR EXISTS (
                  SELECT 1 FROM free_plug_servers fps3 JOIN vpn_servers s3 ON s3.id = fps3.server_id
                  WHERE fps3.free_plug_id = p.id AND s3.active = TRUE
                ))
           AND u.updated_at >= UTC_TIMESTAMP(3) - INTERVAL 30 SECOND${role === "super_admin" ? " AND p.created_by_user_id = ?" : ""}
         ORDER BY u.updated_at DESC`,
        role === "super_admin" ? [scope.creatorId] : [],
      );
      freePlugSessions = rows;
    } catch (error) {
      const details = error as { code?: unknown; message?: unknown } | null;
      if (details?.code !== "ER_NO_SUCH_TABLE" || typeof details.message !== "string" || !details.message.includes("free_plug_usage_sessions")) throw error;
      freePlugUsageAvailable = false;
    }
  }

  res.json({
    devices,
    sessions,
    customerUsageAvailable,
    freePlugSessions,
    freePlugUsageAvailable,
    reportingWindowSeconds: 30,
    refreshIntervalSeconds: 3,
    refreshedAt: new Date().toISOString(),
  });
}));

router.get("/admin/devices", requireAdmin, wrap(async (req, res) => {
  setNoStore(res);
  const status = typeof req.query.status === "string" ? req.query.status : "all";
  if (status !== "all" && !deviceStatusSchema.safeParse(status).success) {
    res.status(400).json({ error: "invalid_status_filter" });
    return;
  }
  const search = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
  const conditions: string[] = ["EXISTS (SELECT 1 FROM vpn_customers own_c WHERE own_c.device_id = d.device_id AND own_c.created_by_user_id = ?)"];
  const values: unknown[] = [currentUser(res).id];
  if (status !== "all") {
    conditions.push("d.status = ?");
    values.push(status);
  }
  if (search) {
    const pattern = `%${search}%`;
    conditions.push("(d.device_id LIKE ? OR d.label LIKE ? OR u.email LIKE ? OR u.display_name LIKE ? OR s.name LIKE ? OR c.name LIKE ?)");
    values.push(pattern, pattern, pattern, pattern, pattern, pattern);
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const [rows] = await getPool().execute<RowDataPacket[]>(
    `SELECT d.id, d.device_id AS deviceId, d.label, d.status, d.key_fingerprint AS keyFingerprint,
            d.created_at AS createdAt, d.approved_at AS approvedAt, d.revoked_at AS revokedAt,
            d.last_seen_at AS lastSeenAt, u.id AS userId, u.email AS ownerEmail, u.display_name AS ownerName,
            c.name AS customerName, s.name AS serverName, s.protocol AS serverProtocol
     FROM device_registrations d JOIN app_users u ON u.id = d.user_id
     LEFT JOIN vpn_customers c ON c.device_id = d.device_id
     LEFT JOIN vpn_servers s ON s.id = c.server_id
     ${where} ORDER BY FIELD(d.status, 'pending', 'approved', 'rejected', 'revoked'), d.created_at DESC LIMIT 200`,
    values,
  );
  res.json({ devices: rows });
}));

router.get("/admin/audit", requireAdmin, wrap(async (_req, res) => {
  setNoStore(res);
  const user = currentUser(res);
  const [rows] = await getPool().execute<RowDataPacket[]>(
    `SELECT a.id, a.action, a.outcome, a.details, a.created_at AS createdAt,
            u.email AS actorEmail, u.display_name AS actorName,
            d.device_id AS deviceId, d.label AS deviceLabel
     FROM audit_events a JOIN app_users u ON u.id = a.actor_user_id
     LEFT JOIN device_registrations d ON d.id = a.target_device_id
     WHERE a.actor_user_id = ?
     ORDER BY a.created_at DESC LIMIT 50`, [user.id],
  );
  res.json({ events: rows });
}));

router.post("/admin/devices/:id/action", requireAdmin, requireSameOrigin, wrap(async (req, res) => {
  setNoStore(res);
  const admin = currentUser(res);
  const params = z.object({ id: uuidSchema }).safeParse(req.params);
  const body = z.object({ action: z.enum(["approve", "reject", "revoke"]) }).safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: "invalid_request" });
    return;
  }

  const connection = await getPool().getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT d.id, d.status, d.device_id FROM device_registrations d
       WHERE d.id = ? AND EXISTS (
         SELECT 1 FROM vpn_customers c WHERE c.device_id = d.device_id AND c.created_by_user_id = ?
       ) FOR UPDATE`,
      [params.data.id, admin.id],
    );
    const device = rows[0];
    if (!device) {
      await connection.rollback();
      res.status(404).json({ error: "device_not_found" });
      return;
    }

    if (body.data.action === "approve") {
      const [assignments] = await connection.execute<RowDataPacket[]>(
        `SELECT c.id FROM vpn_customers c JOIN vpn_servers s ON s.id = c.server_id
         WHERE c.device_id = ? AND c.active = TRUE AND c.expires_at > UTC_TIMESTAMP(3) AND s.active = TRUE
         LIMIT 1 FOR UPDATE`,
        [device.device_id],
      );
      if (assignments.length === 0) {
        await saveAuditWithConnection(connection, admin.id, device.id as string, "device.approve", "denied", { reason: "active_customer_assignment_required" });
        await connection.commit();
        res.status(409).json({ error: "active_customer_assignment_required" });
        return;
      }
    }

    const transitions: Record<string, Record<string, DeviceStatus>> = {
      pending: { approve: "approved", reject: "rejected" },
      approved: { revoke: "revoked" },
    };
    const nextStatus = transitions[device.status as string]?.[body.data.action];
    if (!nextStatus) {
      await saveAuditWithConnection(connection, admin.id, device.id as string, `device.${body.data.action}`, "denied", { previousStatus: device.status });
      await connection.commit();
      res.status(409).json({ error: "invalid_status_transition", status: device.status });
      return;
    }

    if (nextStatus === "approved") {
      await connection.execute("UPDATE device_registrations SET status = ?, approved_at = UTC_TIMESTAMP(3), revoked_at = NULL WHERE id = ?", [nextStatus, device.id]);
    } else if (nextStatus === "revoked") {
      await connection.execute("UPDATE device_registrations SET status = ?, revoked_at = UTC_TIMESTAMP(3) WHERE id = ?", [nextStatus, device.id]);
    } else {
      await connection.execute("UPDATE device_registrations SET status = ?, approved_at = NULL WHERE id = ?", [nextStatus, device.id]);
    }
    await saveAuditWithConnection(connection, admin.id, device.id as string, `device.${body.data.action}`, "success", { previousStatus: device.status, newStatus: nextStatus });
    await connection.commit();
    res.json({ deviceId: params.data.id, status: nextStatus, gatewayProvisioning: "not_configured" });
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
}));

export { router };
