import { neon } from "@neondatabase/serverless";
import { eq } from "drizzle-orm";
import { drizzle, type NeonHttpDatabase } from "drizzle-orm/neon-http";
import * as schema from "./schema";

export type PathFitDb = NeonHttpDatabase<typeof schema>;

let cachedDb: PathFitDb | null = null;
let testDbOverride: PathFitDb | null = null;

/**
 * Overrides the Drizzle database instance during tests (e.g. with a PGlite instance).
 * Pass `null` to clear the override.
 */
export function setDbOverrideForTests(db: unknown | null): void {
  testDbOverride = db as PathFitDb | null;
}

/**
 * Returns a lazily initialized Drizzle client backed by Neon HTTP.
 * Never connects at module import time and never wraps the instance in a Proxy.
 */
export function getDb(): PathFitDb {
  if (testDbOverride) {
    return testDbOverride;
  }
  if (cachedDb) {
    return cachedDb;
  }

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is not configured");
  }

  const sql = neon(databaseUrl);
  cachedDb = drizzle(sql, { schema });
  return cachedDb;
}

export async function ensureAppStateRow(db: PathFitDb = getDb()) {
  const existing = await db
    .select()
    .from(schema.appState)
    .where(eq(schema.appState.id, 1))
    .limit(1);

  if (existing[0]) {
    return existing[0];
  }

  await db
    .insert(schema.appState)
    .values({ id: 1 })
    .onConflictDoNothing({ target: schema.appState.id });

  const [row] = await db
    .select()
    .from(schema.appState)
    .where(eq(schema.appState.id, 1))
    .limit(1);

  return row;
}
