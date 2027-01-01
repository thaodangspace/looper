import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { defaultInstallationId, installationSchema, MAX_FRAME_BYTES } from "@looper/protocol";
import { isAlias, isMap, isSeq, parseDocument, visit } from "yaml";
import { z } from "zod";

export const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_QUEUE_BYTES = 8 * MAX_FRAME_BYTES;
const DEFAULT_STORAGE_BYTES = 20_000_000_000;
const DEFAULT_FREE_BYTES = 10_000_000_000;
const { instance, installationId } = installationSchema.shape;
const path = z.string().max(4096).refine((s) => isAbsolute(s) && !/[\x00-\x1f]/.test(s));
const frameBytes = z.int().min(1024).max(MAX_FRAME_BYTES);
const queueBytes = z.int().positive().max(MAX_QUEUE_BYTES);
const storageBytes = z.int().positive();

const fileSchema = z.strictObject({
  instance: instance.optional(),
  home: path.optional(),
  installation_id: installationId.optional(),
  transport: z.strictObject({
    max_frame_bytes: frameBytes.optional(),
    max_queue_bytes: queueBytes.optional(),
  }).optional(),
  storage: z.strictObject({
    max_bytes: storageBytes.optional(),
    min_free_bytes: storageBytes.optional(),
  }).optional(),
});

const optionsSchema = z.strictObject({
  instance,
  home: path.optional(),
  installationId: installationId.optional(),
  userHome: path.optional(),
  env: z.object({ LOOPER_HOME: z.string().optional() }).optional(),
  transport: z.strictObject({
    maxFrameBytes: frameBytes.optional(),
    maxQueueBytes: queueBytes.optional(),
  }).optional(),
  storage: z.strictObject({
    maxBytes: storageBytes.optional(),
    minFreeBytes: storageBytes.optional(),
  }).optional(),
});
export type ConfigOptions = z.infer<typeof optionsSchema>;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface BoundedYamlOptions {
  readonly maxBytes: number;
  readonly maxDepth: number;
  readonly maxNodes: number;
  readonly allowSequences: boolean;
  readonly maxSequenceLength: number;
  readonly maxMapEntries: number;
}

const CONFIG_YAML_OPTIONS: BoundedYamlOptions = {
  maxBytes: MAX_CONFIG_BYTES,
  maxDepth: 3,
  maxNodes: Number.POSITIVE_INFINITY,
  allowSequences: false,
  maxSequenceLength: 0,
  maxMapEntries: Number.POSITIVE_INFINITY,
};

export interface BoundedYamlDocument {
  /** True only when the document has no content node at all (empty/comments). */
  readonly empty: boolean;
  readonly value: unknown;
}

/**
 * Parses one bounded YAML 1.2 document without aliases, anchors, tags or
 * leaked parser diagnostics. Callers decide whether sequences are allowed.
 */
export function parseBoundedYamlDocument(
  text: string,
  options: BoundedYamlOptions,
): BoundedYamlDocument {
  try {
    if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > options.maxBytes) {
      throw new ConfigError("YAML input too large");
    }
    const doc = parseDocument(text, {
      schema: "core", merge: false, resolveKnownTags: false, stringKeys: true,
      prettyErrors: false,
    });
    if (doc.errors.length || doc.warnings.length || doc.directives.yaml.version !== "1.2") {
      throw new ConfigError("Invalid YAML configuration");
    }
    let nodes = 0;
    visit(doc, {
      Node(_, node, parents) {
        nodes += 1;
        if (nodes > options.maxNodes) throw new ConfigError("Unsupported YAML construct");
        if (isAlias(node) || node.tag || node.anchor) {
          throw new ConfigError("Unsupported YAML construct");
        }
        if (isSeq(node)) {
          if (!options.allowSequences || node.items.length > options.maxSequenceLength) {
            throw new ConfigError("Unsupported YAML construct");
          }
        }
        if (isMap(node)) {
          if (parents.length > options.maxDepth || node.items.length > options.maxMapEntries) {
            throw new ConfigError("Unsupported YAML construct");
          }
        }
      },
    });
    if (doc.contents === null) return Object.freeze({ empty: true, value: undefined });
    return Object.freeze({ empty: false, value: doc.toJS({ maxAliasCount: 0 }) });
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError("Invalid YAML configuration");
  }
}

/** Convenience wrapper returning only the parsed value (undefined for empty docs). */
export function parseBoundedYaml(text: string, options: BoundedYamlOptions): unknown {
  return parseBoundedYamlDocument(text, options).value;
}

// Cap the read itself, including when the file changes after open.
function readConfig(file: string): z.infer<typeof fileSchema> {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new ConfigError("Expected a regular config file");
    const bytes = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > MAX_CONFIG_BYTES) throw new ConfigError("Configuration too large");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
    const parsed = parseBoundedYamlDocument(text, CONFIG_YAML_OPTIONS);
    return fileSchema.parse(parsed.empty ? {} : parsed.value);
  } finally {
    closeSync(fd);
  }
}

// Resolve symlinks in the existing prefix without creating a home. Do not
// treat dangling links as absent directories that can safely be created.
function canonical(input: string): string {
  let parent = resolve(path.parse(input));
  const missing: string[] = [];
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    missing.unshift(basename(parent));
    parent = dirname(parent);
  }
  if (!statSync(parent).isDirectory()) throw new ConfigError("Invalid home directory");
  return join(realpathSync.native(parent), ...missing);
}

function selectHome(options: ConfigOptions) {
  const { instance, home: explicit, env = process.env, userHome = homedir() } = options;
  const stable = join(path.parse(userHome), ".looper");
  const dev = join(userHome, ".looper-dev");
  if (instance === "test" && !explicit) throw new ConfigError("Test home must be explicit");
  const selected = explicit ?? env.LOOPER_HOME ?? (instance === "dev" ? dev : stable);
  const home = canonical(selected);
  if (home === sep || home === canonical(userHome)) throw new ConfigError("Unsafe runtime home");
  for (const reserved of [instance !== "stable" && stable, instance !== "dev" && dev]) {
    if (!reserved) continue;
    const root = canonical(reserved);
    if (home === root || home.startsWith(root + sep)) throw new ConfigError("Instance home conflict");
  }
  if (instance === "test") {
    const roots = [canonical(tmpdir()), canonical("/tmp")];
    const temporary = !roots.includes(home) && roots.some((root) => home.startsWith(root + sep));
    if (!temporary || !statSync(home).isDirectory()) {
      throw new ConfigError("Expected an existing temporary test home");
    }
  }
  const origin = explicit !== undefined ? "explicit" : env.LOOPER_HOME !== undefined ? "LOOPER_HOME" : "default";
  return { home, origin } as const;
}

function origin(explicit: unknown, file: unknown) {
  return explicit !== undefined ? "explicit" : file !== undefined ? "config.yaml" : "default";
}

function resolveValidated(options: ConfigOptions) {
  const { home, origin: homeOrigin } = selectHome(options);
  const file = readConfig(join(home, "config.yaml"));
  // The file can pin this installation, not redirect a process to another one.
  if ((file.instance && file.instance !== options.instance) ||
      (file.home && canonical(file.home) !== home) ||
      (file.installation_id && options.installationId && file.installation_id !== options.installationId)) {
    throw new ConfigError("Configuration identity conflict");
  }
  const frame = file.transport?.max_frame_bytes ?? MAX_FRAME_BYTES;
  const queue = file.transport?.max_queue_bytes ?? MAX_QUEUE_BYTES;
  const transport = {
    maxFrameBytes: options.transport?.maxFrameBytes ?? frame,
    maxQueueBytes: options.transport?.maxQueueBytes ?? queue,
  };
  const storage = {
    maxBytes: options.storage?.maxBytes ?? file.storage?.max_bytes ?? DEFAULT_STORAGE_BYTES,
    minFreeBytes: options.storage?.minFreeBytes ?? file.storage?.min_free_bytes ?? DEFAULT_FREE_BYTES,
  };
  if (transport.maxFrameBytes > frame || transport.maxQueueBytes > queue ||
      storage.maxBytes > (file.storage?.max_bytes ?? Infinity) ||
      storage.minFreeBytes < (file.storage?.min_free_bytes ?? 0)) {
    throw new ConfigError("Cannot relax configured limits");
  }
  if (queue < frame + 1 || transport.maxQueueBytes < transport.maxFrameBytes + 1) {
    throw new ConfigError("Queue must fit a complete frame");
  }
  const config = {
    schemaVersion: 1 as const,
    home,
    installation: {
      instance: options.instance,
      installationId: options.installationId ?? file.installation_id ?? defaultInstallationId(home),
    },
    transport,
    storage,
  };
  return {
    ...config,
    digest: createHash("sha256").update(JSON.stringify(config)).digest("hex"),
    origins: {
      home: homeOrigin,
      instance: "explicit" as const,
      installationId: origin(options.installationId, file.installation_id),
      maxFrameBytes: origin(options.transport?.maxFrameBytes, file.transport?.max_frame_bytes),
      maxQueueBytes: origin(options.transport?.maxQueueBytes, file.transport?.max_queue_bytes),
      maxBytes: origin(options.storage?.maxBytes, file.storage?.max_bytes),
      minFreeBytes: origin(options.storage?.minFreeBytes, file.storage?.min_free_bytes),
    },
  };
}
export type ResolvedConfig = ReturnType<typeof resolveValidated>;

/** Read-only resolution; validation and filesystem diagnostics must not leak inputs. */
export function resolveConfig(options: ConfigOptions): ResolvedConfig {
  try {
    return resolveValidated(optionsSchema.parse(options));
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError("Invalid or unreadable runtime configuration");
  }
}
