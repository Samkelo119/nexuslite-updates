import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import mysql, { type Pool, type PoolConnection, type ResultSetHeader, type RowDataPacket } from "mysql2/promise";

let pool: Pool | undefined;

function createDatabasePool(): Pool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not configured. Enable the managed database for this project.");
  }

  const dsn = new URL(connectionString);
  const sslMode = dsn.searchParams.get("ssl") ?? dsn.searchParams.get("ssl-mode");
  const ssl = sslMode && !["false", "0", "disabled", "none"].includes(sslMode.toLowerCase())
    ? { rejectUnauthorized: true }
    : undefined;

  return mysql.createPool({
    host: dsn.hostname,
    port: Number(dsn.port || 3306),
    user: decodeURIComponent(dsn.username),
    password: decodeURIComponent(dsn.password),
    database: decodeURIComponent(dsn.pathname.replace(/^\//, "")),
    waitForConnections: true,
    connectionLimit: 10,
    maxIdle: 5,
    idleTimeout: 240_000,
    enableKeepAlive: true,
    keepAliveInitialDelay: 0,
    timezone: "Z",
    ssl,
    charset: "utf8mb4",
  });
}

export function getPool(): Pool {
  pool ??= createDatabasePool();
  return pool;
}

export async function migrate(): Promise<void> {
  const db = getPool();
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name VARCHAR(191) NOT NULL PRIMARY KEY,
    applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  const migrationsDir = fileURLToPath(new URL("../../migrations/", import.meta.url));
  const migrationNames = (await readdir(migrationsDir))
    .filter((name) => /^\d+_[a-z0-9_-]+\.sql$/i.test(name))
    .sort();

  for (const migrationName of migrationNames) {
    const [rows] = await db.execute<RowDataPacket[]>(
      "SELECT name FROM schema_migrations WHERE name = ? LIMIT 1",
      [migrationName],
    );
    if (rows.length > 0) continue;

    const script = await readFile(new URL(`../../migrations/${migrationName}`, import.meta.url), "utf8");
    const statements = script.split(";").map((statement) => statement.trim()).filter(Boolean);
    for (const statement of statements) {
      try {
        await db.query(statement);
      } catch (error) {
        const mysqlError = error as { code?: string; errno?: number };
        const alreadyExists = mysqlError.code === "ER_DUP_FIELDNAME" || mysqlError.code === "ER_DUP_KEYNAME" || mysqlError.errno === 1060 || mysqlError.errno === 1061;
        if (migrationName === "016_period_byte_limits.sql" && alreadyExists) continue;
        throw error;
      }
    }
    await db.execute("INSERT IGNORE INTO schema_migrations (name) VALUES (?)", [migrationName]);
  }
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = undefined;
  }
}

export async function addAuditEvent(input: {
  actorUserId: string;
  targetDeviceId?: string | null;
  action: string;
  outcome: "success" | "denied" | "failure";
  details?: Record<string, unknown>;
}, connection?: PoolConnection): Promise<void> {
  const executor = connection ?? getPool();
  await executor.execute(
    `INSERT INTO audit_events (id, actor_user_id, target_device_id, action, outcome, details)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      randomUUID(),
      input.actorUserId,
      input.targetDeviceId ?? null,
      input.action,
      input.outcome,
      input.details ? JSON.stringify(input.details) : null,
    ],
  );
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export type UserRecord = {
  id: string;
  openId: string;
  email: string | null;
  displayName: string;
};

export type DeviceStatus = "pending" | "approved" | "rejected" | "revoked";

export type { PoolConnection, ResultSetHeader, RowDataPacket };
