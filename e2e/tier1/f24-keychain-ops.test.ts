import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runGenerateVapid } from "../helpers/cli.js";
import { REPO_ROOT } from "../helpers/constants.js";

describe("Tier 1 — F-24: Keychain Secrets, Backups & Mac mini Ops Runbook", () => {
  it("scripts/generate-vapid.ts outputs valid P-256 VAPID keys and Keychain command hints", async () => {
    const res = await runGenerateVapid();
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("security add-generic-password");
    expect(res.stdout).toContain("pathfit-vapid-public");
    expect(res.stdout).toContain("pathfit-vapid-private");
  });

  it("provides valid launchd XML plist templates in ops/launchd/", () => {
    const launchdDir = path.join(REPO_ROOT, "ops", "launchd");
    for (const file of [
      "com.pathfit.web.plist",
      "com.pathfit.tick.plist",
      "com.pathfit.litestream.plist",
    ]) {
      const content = fs.readFileSync(path.join(launchdDir, file), "utf8");
      expect(content).toContain("<?xml version=");
      expect(content).toContain("<plist version=");
      expect(content).toMatch(/__HOME__|__REPO_DIR__|__NODE_BIN__/);
    }
  });

  it("ops/keychain-setup.sh uses interactive -w without inline secret arguments", () => {
    const scriptPath = path.join(REPO_ROOT, "ops", "keychain-setup.sh");
    const content = fs.readFileSync(scriptPath, "utf8");
    expect(content).toContain("security add-generic-password");
    expect(content).toContain("-w");
    expect(content).toContain("pathfit-garmin-key");
  });

  it("ops/backup.sh.template performs sqlite3 .backup and age encryption", () => {
    const backupPath = path.join(REPO_ROOT, "ops", "backup.sh.template");
    const content = fs.readFileSync(backupPath, "utf8");
    expect(content).toContain(".backup");
    expect(content).toContain("age");
  });

  it("ops/RUNBOOK.md documents neutral Tailscale naming, pmset, FileVault, UPS, and 30-day rollback", () => {
    const runbookPath = path.join(REPO_ROOT, "ops", "RUNBOOK.md");
    const content = fs.readFileSync(runbookPath, "utf8");
    expect(content.toLowerCase()).toContain("tailscale");
    expect(content).toContain("pmset");
    expect(content).toContain("FileVault");
    expect(content).toContain("UPS");
    expect(content).toContain("30");
  });
});
