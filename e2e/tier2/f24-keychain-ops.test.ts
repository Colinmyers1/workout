import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LEGACY_DELETED_PATHS, REPO_ROOT } from "../helpers/constants.js";

function walkSourceFiles(dir: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === ".next" ||
      entry.name === ".git" ||
      entry.name === ".agents" ||
      entry.name === "e2e"
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkSourceFiles(full));
    } else if (/\.(ts|tsx|js|jsx|mjs|cjs|sh|plist|md|json)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

describe("Tier 2 — F-24: Zero Residue, Secrets Hygiene & Ops Hardening", () => {
  it("confirms all 12 legacy cloud/sidecar/Telegram/BetterAuth paths are completely deleted", () => {
    for (const rel of LEGACY_DELETED_PATHS) {
      expect(
        fs.existsSync(path.join(REPO_ROOT, rel)),
        `Legacy path must not exist: ${rel}`,
      ).toBe(false);
    }
  });

  it("confirms zero Telegram, Better Auth, eve, googleapis SDK, or demo-store residue in source code", () => {
    const sourceDirs = ["db", "lib", "scripts", "apps/web/src", "ops"].map((d) =>
      path.join(REPO_ROOT, d),
    );
    const files = sourceDirs.flatMap(walkSourceFiles);
    expect(files.length).toBeGreaterThan(10);

    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      const rel = path.relative(REPO_ROOT, file);
      expect(content, `Unexpected better-auth in ${rel}`).not.toMatch(/better-auth/i);
      expect(content, `Unexpected demo-store in ${rel}`).not.toContain("demo-store");
      expect(content, `Unexpected eve/react in ${rel}`).not.toContain("eve/react");
      expect(content, `Unexpected api.telegram.org in ${rel}`).not.toContain("api.telegram.org");
      expect(content, `Unexpected googleapis npm import in ${rel}`).not.toMatch(
        /from\s+["']googleapis["']/,
      );
    }
  });

  it("confirms zero real secrets or personal emails in ops/* and .env.example", () => {
    const opsFiles = walkSourceFiles(path.join(REPO_ROOT, "ops"));
    opsFiles.push(path.join(REPO_ROOT, ".env.example"));

    for (const file of opsFiles) {
      const content = fs.readFileSync(file, "utf8");
      const rel = path.relative(REPO_ROOT, file);
      expect(content, `Found gmail.com in ${rel}`).not.toMatch(/[a-z0-9._%+-]+@gmail\.com/i);
      expect(content, `Found sk-ant token in ${rel}`).not.toMatch(/sk-ant-[A-Za-z0-9_-]{10,}/);
      expect(content, `Found AIza API key in ${rel}`).not.toMatch(/AIza[0-9A-Za-z_-]{20,}/);
    }
  });

  it("com.pathfit.web.plist binds strictly to 127.0.0.1 and stores zero secrets in EnvironmentVariables", () => {
    const plistPath = path.join(REPO_ROOT, "ops", "launchd", "com.pathfit.web.plist");
    const plist = fs.readFileSync(plistPath, "utf8");
    expect(plist).toContain("127.0.0.1");
    expect(plist).not.toContain("GARMIN_PERSONAL_API_KEY");
    expect(plist).not.toContain("VAPID_PRIVATE_KEY");
    expect(plist).not.toContain("YOUTUBE_API_KEY");
  });

  it(".gitignore covers .env.*, *.db*, *.sqlite*, *.age, *.pem, *.key, and .agents/", () => {
    const gitignore = fs.readFileSync(path.join(REPO_ROOT, ".gitignore"), "utf8");
    for (const pattern of [".env.*", "!.env.example", "*.db", "*.sqlite", "*.age", "*.pem", "*.key", ".agents/"]) {
      expect(gitignore).toContain(pattern);
    }
  });

  it("lib/keychain.ts uses execFileSync without shell execution", () => {
    const kcPath = path.join(REPO_ROOT, "lib", "keychain.ts");
    const src = fs.readFileSync(kcPath, "utf8");
    expect(src).toContain("execFileSync");
    expect(src).toContain("/usr/bin/security");
    expect(src).not.toMatch(/\bexecSync\s*\(/);
  });
});
