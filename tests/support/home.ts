import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig, type ResolvedConfig } from "@looper/daemon";

export interface TestHome {
  readonly root: string;
  readonly userHome: string;
  readonly home: string;
  readonly dbPath: string;
  readonly config: ResolvedConfig;
  dispose(): void;
}

/** Creates an isolated, validated temporary Looper home with cleanup. */
export function createTestHome(prefix = "looper-home-"): TestHome {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  const userHome = join(root, "user");
  const home = join(root, "home");
  mkdirSync(userHome, { mode: 0o700 });
  mkdirSync(home, { mode: 0o700 });
  let disposed = false;
  try {
    const config = resolveConfig({ instance: "test", home, userHome, env: {} });
    const dbPath = join(config.home, "looper.db");
    return {
      root,
      userHome,
      home: config.home,
      dbPath,
      config,
      dispose() {
        if (disposed) return;
        disposed = true;
        rmSync(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
