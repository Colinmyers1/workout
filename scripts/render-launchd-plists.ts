import fs from "node:fs";
import path from "node:path";
import { renderLaunchdPlist, type LaunchdRenderValues } from "../lib/mac-ops";

function requireArg(name: string, value: string | undefined): string {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) {
    throw new Error(`Missing required argument --${name}`);
  }
  return trimmed;
}

function parseCliArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[key] = next;
      i += 1;
    } else {
      out[key] = "1";
    }
  }
  return out;
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const repoDir = requireArg("repo-dir", args["repo-dir"]);
  const outDir = requireArg("out-dir", args["out-dir"]);
  const llmModeRaw = (args["llm-mode"] ?? "ollama").trim().toLowerCase();
  const notifierRaw = (args["notifier"] ?? "none").trim().toLowerCase();

  const values: LaunchdRenderValues = {
    homeDir: requireArg("home-dir", args["home-dir"]),
    repoDir,
    nodeBin: requireArg("node-bin", args["node-bin"]),
    ownerEmail: requireArg("owner-email", args["owner-email"]).toLowerCase(),
    appBaseUrl: requireArg("app-base-url", args["app-base-url"]).replace(
      /\/+$/,
      ""
    ),
    timeZone: requireArg("tz", args["tz"]),
    dbPath: requireArg("db-path", args["db-path"]),
    llmMode: llmModeRaw === "none" ? "none" : "ollama",
    ollamaBaseUrl: (args["ollama-base-url"] ?? "http://127.0.0.1:11434")
      .trim()
      .replace(/\/+$/, ""),
    ollamaModel: (args["ollama-model"] ?? "qwen3.5:9b").trim(),
    notifierMode: notifierRaw === "webpush" ? "webpush" : "none",
    garminKeyExpiresAt: (args["garmin-key-expires-at"] ?? "").trim(),
  };

  fs.mkdirSync(outDir, { recursive: true });

  const templates = ["com.pathfit.web.plist", "com.pathfit.tick.plist"];
  for (const filename of templates) {
    const srcPath = path.join(repoDir, "ops", "launchd", filename);
    const dstPath = path.join(outDir, filename);
    const templateXml = fs.readFileSync(srcPath, "utf8");
    const rendered = renderLaunchdPlist(templateXml, values);
    fs.writeFileSync(dstPath, rendered, { encoding: "utf8", mode: 0o600 });
    console.log(`Rendered ${dstPath}`);
  }
}

try {
  main();
} catch (err) {
  const msg = err instanceof Error ? err.message : "UnknownError";
  console.error(`Failed to render launchd plists: ${msg}`);
  process.exit(1);
}
