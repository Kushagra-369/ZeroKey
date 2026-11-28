
import express, { Request, Response, NextFunction } from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import dotenv from "dotenv";
import { Pool } from "pg";
import http from "http";

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 5000;

// ==========================================
// POSTGRESQL CONNECTION
// ==========================================

export const db = new Pool({
  host: process.env.PGHOST || "localhost",
  port: Number(process.env.PGPORT) || 5432,
  database: process.env.PGDATABASE,
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

db.on("error", (error) => {
  console.error("[DATABASE] Unexpected idle client error:", error.message);
});

// ==========================================
// SECURITY MIDDLEWARE
// ==========================================

app.disable("x-powered-by");

app.use(helmet());

const allowedOrigins = (
  process.env.CLIENT_URL || "http://localhost:5173"
)
  .split(",")
  .map((origin) => origin.trim());

app.use(
  cors({
    origin: allowedOrigins,
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);

app.use(express.json({ limit: "16kb" }));

// ==========================================
// RATE LIMITING
// ==========================================

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many requests. Please try again later.",
  },
});

app.use("/api", apiLimiter);

// ==========================================
// HEALTH CHECK
// ==========================================

app.get("/api/health", async (_req: Request, res: Response) => {
  try {
    await db.query("SELECT 1");

    res.status(200).json({
      success: true,
      application: "ZeroKey Backend",
      status: "operational",
      database: "connected",
      timestamp: new Date().toISOString(),
    });
  } catch {
    res.status(503).json({
      success: false,
      application: "ZeroKey Backend",
      status: "degraded",
      database: "disconnected",
    });
  }
});

// ==========================================
// API ROOT
// ==========================================

app.get("/api", (_req: Request, res: Response) => {
  res.status(200).json({
    success: true,
    name: "ZeroKey API",
    version: "1.0.0",
  });
});

// ==========================================
// 404 HANDLER
// ==========================================

app.use((_req: Request, res: Response) => {
  res.status(404).json({
    success: false,
    message: "Endpoint not found",
  });
});

// ==========================================
// GLOBAL ERROR HANDLER
// ==========================================

app.use(
  (
    err: Error,
    _req: Request,
    res: Response,
    _next: NextFunction
  ) => {
    console.error("[SERVER ERROR]", err.message);

    res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
);

// ==========================================
// SERVER INITIALIZATION
// ==========================================

const server = http.createServer(app);

async function startServer() {
  try {
    await db.query("SELECT 1");

    console.log("[DATABASE] PostgreSQL connected successfully");

    server.listen(PORT, () => {
      console.log("----------------------------------");
      console.log("       ZEROKey BACKEND");
      console.log("----------------------------------");
      console.log(`Server: http://localhost:${PORT}`);
      console.log(`Health: http://localhost:${PORT}/api/health`);
      console.log("Status: Running");
      console.log("----------------------------------");
    });
  } catch (error) {
    console.error("[STARTUP ERROR] Database connection failed:", error);
    process.exit(1);
  }
}

// ==========================================
// GRACEFUL SHUTDOWN
// ==========================================

async function shutdown(signal: string) {
  console.log(`\n[SERVER] ${signal} received. Shutting down...`);

  server.close(async () => {
    await db.end();
    console.log("[SERVER] Shutdown complete.");
    process.exit(0);
  });

  setTimeout(() => {
    console.error("[SERVER] Forced shutdown.");
    process.exit(1);
  }, 10000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

startServer();

export default app;
