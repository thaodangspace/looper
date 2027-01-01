import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkerAdapter } from "@looper/protocol";
import { loadWorkerResources } from "./resources.js";
import { runWorker } from "./runtime.js";

const FORBIDDEN_WORKER_OVERRIDES = [
  "LOOPER_WORKER_SCRIPT", "LOOPER_WORKER_ADAPTER", "LOOPER_WORKER_MODULE",
] as const;

export function hasUnexpectedWorkerOverride(env: NodeJS.ProcessEnv = process.env): boolean {
  return FORBIDDEN_WORKER_OVERRIDES.some((key) => Object.hasOwn(env, key));
}

export async function runWorkerMain(): Promise<number> {
  if (hasUnexpectedWorkerOverride()) {
    process.stderr.write("Worker script or adapter override is not supported\n");
    return 1;
  }
  const workerId = process.env.LOOPER_WORKER_ID;
  if (workerId === undefined) return 1;
  let adapter: WorkerAdapter;
  try {
    const resources = loadWorkerResources(process.env);
    const { createPiAdapter } = await import("./pi-adapter.js");
    adapter = createPiAdapter({ resources });
  } catch {
    // Missing, unsafe or unavailable explicit resources fail closed before ready.
    return 1;
  }
  try {
    return await runWorker({ workerId, adapter });
  } catch {
    return 1;
  }
}

function disconnectIfConnected(): void {
  if (!process.connected) return;
  try {
    process.disconnect?.();
  } catch {
    // The channel may already be closing.
  }
}

const invokedPath = process.argv[1] === undefined
  ? undefined
  : pathToFileURL(resolve(process.argv[1])).href;
if (invokedPath === import.meta.url) {
  void runWorkerMain().then(
    (code) => {
      process.exitCode = code;
      disconnectIfConnected();
    },
    () => {
      process.exitCode = 1;
      disconnectIfConnected();
    },
  );
}
