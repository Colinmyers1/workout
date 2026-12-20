import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { WorkoutPlayer } from "@/components/WorkoutPlayer";
import { loadSerializedSession } from "@/lib/dashboard-loader";
import { requireOwnerSession } from "@/lib/server-auth";

export const dynamic = "force-dynamic";

export default async function SessionPlayerPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await requireOwnerSession(await headers());
  if (!session) {
    const { id } = await params;
    redirect(`/sign-in?next=${encodeURIComponent(`/s/${id}`)}`);
  }

  const { id } = await params;
  const workout = await loadSerializedSession(id);
  if (!workout) {
    notFound();
  }

  return <WorkoutPlayer initialSession={workout} />;
}
