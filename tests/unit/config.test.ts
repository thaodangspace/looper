import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, resolveConfig, type ConfigOptions } from "@looper/daemon";
import { defaultInstallationId, MAX_FRAME_BYTES } from "@looper/protocol";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

let root: string;
let home: string;
let options: ConfigOptions;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "looper-config-")));
  home = join(root, "runtime");
  mkdirSync(home);
  options = { instance: "test", userHome: root, home, env: {} };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function config(contents: string | Buffer) {
  writeFileSync(join(home, "config.yaml"), contents);
}

describe("runtime selection", () => {
  test("uses separate defaults without creating either directory", () => {
    for (const instance of ["stable", "dev"] as const) {
      const expected = join(root, instance === "dev" ? ".looper-dev" : ".looper");
      const resolved = resolveConfig({ instance, userHome: root, env: {} });
      expect(resolved).toMatchObject({
        schemaVersion: 1, home: expected,
        installation: { instance, installationId: defaultInstallationId(expected) },
        transport: { maxFrameBytes: MAX_FRAME_BYTES, maxQueueBytes: 8 * MAX_FRAME_BYTES },
        storage: { maxBytes: 20_000_000_000, minFreeBytes: 10_000_000_000 },
        origins: { home: "default", maxBytes: "default" },
      });
      expect(existsSync(expected)).toBe(false);
    }
  });

  test("explicit home wins over environment, which wins over defaults", () => {
    const env = { LOOPER_HOME: join(root, "from-env") };
    const input = { instance: "dev", userHome: root, env } as const;
    expect(resolveConfig(input)).toMatchObject({ home: env.LOOPER_HOME, origins: { home: "LOOPER_HOME" } });
    expect(resolveConfig({ ...input, home: join(home, "nested", "..") }))
      .toMatchObject({ home, origins: { home: "explicit" } });
    expect(() => resolveConfig({ ...input, env: { LOOPER_HOME: "relative" } })).toThrow(ConfigError);
    expect(() => resolveConfig({ ...input, home: "" })).toThrow(ConfigError);
  });

  test("test requires an explicit, existing temporary subdirectory", () => {
    for (const value of [undefined, "relative", "/", tmpdir(), join(root, "missing")]) {
      expect(() => resolveConfig({ ...options, home: value, env: { LOOPER_HOME: home } })).toThrow(ConfigError);
    }
    expect(resolveConfig(options).home).toBe(home);
  });

  test("cannot point dev or test at stable directly, via environment, or through a symlink", () => {
    const stable = join(root, ".looper");
    mkdirSync(stable);
    const alias = join(root, "alias");
    symlinkSync(stable, alias);
    for (const instance of ["dev", "test"] as const) {
      for (const value of [stable, alias, join(alias, "nested"), join(home, "..", ".looper")]) {
        expect(() => resolveConfig({ ...options, instance, home: value })).toThrow(/conflict/);
      }
    }
    expect(() => resolveConfig({ instance: "dev", userHome: root, env: { LOOPER_HOME: alias } }))
      .toThrow(/conflict/);
    expect(() => resolveConfig({ ...options, instance: "stable", home: join(root, ".looper-dev") }))
      .toThrow(/conflict/);
  });
});

describe("M0 configuration", () => {
  test("merges fields, tracks origins and hashes effective settings rather than spelling", () => {
    config(`instance: test
home: ${JSON.stringify(home)}
installation_id: fixture
transport:
  max_frame_bytes: 8192
  max_queue_bytes: 16384
storage: { max_bytes: 1000000, min_free_bytes: 500000 }
`);
    const overrides = { ...options, transport: { maxFrameBytes: 4096 }, storage: { minFreeBytes: 600000 } };
    const resolved = resolveConfig(overrides);
    expect(resolved).toMatchObject({
      installation: { instance: "test", installationId: "fixture" },
      transport: { maxFrameBytes: 4096, maxQueueBytes: 16384 },
      storage: { maxBytes: 1000000, minFreeBytes: 600000 },
      origins: { installationId: "config.yaml", maxFrameBytes: "explicit", maxQueueBytes: "config.yaml",
        maxBytes: "config.yaml", minFreeBytes: "explicit" },
    });
    expect(resolveConfig(overrides)).toEqual(resolved);
    expect(resolveConfig(options).digest).not.toBe(resolved.digest);
    config(`installation_id: fixture
storage: { min_free_bytes: 600000, max_bytes: 1000000 }
transport: { max_frame_bytes: 4096, max_queue_bytes: 16384 }`);
    expect(resolveConfig(options).digest).toBe(resolved.digest);
  });

  test("rejects identity redirection, conflicting pins and relaxation of file limits", () => {
    for (const contents of ["instance: dev", `home: ${JSON.stringify(root)}`, "installation_id: other"]) {
      config(contents);
      expect(() => resolveConfig({ ...options, installationId: "expected" })).toThrow(/identity conflict/);
    }
    config("transport: { max_frame_bytes: 4096 }\nstorage: { max_bytes: 500, min_free_bytes: 100 }");
    for (const override of [
      { transport: { maxFrameBytes: 4097 } }, { storage: { maxBytes: 501 } }, { storage: { minFreeBytes: 99 } },
    ]) expect(() => resolveConfig({ ...options, ...override })).toThrow(/relax/);
  });

  test("rejects unknown, ambiguous and unsupported input at every layer", () => {
    for (const contents of [
      "unknown: canary", "home: relative", "installation_id: ''", "instance: preview", "profiles: {}",
      "transport: { unexpected: 3 }", "storage: { max_bytes: -1 }", "storage: { max_bytes: 1.5 }",
      "storage: { min_free_bytes: 0 }", "transport: { max_frame_bytes: 1048577 }",
      "transport: { max_frame_bytes: 1024, max_queue_bytes: 1024 }",
      "instance: test\ninstance: test", "storage: { max_bytes: 5, max_bytes: 6 }",
      "instance: test\n---\ninstance: dev", "instance: !!str test", "instance: !unsafe canary",
      "instance: &a test\ninstallation_id: *a", "storage: &a { max_bytes: *a }", "__proto__: {}",
      "transport: { max_frame_bytes: [4096] }", "storage: { max_bytes: { nested: 1 } }",
    ]) {
      config(contents);
      expect(() => resolveConfig(options), contents).toThrow(ConfigError);
    }
    config("{}");
    const extra = { ...options, profiles: {} };
    expect(() => resolveConfig(extra)).toThrow(ConfigError);
  });

  test("bounds file input and never exposes secrets in parse or filesystem diagnostics", () => {
    for (const contents of ["installation_id: [canary", "#" + "x".repeat(65536), Buffer.of(0xff)]) {
      config(contents);
      expect(() => resolveConfig(options)).toThrow(ConfigError);
      expect(() => resolveConfig(options)).not.toThrow(/canary/);
    }
    const secretFile = join(root, "canary");
    writeFileSync(secretFile, "{}");
    const file = join(home, "config.yaml");
    rmSync(file);
    symlinkSync(secretFile, file);
    expect(() => resolveConfig(options)).toThrow(ConfigError);
    expect(() => resolveConfig(options)).not.toThrow(/canary/);
  });
});
