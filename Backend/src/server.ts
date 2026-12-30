import express, { Request, Response, NextFunction } from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import dotenv from "dotenv";
import http from "http";
import authRoutes from "./routes/auth.routes";
import vaultRoutes from "./routes/vault.routes";
import { db } from "./database/connection";
import { verifyKeyRegistryOnStartup } from "./utils/key-registry";

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 5000;

if (process.env.NODE_ENV === "production") {
  // Trust Render's reverse proxy so express-rate-limit tracks real client IPs.
  app.set("trust proxy", 1);
}

db.on("error", (error) => {
  console.error("[DATABASE] Unexpected idle client error:", error.message);
});

app.disable("x-powered-by");
app.use(helmet());

const defaultOrigins = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "tauri://localhost",
  "http://tauri.localhost",
];

const configuredOrigins = (process.env.CLIENT_URL || "")
  .split(",")
  .map((origin) => origin.trim().replace(/\/+$/, ""))
  .filter(Boolean);

const allowedOrigins = Array.from(new Set([...defaultOrigins, ...configuredOrigins]));

app.use(
  cors({
    origin: allowedOrigins,
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Flow-Token"],
  })
);

// Scoped higher JSON limit ONLY for Layer 5 multi-frame raw biometric image/signature payloads.
app.use("/api/auth/layer5", express.json({ limit: "6mb" }));
// All other routes remain strictly capped at 256kb.
app.use(express.json({ limit: "256kb" }));

// Separate higher-budget rate limiter for Layer 3 status polling (prevents HTTP 429 during QR waits)
const pollLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 600,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many status polling requests. Please slow down.",
  },
});

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 200,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  skip: (req) =>
    req.method === "GET" &&
    (/^\/auth\/(phone-pairing|approvals)\/[^/]+\/status$/.test(req.path) ||
      /^\/auth\/totp\/enroll\/[^/]+\/status$/.test(req.path) ||
      /^\/auth\/layer5\/login\/status\/[^/]+$/.test(req.path)),
  message: {
    success: false,
    message: "Too many requests. Please try again later.",
  },
});

const resolveLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many pairing resolve requests. Please try again later.",
  },
});

const totpVerifyLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 15,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many authenticator verification attempts. Please wait before trying again.",
  },
});

const totpConfirmLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many authenticator confirmation attempts. Please wait before trying again.",
  },
});

const layer5EnrollLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many Layer 5 enrollment attempts. Please wait before trying again.",
  },
});

const layer5VerifyLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 25,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many Layer 5 verification attempts. Please wait before trying again.",
  },
});

app.use("/api/auth/phone-pairing/resolve", resolveLimiter);
app.use("/api/auth/phone-pairing/:pairingId/status", pollLimiter);
app.use("/api/auth/approvals/:id/status", pollLimiter);
app.use("/api/auth/totp/enroll/:enrollmentId/status", pollLimiter);
app.use("/api/auth/totp/enroll/confirm", totpConfirmLimiter);
app.use("/api/auth/totp/login/verify/:approvalId", totpVerifyLimiter);
app.use("/api/auth/layer5/login/status/:approvalId", pollLimiter);
app.use("/api/auth/layer5/enroll/:component", layer5EnrollLimiter);
app.use("/api/auth/layer5/login/verify/:approvalId/:component", layer5VerifyLimiter);
app.use("/api", apiLimiter);

// Health check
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

app.get("/api", (_req: Request, res: Response) => {
  res.status(200).json({
    success: true,
    name: "ZeroKey API",
    version: "1.0.0",
  });
});

app.use("/api/auth", authRoutes);
app.use("/api/vault", vaultRoutes);

// 404 handler
app.use((_req: Request, res: Response) => {
  res.status(404).json({
    success: false,
    message: "Endpoint not found",
  });
});

// Global error handler
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error("[SERVER ERROR]", err.message);
  res.status(500).json({
    success: false,
    message: "Internal server error",
  });
});

const server = http.createServer(app);

async function startServer() {
  try {
    await db.query("SELECT 1");
    console.log("[DATABASE] PostgreSQL connected successfully");

    // Fail-closed key registry check (never logs secrets, never auto-generates replacements)
    const keyReports = await verifyKeyRegistryOnStartup();
    for (const r of keyReports) {
      console.log(
        `[KEY REGISTRY] ${r.purpose}: active=${r.activeVersion} loaded=${JSON.stringify(r.loadedVersions)} dbDeps=${JSON.stringify(r.dbVersionCounts)}`
      );
    }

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
    console.error("[STARTUP ERROR]", error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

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

if (require.main === module) {
  startServer();
}

export default app;
