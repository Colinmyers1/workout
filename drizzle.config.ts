import os from "node:os";
import path from "node:path";
import { defineConfig } from "drizzle-kit";

const defaultDbPath = path.join(
  os.homedir(),
  "Library",
  "Application Support",
  "PathFit",
  "pathfit.db"
);

export default defineConfig({
  schema: "./db/schema.ts",
  out: "./drizzle",
  dialect: "sqlite",
  dbCredentials: {
    url: process.env.PATHFIT_DB_PATH?.trim() || defaultDbPath,
  },
});
