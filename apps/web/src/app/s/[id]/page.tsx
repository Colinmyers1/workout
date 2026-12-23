import { headers } from "next/headers";
import { forbidden, notFound, unauthorized } from "next/navigation";
import { isValidSessionId } from "../../../../../../lib/security";
import { WorkoutPlayer } from "@/components/WorkoutPlayer";
import { loadSerializedSession } from "@/lib/dashboard-loader";
import { requireOwnerAuthResult } from "@/lib/server-auth";

export const dynamic = "force-dynamic";

export default async function SessionPlayerPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const auth = requireOwnerAuthResult(await headers());
  if (!auth.ok) {
    if (auth.status === 403) {
      forbidden();
    }
    unauthorized();
  }

  const { id } = await params;
  // Pre-DB validation of session ID format (W-16i).
  if (!isValidSessionId(id)) {
    notFound();
  }

  const workout = await loadSerializedSession(id);
  if (!workout) {
    notFound();
  }

  return <WorkoutPlayer initialSession={workout} />;
}
