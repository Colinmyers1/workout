import { toNextJsHandler } from "better-auth/next-js";
import { getAuth } from "../../../../../../../lib/auth";
import { NO_STORE_HEADERS } from "../../../../../../../lib/security";

export const dynamic = "force-dynamic";

function withNoStore(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(NO_STORE_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function GET(request: Request) {
  const handler = toNextJsHandler(getAuth());
  return withNoStore(await handler.GET(request));
}

export async function POST(request: Request) {
  const handler = toNextJsHandler(getAuth());
  return withNoStore(await handler.POST(request));
}
