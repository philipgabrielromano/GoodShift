import express, { type Request, Response, NextFunction } from "express";
import { registerRoutes } from "./routes";
import { serveStatic } from "./static";
import { createServer } from "http";
import { setupAuth } from "./auth";
import { startDailySync } from "./scheduler";
import { ZodError } from "zod";
import { errorStatus, dependencyOf } from "./errors";
import { pool as pgPool } from "./db";
import { mysqlPool } from "./mysql";
import { registerSyntheticProbe } from "./syntheticProbe";

const app = express();
app.set('trust proxy', 1);
const httpServer = createServer(app);

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(express.urlencoded({ extended: false }));

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  console.log(`${formattedTime} [${source}] ${message}`);
}

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      const logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      log(logLine);
    }
  });

  next();
});

(async () => {
  try {
    // Health check endpoint - must be first for Cloud Run
    app.get("/health", (_req, res) => {
      res.status(200).json({ status: "ok", timestamp: new Date().toISOString() });
    });

    // Dependency check for monitoring. Kept separate from /health on purpose:
    // the platform restarts instances that fail /health, and a MySQL or tunnel
    // outage must not turn into a restart loop. Reports up/down only.
    app.get("/health/deep", async (_req, res) => {
      // MySQL gets longer than Postgres. A new connection through the Tailscale
      // tunnel starts three helper programs and normally takes 1 to 1.5 s,
      // sometimes 4 to 6 s, and the pool discards idle connections after a
      // minute, so a check after a quiet spell always pays that. At 3 s this
      // page reported "down" for a database that was only slow to connect.
      const check = async (run: () => Promise<unknown>, timeoutMs = 3000): Promise<"ok" | "down"> => {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            run(),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), timeoutMs); }),
          ]);
          return "ok";
        } catch {
          return "down";
        } finally {
          clearTimeout(timer);
        }
      };
      const mysqlConfigured = !!(process.env.TAILSCALE_AUTH_KEY || process.env.MYSQL_HOST);
      const [postgres, mysql] = await Promise.all([
        check(() => pgPool.query("SELECT 1")),
        mysqlConfigured ? check(() => mysqlPool.query("SELECT 1"), 8000) : Promise.resolve("not_configured" as const),
      ]);
      const healthy = postgres === "ok" && mysql !== "down";
      res.status(healthy ? 200 : 503).json({ status: healthy ? "ok" : "degraded", postgres, mysql, timestamp: new Date().toISOString() });
    });

    // Read and write check on the orders database for the external monitor.
    // Registered here, before sessions and CSRF: it authenticates with its own
    // token and is disabled unless SYNTHETIC_PROBE_TOKEN is set.
    registerSyntheticProbe(app, {
      pool: mysqlPool,
      token: process.env.SYNTHETIC_PROBE_TOKEN,
      mysqlConfigured: !!(process.env.TAILSCALE_AUTH_KEY || process.env.MYSQL_HOST),
    });

    setupAuth(app);
    await registerRoutes(httpServer, app);

    app.use((err: any, req: Request, res: Response, next: NextFunction) => {
      // Validation errors that escaped a route are the caller's mistake.
      const isZod = err instanceof ZodError;
      const status = isZod ? 400 : (err.status || err.statusCode || errorStatus(err));

      // Constant format string: the path is user-controlled and must not be
      // interpreted as format specifiers.
      console.error(
        "[Error] %s %s -> %d (dependency: %s, code: %s):",
        req.method,
        req.path,
        status,
        dependencyOf(err),
        String(err?.code ?? err?.cause?.code ?? "none"),
        err,
      );

      if (res.headersSent) {
        return next(err);
      }

      // Client errors keep their message (the client relies on "invalid csrf
      // token", for one). Server errors never echo internals to the browser.
      const message = isZod
        ? err.issues?.[0]?.message ?? "Invalid request"
        : status < 500
          ? err.message || "Request failed"
          : status === 503
            ? "A service the app depends on is temporarily unavailable. Please try again in a moment."
            : "Something went wrong. Please try again.";
      return res.status(status).json({ message });
    });

    // importantly only setup vite in development and after
    // setting up all the other routes so the catch-all route
    // doesn't interfere with the other routes
    if (process.env.NODE_ENV === "production") {
      serveStatic(app);
    } else {
      const { setupVite } = await import("./vite");
      await setupVite(httpServer, app);
    }

    // ALWAYS serve the app on the port specified in the environment variable PORT
    // Cloud Run provides PORT env var. Default to 5000 for local development.
    const port = parseInt(process.env.PORT || "5000", 10);
    httpServer.listen(
      {
        port,
        host: "0.0.0.0",
        reusePort: true,
      },
      () => {
        log(`serving on port ${port}`);
        
        // Start scheduler after server is listening (non-blocking)
        setTimeout(() => {
          try {
            startDailySync();
          } catch (err) {
            console.error("Failed to start daily sync scheduler:", err);
          }
        }, 1000);
      },
    );
  } catch (err) {
    console.error("Failed to start server:", err);
    process.exit(1);
  }
})();
