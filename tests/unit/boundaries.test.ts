import { globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { describe, expect, test } from "vitest";

const allowed: Record<string, string[]> = {
  core: [],
  protocol: [],
  daemon: ["core", "protocol"],
  worker: ["protocol"],
  client: ["protocol"],
  tui: ["client", "protocol"],
  cli: ["client", "protocol", "tui"],
  "pi-extension": ["client", "protocol", "tui"],
};

function checkEdge(owner: string, file: string, specifier: string) {
  const local = specifier.startsWith(".") || specifier.startsWith("/");
  if (local) {
    const target = resolve(dirname(file), specifier);
    const [name] = relative("packages", target).split(sep);
    if (name === owner) return;
    specifier = `@looper/${name}`;
  }

  const [, name] = specifier.split("/");
  if (specifier.startsWith("@looper/") && !allowed[owner].includes(name)) {
    throw new Error(`Forbidden dependency: ${owner} -> ${name} in ${file}`);
  }
  if (local) throw new Error(`Use the public ${specifier} export in ${file}`);
  if (owner !== "daemon" && /^(node:sqlite|better-sqlite3|sqlite3)(\/|$)/.test(specifier)) {
    throw new Error(`Database outside daemon: ${file}`);
  }
  const piSdk = /^@[^/]+\/pi-coding-agent(\/|$)/.test(specifier);
  if (piSdk && owner !== "worker" && owner !== "pi-extension") {
    throw new Error(`Pi SDK in ${owner}: ${file}`);
  }
}

const sections = [
  "dependencies", "devDependencies", "peerDependencies", "optionalDependencies",
] as const;
type Dependencies = Partial<Record<(typeof sections)[number], Record<string, string>>>;

function checkManifest(owner: string, manifest: Dependencies) {
  const file = `packages/${owner}/package.json`;
  for (const section of sections) {
    for (const [name, version] of Object.entries(manifest[section] ?? {})) {
      checkEdge(owner, file, name);
      const alias = /^(?:workspace|npm):(@[^/]+\/[^@]+|[^@./]+)(?:@|$)/.exec(version);
      if (alias) checkEdge(owner, file, alias[1]);
      const path = /^(?:workspace|file|link):([./].*)/.exec(version);
      if (path) checkEdge(owner, file, path[1]);
    }
  }
}

function checkSource(owner: string, file: string, text: string) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  function visit(node: ts.Node) {
    let specifier: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      specifier = node.argument.literal;
    } else if (ts.isExternalModuleReference(node)) {
      specifier = node.expression;
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      specifier = node.arguments[0];
    }
    if (specifier && ts.isStringLiteralLike(specifier)) checkEdge(owner, file, specifier.text);
    ts.forEachChild(node, visit);
  }
  visit(source);
}

describe("workspace boundaries", () => {
  test("checks all eight manifests and source trees against the package map", () => {
    const root = JSON.parse(readFileSync("package.json", "utf8"));
    const owners = Object.keys(allowed);
    expect(globSync("packages/*/package.json").sort()).toEqual(
      owners.map((owner) => `packages/${owner}/package.json`).sort(),
    );
    for (const owner of owners) {
      const dir = `packages/${owner}`;
      const manifest = JSON.parse(readFileSync(`${dir}/package.json`, "utf8"));
      expect(manifest).toMatchObject({
        name: `@looper/${owner}`,
        version: root.version,
        private: true,
        type: "module",
      });
      checkManifest(owner, manifest);
      const files = globSync(`${dir}/src/**/*.{ts,mts,cts,tsx,js,mjs,cjs}`);
      expect(files).toContain(`${dir}/src/index.ts`);
      for (const file of files) checkSource(owner, file, readFileSync(file, "utf8"));
    }
  });

  test("rejects core -> daemon in every dependency section", () => {
    for (const section of sections) {
      expect(() => checkManifest("core", { [section]: { "@looper/daemon": "workspace:*" } }))
        .toThrow("Forbidden dependency: core -> daemon");
    }
  });

  test("rejects core -> daemon through aliases and local links", () => {
    for (const alias of ["workspace:@looper/daemon@*", "npm:@looper/daemon", "link:../daemon"]) {
      expect(() => checkManifest("core", { dependencies: { alias } }))
        .toThrow("Forbidden dependency: core -> daemon");
    }
  });

  test("rejects core -> daemon by name, subpath and relative import", () => {
    for (const text of [
      'import type { X } from "@looper/daemon";',
      'export * as db from "@looper/daemon/db";',
      'import("../../../daemon/src/index.js");',
      'import "../../../daemon/dist/index.js";',
    ]) {
      expect(() => checkSource("core", "packages/core/src/nested/file.ts", text))
        .toThrow("Forbidden dependency: core -> daemon");
    }
  });

  test("allows daemon -> core and same-package relative imports", () => {
    checkManifest("daemon", { dependencies: { "@looper/core": "workspace:*" } });
    const file = "packages/daemon/src/index.ts";
    checkSource("daemon", file, 'import "@looper/core"; export * from "./db.js";');
    expect(() => checkSource("daemon", file, 'import "../../core/src/index.js";'))
      .toThrow("Use the public @looper/core export");
  });

  test("keeps the Pi SDK out of daemon and SQLite out of clients", () => {
    expect(() => checkManifest("daemon", { dependencies: { "@earendil-works/pi-coding-agent": "*" } }))
      .toThrow("Pi SDK in daemon");
    expect(() => checkSource("client", "packages/client/src/index.ts", 'import "node:sqlite";'))
      .toThrow("Database outside daemon");
  });
});

async function sqlite() {
  try {
    return await import("node:sqlite");
  } catch (cause) {
    throw new Error("Looper requires Node 24 with node:sqlite enabled", { cause });
  }
}

describe("required node:sqlite capabilities", () => {
  test("supports in-memory FTS5 search", async () => {
    const { DatabaseSync } = await sqlite();
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE VIRTUAL TABLE docs USING fts5(body); INSERT INTO docs VALUES ('offline probe')");
      const row = db.prepare("SELECT body FROM docs WHERE docs MATCH 'probe'").get();
      expect(row).toEqual({ body: "offline probe" });
    } finally {
      db.close();
    }
  });

  test("supports WAL, commit, rollback and enforced foreign keys", async () => {
    const { DatabaseSync } = await sqlite();
    const dir = mkdtempSync(join(tmpdir(), "looper-sqlite-"));
    try {
      const db = new DatabaseSync(join(dir, "probe.db"));
      try {
        expect(db.prepare("PRAGMA journal_mode = WAL").get()).toEqual({ journal_mode: "wal" });
        db.exec(`
          PRAGMA foreign_keys = ON;
          CREATE TABLE parent (id INTEGER PRIMARY KEY);
          CREATE TABLE child (parent_id INTEGER REFERENCES parent(id));
          BEGIN;
          INSERT INTO parent VALUES (1);
          INSERT INTO child VALUES (1);
          COMMIT;
          BEGIN;
          DELETE FROM child;
          ROLLBACK;
        `);
        expect(db.prepare("SELECT parent_id FROM child").all()).toEqual([{ parent_id: 1 }]);
        expect(() => db.exec("INSERT INTO child VALUES (2)")).toThrow(/FOREIGN KEY constraint failed/i);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
