import { loadSerializedDashboard } from "@/lib/dashboard-loader";
import {
  logServerError,
  noStoreJson,
  requireOwnerAuthResult,
} from "@/lib/server-auth";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = requireOwnerAuthResult(request.headers);
  if (!auth.ok) {
    return noStoreJson({ error: auth.error }, { status: auth.status });
  }

  try {
    const summary = await loadSerializedDashboard();
    return noStoreJson(summary);
  } catch (err) {
    logServerError("GET /api/dashboard", err);
    return noStoreJson({ error: "Failed to load dashboard" }, { status: 500 });
  }
}
