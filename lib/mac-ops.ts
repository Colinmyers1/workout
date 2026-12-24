export interface TailscaleStatusSummary {
  backendState: string;
  running: boolean;
  dnsName: string | null;
  ipv4: string | null;
  ownerLogin: string | null;
}

export interface TailscaleServeSummary {
  funnelEnabled: boolean;
  pathfitUrls: string[];
  port443OccupiedByOther: boolean;
  port443Proxy: string | null;
  occupiedHttpsPorts: number[];
  tcp11434Forwarded: boolean;
}

export interface OllamaModelMatch {
  matched: boolean;
  exactName: string | null;
  suggestions: string[];
}

export interface LaunchdRenderValues {
  homeDir: string;
  repoDir: string;
  nodeBin: string;
  ownerEmail: string;
  appBaseUrl: string;
  timeZone: string;
  dbPath: string;
  llmMode: "ollama" | "none";
  ollamaBaseUrl: string;
  ollamaModel: string;
  notifierMode: "none" | "webpush";
  garminKeyExpiresAt: string;
}

const PATHFIT_LOOPBACK_PROXY_RE =
  /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):3000(\/|$)/i;

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

export function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Parses `tailscale status --json` output into the fields PathFit needs.
 * Never throws on malformed or partial JSON.
 */
export function parseTailscaleStatusJson(
  rawJson: string
): TailscaleStatusSummary | null {
  try {
    const parsed = JSON.parse(rawJson) as {
      BackendState?: unknown;
      Self?: {
        DNSName?: unknown;
        TailscaleIPs?: unknown;
        UserID?: unknown;
      };
      User?: Record<
        string,
        {
          LoginName?: unknown;
        }
      >;
    };

    if (!parsed || typeof parsed !== "object") {
      return null;
    }

    const backendState =
      typeof parsed.BackendState === "string" ? parsed.BackendState : "Unknown";

    const rawDns =
      typeof parsed.Self?.DNSName === "string"
        ? parsed.Self.DNSName.trim().replace(/\.+$/, "").toLowerCase()
        : "";
    const dnsName = rawDns.length > 0 ? rawDns : null;

    const ips = Array.isArray(parsed.Self?.TailscaleIPs)
      ? parsed.Self.TailscaleIPs.filter(
          (ip): ip is string => typeof ip === "string" && ip.trim().length > 0
        )
      : [];
    const ipv4 =
      ips.find((ip) => ip.startsWith("100.")) ??
      ips.find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip)) ??
      null;

    let ownerLogin: string | null = null;
    const userId = parsed.Self?.UserID;
    if (
      (typeof userId === "number" || typeof userId === "string") &&
      parsed.User &&
      typeof parsed.User === "object"
    ) {
      const userEntry = parsed.User[String(userId)];
      if (typeof userEntry?.LoginName === "string") {
        const normalized = userEntry.LoginName.trim().toLowerCase();
        if (normalized.length > 0) {
          ownerLogin = normalized;
        }
      }
    }

    return {
      backendState,
      running: backendState === "Running",
      dnsName,
      ipv4,
      ownerLogin,
    };
  } catch {
    return null;
  }
}

/**
 * Parses `tailscale serve status --json` to detect existing HTTPS/TCP handlers
 * and ensure PathFit never clobbers another service or enables Funnel.
 */
export function parseTailscaleServeStatusJson(
  rawJson: string
): TailscaleServeSummary {
  const empty: TailscaleServeSummary = {
    funnelEnabled: false,
    pathfitUrls: [],
    port443OccupiedByOther: false,
    port443Proxy: null,
    occupiedHttpsPorts: [],
    tcp11434Forwarded: false,
  };

  if (!rawJson.trim()) {
    return empty;
  }

  let parsed: {
    AllowFunnel?: Record<string, unknown>;
    TCP?: Record<string, unknown>;
    Web?: Record<
      string,
      {
        Handlers?: Record<string, { Proxy?: unknown }>;
      }
    >;
  };
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return empty;
  }

  if (!parsed || typeof parsed !== "object") {
    return empty;
  }

  const funnelEnabled = Boolean(
    parsed.AllowFunnel &&
      typeof parsed.AllowFunnel === "object" &&
      Object.values(parsed.AllowFunnel).some((v) => v === true)
  );

  const tcp11434Forwarded = Boolean(
    parsed.TCP &&
      typeof parsed.TCP === "object" &&
      Object.prototype.hasOwnProperty.call(parsed.TCP, "11434")
  );

  const pathfitUrls: string[] = [];
  const occupiedPorts = new Set<number>();
  let port443OccupiedByOther = false;
  let port443Proxy: string | null = null;

  if (parsed.Web && typeof parsed.Web === "object") {
    for (const [hostPort, webCfg] of Object.entries(parsed.Web)) {
      const match = /^(.+):(\d+)$/.exec(hostPort.trim());
      if (!match) continue;
      const host = match[1].replace(/\.+$/, "").toLowerCase();
      const port = Number.parseInt(match[2], 10);
      if (!Number.isFinite(port)) continue;

      const handlers = webCfg?.Handlers;
      if (!handlers || typeof handlers !== "object") continue;

      const rootProxy =
        typeof handlers["/"]?.Proxy === "string"
          ? handlers["/"].Proxy.trim()
          : null;

      const anyProxyMatchesPathfit = Object.values(handlers).some(
        (h) =>
          typeof h?.Proxy === "string" &&
          PATHFIT_LOOPBACK_PROXY_RE.test(h.Proxy.trim())
      );

      if (anyProxyMatchesPathfit) {
        const url = port === 443 ? `https://${host}` : `https://${host}:${port}`;
        pathfitUrls.push(url);
      } else {
        occupiedPorts.add(port);
        if (port === 443) {
          port443OccupiedByOther = true;
          port443Proxy = rootProxy;
        }
      }
    }
  }

  return {
    funnelEnabled,
    pathfitUrls,
    port443OccupiedByOther,
    port443Proxy,
    occupiedHttpsPorts: Array.from(occupiedPorts).sort((a, b) => a - b),
    tcp11434Forwarded,
  };
}

/**
 * Picks a safe Tailscale Serve HTTPS port for PathFit without overwriting
 * existing Tailscale Serve handlers.
 */
export function chooseServePort(serve: TailscaleServeSummary): number {
  if (!serve.port443OccupiedByOther) {
    return 443;
  }
  const occupied = new Set(serve.occupiedHttpsPorts);
  for (const candidate of [8443, 9443, 4443, 8444]) {
    if (!occupied.has(candidate)) {
      return candidate;
    }
  }
  return 8443;
}

export function buildAppBaseUrl(dnsName: string, httpsPort: number): string {
  const cleanHost = dnsName.trim().replace(/\.+$/, "").toLowerCase();
  if (httpsPort === 443) {
    return `https://${cleanHost}`;
  }
  return `https://${cleanHost}:${httpsPort}`;
}

/**
 * Matches a configured Ollama model name against `GET /api/tags` model names,
 * handling Ollama's implicit `:latest` tag normalization.
 */
export function selectOllamaModelMatch(
  installedModels: string[],
  desiredModel: string
): OllamaModelMatch {
  const cleaned = installedModels
    .map((m) => m.trim())
    .filter((m) => m.length > 0);
  const desired = desiredModel.trim();

  if (!desired) {
    return {
      matched: false,
      exactName: null,
      suggestions: cleaned,
    };
  }

  const exact = cleaned.find((m) => m === desired);
  if (exact) {
    return { matched: true, exactName: exact, suggestions: cleaned };
  }

  const desiredWithLatest = desired.includes(":") ? desired : `${desired}:latest`;
  const withLatest = cleaned.find(
    (m) => m.toLowerCase() === desiredWithLatest.toLowerCase()
  );
  if (withLatest) {
    return { matched: true, exactName: withLatest, suggestions: cleaned };
  }

  const desiredWithoutLatest = desired.endsWith(":latest")
    ? desired.slice(0, -":latest".length)
    : desired;
  const withoutLatest = cleaned.find(
    (m) => m.toLowerCase() === desiredWithoutLatest.toLowerCase()
  );
  if (withoutLatest) {
    return { matched: true, exactName: withoutLatest, suggestions: cleaned };
  }

  return {
    matched: false,
    exactName: null,
    suggestions: cleaned,
  };
}

/**
 * Extracts `<key>/<string>` entries from the `EnvironmentVariables` dict of a
 * macOS launchd XML plist without shelling out.
 */
export function parseLaunchdPlistEnv(xmlContent: string): Record<string, string> {
  const envBlockMatch =
    /<key>\s*EnvironmentVariables\s*<\/key>\s*<dict>([\s\S]*?)<\/dict>/i.exec(
      xmlContent
    );
  if (!envBlockMatch) {
    return {};
  }

  const block = envBlockMatch[1];
  const pairRe =
    /<key>([\s\S]*?)<\/key>\s*<string>([\s\S]*?)<\/string>/gi;
  const result: Record<string, string> = {};
  let match: RegExpExecArray | null;
  while ((match = pairRe.exec(block)) !== null) {
    const key = decodeXmlEntities(match[1].trim());
    const value = decodeXmlEntities(match[2].trim());
    if (key.length > 0) {
      result[key] = value;
    }
  }
  return result;
}

function replaceEnvStringValue(
  xml: string,
  envKey: string,
  newValue: string
): string {
  const escapedKey = envKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `(<key>${escapedKey}<\\/key>\\s*<string>)([\\s\\S]*?)(<\\/string>)`,
    "g"
  );
  return xml.replace(pattern, `$1${escapeXml(newValue)}$3`);
}

/**
 * Renders a launchd plist template from `ops/launchd/` with XML-escaped values,
 * preserving strict `127.0.0.1` binding and zero secrets in EnvironmentVariables.
 */
export function renderLaunchdPlist(
  templateXml: string,
  values: LaunchdRenderValues
): string {
  const nodeDir = values.nodeBin.includes("/")
    ? values.nodeBin.slice(0, values.nodeBin.lastIndexOf("/"))
    : "";
  const defaultPath = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
  const effectivePath =
    nodeDir && !defaultPath.split(":").includes(nodeDir)
      ? `${nodeDir}:${defaultPath}`
      : defaultPath;

  let rendered = templateXml
    .replaceAll("__HOME__", escapeXml(values.homeDir))
    .replaceAll("__REPO_DIR__", escapeXml(values.repoDir))
    .replaceAll("__NODE_BIN__", escapeXml(values.nodeBin))
    .replaceAll("__OWNER_EMAIL__", escapeXml(values.ownerEmail))
    .replaceAll("__GARMIN_KEY_EXPIRES_AT__", escapeXml(values.garminKeyExpiresAt));

  rendered = replaceEnvStringValue(rendered, "PATH", effectivePath);
  rendered = replaceEnvStringValue(rendered, "APP_BASE_URL", values.appBaseUrl);
  rendered = replaceEnvStringValue(rendered, "PATHFIT_TZ", values.timeZone);
  rendered = replaceEnvStringValue(rendered, "PATHFIT_DB_PATH", values.dbPath);
  rendered = replaceEnvStringValue(rendered, "PATHFIT_LLM_MODE", values.llmMode);
  rendered = replaceEnvStringValue(
    rendered,
    "OLLAMA_BASE_URL",
    values.ollamaBaseUrl
  );
  rendered = replaceEnvStringValue(
    rendered,
    "OLLAMA_MODEL",
    values.ollamaModel
  );
  rendered = replaceEnvStringValue(
    rendered,
    "PATHFIT_NOTIFIER",
    values.notifierMode
  );

  return rendered;
}
