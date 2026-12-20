import { NextResponse, type NextRequest } from "next/server";
import { getSessionCookie } from "better-auth/cookies";

function isDevBypassEnabled(): boolean {
  // Keep proxy Edge-safe (no DB imports) and fail closed on any hosted Vercel environment.
  const isHostedOrProd =
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL === "1" ||
    Boolean(process.env.VERCEL_ENV?.trim());
  return !isHostedOrProd && process.env.PATHFIT_DEV_BYPASS_AUTH === "1";
}

function isProtectedPath(pathname: string): boolean {
  return pathname === "/" || pathname === "/s" || pathname.startsWith("/s/");
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (!isProtectedPath(pathname)) {
    return NextResponse.next();
  }

  if (isDevBypassEnabled()) {
    return NextResponse.next();
  }

  // Synchronous cookie-presence check only — never touch DB or auth.api.getSession() in proxy.
  const sessionCookie = getSessionCookie(request);
  if (!sessionCookie) {
    const signInUrl = new URL("/sign-in", request.url);
    if (pathname !== "/") {
      signInUrl.searchParams.set("next", pathname);
    }
    return NextResponse.redirect(signInUrl);
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    /*
     * Run only on page routes that need optimistic auth redirection.
     * Excludes /api/auth/*, /api/garmin/*, /sign-in, /_next/*, and static files.
     */
    "/((?!_next/static|_next/image|favicon.ico|api/|sign-in|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|css|js|woff|woff2)$).*)",
  ],
};
