import http from "node:http";
import { OWNER_EMAIL } from "./constants.js";

export interface HttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  header(name: string): string | undefined;
  json<T = unknown>(): T;
}

export interface HttpRequestOptions {
  headers?: Record<string, string | string[] | undefined>;
  body?: string | Buffer;
  ownerEmail?: string | null;
  host?: string | null;
  origin?: string | null;
  secFetchSite?: string | null;
  referer?: string | null;
  contentType?: string | null;
  timeoutMs?: number;
}

export interface HttpClient {
  baseUrl: string;
  request(method: string, pathAndQuery: string, opts?: HttpRequestOptions): Promise<HttpResponse>;
  get(pathAndQuery: string, opts?: HttpRequestOptions): Promise<HttpResponse>;
  postJson(pathAndQuery: string, payload?: unknown, opts?: HttpRequestOptions): Promise<HttpResponse>;
  patchJson(pathAndQuery: string, payload: unknown, opts?: HttpRequestOptions): Promise<HttpResponse>;
  delete(pathAndQuery: string, opts?: HttpRequestOptions): Promise<HttpResponse>;
}

export function createHttpClient(
  baseUrl: string,
  defaultOwnerEmail: string | null = OWNER_EMAIL,
): HttpClient {
  const parsedBase = new URL(baseUrl);

  async function request(
    method: string,
    pathAndQuery: string,
    opts: HttpRequestOptions = {},
  ): Promise<HttpResponse> {
    const targetUrl = new URL(pathAndQuery, baseUrl);
    const headers: http.OutgoingHttpHeaders = {};

    const hostVal = opts.host === undefined ? parsedBase.host : opts.host;
    if (hostVal !== null) {
      headers.Host = hostVal;
    }

    const ownerVal = opts.ownerEmail === undefined ? defaultOwnerEmail : opts.ownerEmail;
    if (ownerVal !== null) {
      headers["Tailscale-User-Login"] = ownerVal;
    }

    const isMutation = !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
    if (isMutation) {
      const originVal = opts.origin === undefined ? parsedBase.origin : opts.origin;
      if (originVal !== null) {
        headers.Origin = originVal;
      }
      const sfsVal = opts.secFetchSite === undefined ? "same-origin" : opts.secFetchSite;
      if (sfsVal !== null) {
        headers["Sec-Fetch-Site"] = sfsVal;
      }
      if (opts.referer !== undefined && opts.referer !== null) {
        headers.Referer = opts.referer;
      }
      const ctVal = opts.contentType === undefined ? "application/json" : opts.contentType;
      if (ctVal !== null) {
        headers["Content-Type"] = ctVal;
      }
    } else {
      if (opts.origin !== undefined && opts.origin !== null) headers.Origin = opts.origin;
      if (opts.secFetchSite !== undefined && opts.secFetchSite !== null) {
        headers["Sec-Fetch-Site"] = opts.secFetchSite;
      }
      if (opts.referer !== undefined && opts.referer !== null) headers.Referer = opts.referer;
      if (opts.contentType !== undefined && opts.contentType !== null) {
        headers["Content-Type"] = opts.contentType;
      }
    }

    if (opts.headers) {
      for (const [key, value] of Object.entries(opts.headers)) {
        if (value === undefined) {
          delete headers[key];
        } else {
          headers[key] = value;
        }
      }
    }

    const bodyBuf =
      opts.body === undefined
        ? undefined
        : Buffer.isBuffer(opts.body)
          ? opts.body
          : Buffer.from(opts.body, "utf8");
    if (bodyBuf !== undefined && headers["Content-Length"] === undefined) {
      headers["Content-Length"] = String(bodyBuf.byteLength);
    }

    return await new Promise<HttpResponse>((resolve, reject) => {
      const req = http.request(
        {
          hostname: parsedBase.hostname,
          port: Number(parsedBase.port),
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method,
          headers,
          timeout: opts.timeoutMs ?? 15_000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              text,
              header(name: string): string | undefined {
                const v = res.headers[name.toLowerCase()];
                if (Array.isArray(v)) return v.join(", ");
                return v;
              },
              json<T = unknown>(): T {
                return JSON.parse(text) as T;
              },
            });
          });
        },
      );

      req.on("timeout", () => {
        req.destroy(new Error(`HTTP request timed out: ${method} ${pathAndQuery}`));
      });
      req.on("error", reject);

      if (bodyBuf !== undefined) {
        req.write(bodyBuf);
      }
      req.end();
    });
  }

  return {
    baseUrl,
    request,
    get(pathAndQuery, opts) {
      return request("GET", pathAndQuery, opts);
    },
    postJson(pathAndQuery, payload, opts = {}) {
      return request("POST", pathAndQuery, {
        ...opts,
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
    },
    patchJson(pathAndQuery, payload, opts = {}) {
      return request("PATCH", pathAndQuery, {
        ...opts,
        body: JSON.stringify(payload),
      });
    },
    delete(pathAndQuery, opts = {}) {
      return request("DELETE", pathAndQuery, {
        contentType: null,
        ...opts,
      });
    },
  };
}
