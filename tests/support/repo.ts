import { spawnSync } from "node:child_process";
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

const SAFE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

export interface GitRepoFixtureOptions {
  readonly prefix?: string;
  readonly initialFiles?: Readonly<Record<string, string | Buffer>>;
  readonly branch?: string;
  readonly initialCommit?: boolean;
}

export interface GitCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface TreeEntrySnapshot {
  readonly path: string;
  readonly type: "file" | "symlink" | "other";
  readonly bytes?: Buffer;
  readonly link?: string;
  readonly mode?: number;
}

export interface SourceSnapshot {
  readonly headSha: string;
  readonly branch: string;
  readonly headFile: Buffer;
  readonly index: Buffer | null;
  readonly files: readonly TreeEntrySnapshot[];
}

export interface GitRepoFixture {
  readonly root: string;
  readonly projectRoot: string;
  readonly homeDir: string;
  path(relativePath: string): string;
  git(args: readonly string[], options?: { readonly allowFailure?: boolean }): GitCommandResult;
  write(relativePath: string, content: string | Buffer, options?: { readonly mode?: number }): string;
  remove(relativePath: string): void;
  symlink(relativePath: string, target: string): void;
  mkdir(relativePath: string): void;
  chmod(relativePath: string, mode: number): void;
  read(relativePath: string): Buffer;
  readText(relativePath: string): string;
  exists(relativePath: string): boolean;
  stage(...relativePaths: string[]): void;
  unstage(...relativePaths: string[]): void;
  commitAll(message?: string): string;
  headSha(): string;
  branch(): string;
  indexBytes(): Buffer | null;
  snapshotSource(): SourceSnapshot;
  dispose(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeRelative(relativePath: unknown): string {
  if (typeof relativePath !== "string" || relativePath.length === 0 ||
      relativePath.includes("\0")) {
    throw new Error("Invalid fixture relative path");
  }
  const normalized = resolve("/root", relativePath);
  if (!normalized.startsWith("/root/")) throw new Error("Fixture path escapes root");
  return relativePath.replace(/^\.\//, "").replace(/\/+$/, "");
}

function walkTree(root: string): TreeEntrySnapshot[] {
  const entries: TreeEntrySnapshot[] = [];
  const visit = (relativeDir: string): void => {
    const dir = relativeDir === "" ? root : join(root, relativeDir);
    for (const name of readdirSync(dir).sort()) {
      const relativePath = relativeDir === "" ? name : `${relativeDir}/${name}`;
      if (relativePath === ".git") continue;
      const full = join(dir, name);
      const stats = lstatSync(full);
      if (stats.isSymbolicLink()) {
        entries.push({ path: relativePath, type: "symlink", link: readlinkSync(full) });
      } else if (stats.isDirectory()) {
        visit(relativePath);
      } else if (stats.isFile()) {
        entries.push({
          path: relativePath,
          type: "file",
          bytes: readFileSync(full),
          mode: stats.mode & 0o777,
        });
      } else {
        entries.push({ path: relativePath, type: "other" });
      }
    }
  };
  visit("");
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return entries;
}

/** Snapshots all non-.git entries of a directory without following symlinks. */
export function snapshotTree(root: string): TreeEntrySnapshot[] {
  return walkTree(root);
}

/** Creates an isolated disposable Git repository with its own identity/config. */
export function createGitRepoFixture(options: GitRepoFixtureOptions = {}): GitRepoFixture {
  if (!isRecord(options)) throw new Error("Invalid fixture options");
  for (const key of Object.keys(options)) {
    if (!["prefix", "initialFiles", "branch", "initialCommit"].includes(key)) {
      throw new Error("Invalid fixture option");
    }
  }
  const prefix = options.prefix ?? "looper-repo-";
  if (typeof prefix !== "string" || !/^[A-Za-z0-9._-]+$/.test(prefix)) {
    throw new Error("Invalid fixture prefix");
  }
  const branch = options.branch ?? "main";
  if (typeof branch !== "string" || !SAFE_BRANCH.test(branch)) {
    throw new Error("Invalid fixture branch");
  }
  if (options.initialCommit !== undefined && typeof options.initialCommit !== "boolean") {
    throw new Error("Invalid fixture initialCommit flag");
  }
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  const homeDir = join(root, ".fixture-home");
  const projectRoot = join(root, "repo");
  let disposed = false;
  try {
    mkdirSync(homeDir, { mode: 0o700 });
    mkdirSync(projectRoot, { mode: 0o700 });
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: homeDir,
      XDG_CONFIG_HOME: join(homeDir, ".config"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_SYSTEM: devNull,
      GIT_CONFIG_GLOBAL: devNull,
      GIT_ATTR_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_PAGER: "",
      LC_ALL: "C",
      LANG: "C",
    };
    const globalArgs = [
      "--no-optional-locks",
      "-c", "user.name=Looper Test",
      "-c", "user.email=looper@example.invalid",
      "-c", "commit.gpgsign=false",
      "-c", `core.hooksPath=${devNull}`,
      "-c", "gc.auto=0",
    ];
    const git = (
      args: readonly string[],
      gitOptions: { readonly allowFailure?: boolean } = {},
    ): GitCommandResult => {
      if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
        throw new Error("Invalid fixture Git arguments");
      }
      const result = spawnSync("git", [...globalArgs, ...args], {
        cwd: projectRoot,
        env,
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
        timeout: 15_000,
        shell: false,
      });
      if (result.error !== undefined) throw result.error;
      const exitCode = result.status;
      if (exitCode === null) throw new Error("Fixture Git terminated without status");
      if (exitCode !== 0 && gitOptions.allowFailure !== true) {
        throw new Error(`Fixture git ${args.join(" ")} failed: ${result.stderr.trim()}`);
      }
      return { stdout: result.stdout, stderr: result.stderr, exitCode };
    };
    git(["init", "-q", "-b", branch]);
    const files = options.initialFiles ?? { "README.md": "initial\n" };
    for (const [relativePath, content] of Object.entries(files)) {
      const normalized = safeRelative(relativePath);
      const target = join(projectRoot, normalized);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    git(["add", "-A"]);
    if (options.initialCommit !== false) {
      git(["commit", "-q", "--allow-empty", "-m", "initial"]);
    }
    const path = (relativePath: string): string => join(projectRoot, safeRelative(relativePath));
    const write = (
      relativePath: string,
      content: string | Buffer,
      writeOptions: { readonly mode?: number } = {},
    ): string => {
      const target = path(relativePath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
      if (writeOptions.mode !== undefined) chmodSync(target, writeOptions.mode);
      return target;
    };
    const headSha = (): string => git(["rev-parse", "HEAD"]).stdout.trim();
    const branchName = (): string => git(["symbolic-ref", "-q", "--short", "HEAD"]).stdout.trim();
    const indexBytes = (): Buffer | null => {
      const raw = git(["rev-parse", "--git-path", "index"]).stdout.replace(/\r?\n$/, "");
      const indexFile = resolve(projectRoot, raw);
      const stats = lstatSync(indexFile, { throwIfNoEntry: false });
      if (stats === undefined) return null;
      if (!stats.isFile() || stats.isSymbolicLink()) throw new Error("Invalid fixture index");
      return readFileSync(indexFile);
    };
    return {
      root,
      projectRoot,
      homeDir,
      path,
      git,
      write,
      remove(relativePath: string): void {
        unlinkSync(path(relativePath));
      },
      symlink(relativePath: string, target: string): void {
        const linkPath = path(relativePath);
        mkdirSync(dirname(linkPath), { recursive: true });
        symlinkSync(target, linkPath);
      },
      mkdir(relativePath: string): void {
        mkdirSync(path(relativePath), { recursive: true });
      },
      chmod(relativePath: string, mode: number): void {
        chmodSync(path(relativePath), mode);
      },
      read(relativePath: string): Buffer {
        return readFileSync(path(relativePath));
      },
      readText(relativePath: string): string {
        return readFileSync(path(relativePath), "utf8");
      },
      exists(relativePath: string): boolean {
        return lstatSync(path(relativePath), { throwIfNoEntry: false }) !== undefined;
      },
      stage(...relativePaths: string[]): void {
        if (relativePaths.length === 0) throw new Error("No paths to stage");
        git(["add", "--", ...relativePaths.map(safeRelative)]);
      },
      unstage(...relativePaths: string[]): void {
        if (relativePaths.length === 0) throw new Error("No paths to unstage");
        git(["reset", "-q", "HEAD", "--", ...relativePaths.map(safeRelative)]);
      },
      commitAll(message = "update"): string {
        git(["add", "-A"]);
        git(["commit", "-q", "--allow-empty", "-m", message]);
        return headSha();
      },
      headSha,
      branch: branchName,
      indexBytes,
      snapshotSource(): SourceSnapshot {
        const headFileRaw = git(["rev-parse", "--git-path", "HEAD"]).stdout.replace(/\r?\n$/, "");
        const headFile = readFileSync(resolve(projectRoot, headFileRaw));
        return {
          headSha: headSha(),
          branch: branchName(),
          headFile,
          index: indexBytes(),
          files: walkTree(projectRoot),
        };
      },
      dispose(): void {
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

/** Serializes a project-relative path using POSIX separators. */
export function toPosixRelative(root: string, target: string): string {
  return resolve(target).slice(resolve(root).length).split(sep).join("/").replace(/^\//, "");
}
