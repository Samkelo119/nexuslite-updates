import "dotenv/config";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import express, { type ErrorRequestHandler } from "express";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { migrate, closePool } from "./db.js";
import { router } from "./routes.js";

const port = Number(process.env.PORT ?? 3000);
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false, frameguard: false }));
app.use(express.json({ limit: "32kb", strict: true }));

app.get("/healthz", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

const apiLimiter = rateLimit({
  windowMs: 60_000,
  limit: 180,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "rate_limit_exceeded" },
});
app.use("/api", apiLimiter, router);

const notFound = (req: express.Request, res: express.Response) => {
  if (req.path.startsWith("/api/")) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  res.status(404).send("Not found");
};

const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  const status = Number((error as { status?: number })?.status);
  if (status >= 400 && status < 600) {
    res.status(status).json({ error: "request_failed" });
    return;
  }
  console.error("Request handler failed", (error as { code?: string })?.code ?? "unknown_error");
  res.status(500).json({ error: "internal_server_error" });
};

function configureProductionFrontend(): void {
  const webRoot = resolve(process.cwd(), "dist/client");
  app.get("/app-updates/:assetName", async (req, res, next) => {
    try {
      const manifest = JSON.parse(await readFile(resolve(webRoot, "app-updates/latest.json"), "utf8")) as {
        assets?: Array<{ name?: string; storagePath?: string }>;
      };
      const storagePath = manifest.assets?.find((asset) => asset.name === req.params.assetName)?.storagePath;
      if (
        !storagePath ||
        !/^\/manus-storage\/public\/[A-Za-z0-9._/-]+$/.test(storagePath) ||
        storagePath.split("/").some((segment) => segment === "." || segment === "..")
      ) return next();
      res.setHeader("Cache-Control", "no-store");
      return res.redirect(302, storagePath);
    } catch (error) {
      return next(error);
    }
  });
  app.use(express.static(webRoot, {
    index: false,
    maxAge: "1h",
    setHeaders: (res, path) => {
      if (path.endsWith(".html") || path.endsWith("/app-updates/latest.json") || path.endsWith("/panel-app-updates/latest.json")) {
        res.setHeader("Cache-Control", "no-cache");
      }
    },
  }));
  app.get("*", (req, res, next) => {
    if (req.path.startsWith("/api/")) return next();
    res.sendFile(resolve(webRoot, "index.html"), (error) => { if (error) next(error); });
  });
  app.use(notFound);
  app.use(errorHandler);
}

async function configureDevelopmentFrontend(): Promise<void> {
  const { createServer: createViteServer } = await import("vite");
  const vite = await createViteServer({
    configFile: resolve(process.cwd(), "vite.config.ts"),
    server: { middlewareMode: true },
    appType: "custom",
  });
  app.use(vite.middlewares);
  app.use(async (req, res, next) => {
    if (req.method !== "GET" || req.path.startsWith("/api/")) return next();
    try {
      const template = await readFile(resolve(process.cwd(), "index.html"), "utf8");
      const html = await vite.transformIndexHtml(req.originalUrl, template);
      res.status(200).set({ "Content-Type": "text/html" }).end(html);
    } catch (error) {
      vite.ssrFixStacktrace(error as Error);
      next(error);
    }
  });
  app.use(notFound);
  app.use(errorHandler);
}

// Vercel imports this app as a function. It must not run migrations or open a
// long-lived listener during module initialization; production migrations run
// once in Vercel's production build command instead.
if (process.env.VERCEL) {
  configureProductionFrontend();
}

export default app;

async function start(): Promise<void> {
  if (process.env.RUN_MIGRATIONS_ON_START !== "false") {
    await migrate();
  }

  if (process.env.NODE_ENV === "production") {
    configureProductionFrontend();
  } else {
    await configureDevelopmentFrontend();
  }

  const server = app.listen(port, "0.0.0.0", () => {
    console.log(`VPN Device Control listening on ${port}`);
  });
  const shutdown = () => server.close(() => {
    void closePool().finally(() => process.exit(0));
  });
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

if (!process.env.VERCEL) {
  start().catch(async (error: unknown) => {
    console.error("Application startup failed", (error as { code?: string })?.code ?? "configuration_or_migration_error");
    await closePool().catch(() => undefined);
    process.exitCode = 1;
  });
}
