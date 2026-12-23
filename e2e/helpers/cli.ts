import { spawn } from "node:child_process";
import path from "node:path";
import { REPO_ROOT } from "./constants.js";

export interface CliResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export async function runTsxScript(
  relativeScriptPath: string,
  args: string[] = [],
  envOverrides: Record<string, string | undefined> = {},
  timeoutMs = 20_000,
): Promise<CliResult> {
  const tsxBin = path.join(REPO_ROOT, "node_modules", ".bin", "tsx");
  const scriptPath = path.join(REPO_ROOT, relativeScriptPath);
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) {
      delete env[k];
    } else {
      env[k] = v;
    }
  }

  return await new Promise<CliResult>((resolve, reject) => {
    const child = spawn(tsxBin, [scriptPath, ...args], {
      cwd: REPO_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2000).unref();
    }, timeoutMs);

    child.stdout.on("data", (c: Buffer) => stdoutChunks.push(c));
    child.stderr.on("data", (c: Buffer) => stderrChunks.push(c));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (exitCode, signal) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (timedOut) {
        reject(
          new Error(
            `CLI timed out after ${timeoutMs}ms: ${relativeScriptPath} ${args.join(" ")}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`,
          ),
        );
        return;
      }
      resolve({ exitCode, signal, stdout, stderr });
    });
  });
}

export async function runSeedCli(
  envOverrides: Record<string, string | undefined> = {},
  timeoutMs = 20_000,
): Promise<CliResult> {
  return runTsxScript("scripts/seed.ts", [], envOverrides, timeoutMs);
}

export async function runPathfitTick(
  args: string[] = [],
  envOverrides: Record<string, string | undefined> = {},
  timeoutMs = 25_000,
): Promise<CliResult> {
  return runTsxScript("scripts/pathfit-tick.ts", args, envOverrides, timeoutMs);
}

export async function runGenerateVapid(
  envOverrides: Record<string, string | undefined> = {},
  timeoutMs = 15_000,
): Promise<CliResult> {
  return runTsxScript("scripts/generate-vapid.ts", [], envOverrides, timeoutMs);
}
