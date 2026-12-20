import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { isDevEmailAuthEnabled } from "../../../../../lib/env";
import { sanitizeRedirectPath } from "../../../../../lib/security";
import { requireOwnerSession } from "@/lib/server-auth";
import { SignInClient } from "./SignInClient";

export const dynamic = "force-dynamic";

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const session = await requireOwnerSession(await headers());
  const { next } = await searchParams;
  const safeNext = sanitizeRedirectPath(next);

  if (session) {
    redirect(safeNext);
  }

  const devEmailEnabled =
    isDevEmailAuthEnabled() &&
    process.env.NEXT_PUBLIC_ENABLE_DEV_EMAIL_AUTH === "1";

  return (
    <SignInClient callbackURL={safeNext} devEmailEnabled={devEmailEnabled} />
  );
}
