import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { ControlRoomClient } from "@/components/ControlRoomClient";
import { loadSerializedDashboard } from "@/lib/dashboard-loader";
import { requireOwnerSession } from "@/lib/server-auth";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const session = await requireOwnerSession(await headers());
  if (!session) {
    redirect("/sign-in");
  }

  const initialData = await loadSerializedDashboard();
  return <ControlRoomClient initialData={initialData} />;
}
