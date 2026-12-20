import { loadSerializedDashboard } from "@/lib/dashboard-loader";
import {
  logServerError,
  noStoreJson,
  requireOwnerSession,
} from "@/lib/server-auth";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const session = await requireOwnerSession(request.headers);
  if (!session) {
    return noStoreJson({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const summary = await loadSerializedDashboard();
    return noStoreJson(summary);
  } catch (err) {
    logServerError("GET /api/dashboard", err);
    return noStoreJson({ error: "Failed to load dashboard" }, { status: 500 });
  }
}
