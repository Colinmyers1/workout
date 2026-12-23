import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export class TeardownRegistry {
  private readonly callbacks: Array<() => Promise<void> | void> = [];

  register(fn: () => Promise<void> | void): void {
    this.callbacks.push(fn);
  }

  async cleanupAll(): Promise<void> {
    const errors: unknown[] = [];
    while (this.callbacks.length > 0) {
      const fn = this.callbacks.pop();
      if (!fn) continue;
      try {
        await fn();
      } catch (err) {
        errors.push(err);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, "One or more E2E teardown hooks failed");
    }
  }
}

export function createTempDir(
  prefix = "pathfit-e2e-",
  teardown?: TeardownRegistry,
): string {
  const base = process.env.PATHFIT_E2E_TMPDIR?.trim() || os.tmpdir();
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(base, prefix));
  fs.chmodSync(dir, 0o700);
  if (teardown) {
    teardown.register(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
  }
  return dir;
}

export async function allocateEphemeralPort(host = "127.0.0.1"): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate ephemeral port")));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}
