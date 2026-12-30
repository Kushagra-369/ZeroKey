
import { Pool } from "pg";
import dotenv from "dotenv";

dotenv.config();

const requiredEnv = [
  "PGHOST",
  "PGDATABASE",
  "PGUSER",
  "PGPASSWORD",
];

for (const key of requiredEnv) {
  if (!process.env[key]) {
    throw new Error(`[DATABASE] Missing environment variable: ${key}`);
  }
}

export const db = new Pool({
  host: process.env.PGHOST,
  port: Number(process.env.PGPORT) || 5432,
  database: process.env.PGDATABASE,
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,
  ssl:
    process.env.PGSSLMODE?.toLowerCase() === "require"
      ? { rejectUnauthorized: false }
      : undefined,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

db.on("error", (error) => {
  console.error("[DATABASE] Unexpected client error:", error.message);
});
