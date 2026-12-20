import { closePool, migrate } from "./db.js";

try {
  await migrate();
  console.log("Database migrations are current.");
} catch (error) {
  console.error("Database migration failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
} finally {
  await closePool();
}
