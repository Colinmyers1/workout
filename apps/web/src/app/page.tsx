import { headers } from "next/headers";
import { forbidden, unauthorized } from "next/navigation";
import { ControlRoomClient } from "@/components/ControlRoomClient";
import { loadSerializedDashboard } from "@/lib/dashboard-loader";
import { requireOwnerAuthResult } from "@/lib/server-auth";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const auth = requireOwnerAuthResult(await headers());
  if (!auth.ok) {
    if (auth.status === 403) {
      forbidden();
    }
    unauthorized();
  }

  const initialData = await loadSerializedDashboard();
  return <ControlRoomClient initialData={{ ...initialData, baseline: null }} />;
}
