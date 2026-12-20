import { createHash, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError } from "better-auth/api";
import { nextCookies } from "better-auth/next-js";
import { getDb } from "../db";
import * as schema from "../db/schema";
import {
  getAllowedOwnerEmail,
  getInternalSecret,
  isDevBypassAuthEnabled,
  isProductionEnv,
} from "./env";

export interface OwnerSession {
  userId: string;
  email: string;
  name: string;
}

function assertAllowedOwnerEmail(email: string | null | undefined): void {
  const allowed = getAllowedOwnerEmail();
  const normalized = email?.trim().toLowerCase() ?? "";

  if (!allowed) {
    if (isProductionEnv()) {
      throw new APIError("FORBIDDEN", {
        message: "ALLOWED_OWNER_EMAIL must be configured in production.",
      });
    }
    return;
  }

  if (!normalized || normalized !== allowed) {
    throw new APIError("FORBIDDEN", {
      message: "Access is restricted to the configured PathFit owner.",
    });
  }
}

function createAuthInstance() {
  const vercelClientId = process.env.VERCEL_CLIENT_ID?.trim();
  const vercelClientSecret = process.env.VERCEL_CLIENT_SECRET?.trim();
  const baseURL = process.env.BETTER_AUTH_URL?.trim() || undefined;

  return betterAuth({
    baseURL,
    secret: process.env.BETTER_AUTH_SECRET?.trim() || undefined,
    database: drizzleAdapter(getDb(), {
      provider: "pg",
      schema,
    }),
    emailAndPassword: {
      enabled: process.env.PATHFIT_ENABLE_DEV_EMAIL_AUTH === "1",
    },
    ...(vercelClientId && vercelClientSecret
      ? {
          socialProviders: {
            vercel: {
              clientId: vercelClientId,
              clientSecret: vercelClientSecret,
            },
          },
        }
      : {}),
    session: {
      cookieCache: {
        enabled: true,
        maxAge: 300,
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (userRecord) => {
            assertAllowedOwnerEmail(userRecord.email);
            return { data: userRecord };
          },
        },
      },
      session: {
        create: {
          before: async (sessionRecord) => {
            const db = getDb();
            const [owner] = await db
              .select({ email: schema.user.email })
              .from(schema.user)
              .where(eq(schema.user.id, sessionRecord.userId))
              .limit(1);
            assertAllowedOwnerEmail(owner?.email);
            return { data: sessionRecord };
          },
        },
      },
    },
    plugins: [nextCookies()],
  });
}

type PathFitAuth = ReturnType<typeof createAuthInstance>;

let cachedAuth: PathFitAuth | null = null;

export function resetAuthForTests(): void {
  cachedAuth = null;
}

export function getAuth(): PathFitAuth {
  if (!cachedAuth) {
    cachedAuth = createAuthInstance();
  }
  return cachedAuth;
}

export async function verifyOwnerSession(
  headers: Headers
): Promise<OwnerSession | null> {
  if (isDevBypassAuthEnabled()) {
    return {
      userId: "dev-owner",
      email: getAllowedOwnerEmail() ?? "dev@pathfit.local",
      name: "PathFit Dev Owner",
    };
  }

  try {
    const result = await getAuth().api.getSession({ headers });
    if (!result?.user?.email) {
      return null;
    }

    const allowed = getAllowedOwnerEmail();
    const userEmail = result.user.email.trim().toLowerCase();

    if (!allowed) {
      if (isProductionEnv()) {
        return null;
      }
    } else if (userEmail !== allowed) {
      return null;
    }

    return {
      userId: result.user.id,
      email: userEmail,
      name: result.user.name,
    };
  } catch {
    return null;
  }
}

export function isInternalSecretValid(request: Request): boolean {
  const expected = getInternalSecret();
  if (!expected) {
    return false;
  }
  const provided = request.headers.get("x-pathfit-internal-secret")?.trim();
  if (!provided) {
    return false;
  }

  // Hash both sides to fixed 32-byte digests for constant-time comparison across arbitrary lengths.
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  return timingSafeEqual(expectedDigest, providedDigest);
}
