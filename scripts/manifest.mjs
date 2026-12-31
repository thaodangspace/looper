import {
  chmodSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function assertRegularEntry(path, label) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Expected a regular ${label} build entry`);
  }
}

const rootManifest = readJson(join(root, "package.json"));
const cliManifest = readJson(join(root, "packages", "cli", "package.json"));
const daemonManifest = readJson(join(root, "packages", "daemon", "package.json"));
const workerManifest = readJson(join(root, "packages", "worker", "package.json"));

const version = rootManifest.version;
if (
  typeof version !== "string" ||
  cliManifest.version !== version ||
  daemonManifest.version !== version ||
  workerManifest.version !== version
) {
  throw new Error("Package versions must match the root version");
}

const cliEntry = join(root, "packages", "cli", "dist", "main.js");
const daemonEntry = join(root, "packages", "daemon", "dist", "main.js");
const workerEntry = join(root, "packages", "worker", "dist", "main.js");
assertRegularEntry(cliEntry, "CLI");
assertRegularEntry(daemonEntry, "daemon");
assertRegularEntry(workerEntry, "worker");
chmodSync(cliEntry, 0o755);

const manifestDir = dirname(cliEntry);
const portableRelative = (from, to) => relative(from, to).split(sep).join("/");
const manifest = {
  manifestVersion: 1,
  version,
  entries: {
    cli: {
      name: cliManifest.name,
      version: cliManifest.version,
      path: portableRelative(manifestDir, cliEntry),
    },
    daemon: {
      name: daemonManifest.name,
      version: daemonManifest.version,
      path: portableRelative(manifestDir, daemonEntry),
    },
    worker: {
      name: workerManifest.name,
      version: workerManifest.version,
      path: portableRelative(manifestDir, workerEntry),
    },
  },
};

const manifestPath = join(manifestDir, "build-manifest.json");
const tempPath = join(manifestDir, `.build-manifest.${process.pid}.tmp`);
writeFileSync(tempPath, `${JSON.stringify(manifest, null, 2)}\n`, {
  encoding: "utf8",
  mode: 0o644,
  flag: "wx",
});
try {
  renameSync(tempPath, manifestPath);
} catch (error) {
  try {
    unlinkSync(tempPath);
  } catch {
    // Best-effort cleanup of the temporary manifest.
  }
  throw error;
}
