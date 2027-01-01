import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { devNull } from "node:os";
import { isAbsolute } from "node:path";
import { redactBoundedText, redactText } from "../redaction.js";

export const MAX_GIT_ARGS = 128;
export const MAX_GIT_ARG_BYTES = 4096;
export const MAX_GIT_ARGV_BYTES = 32 * 1024;
export const MAX_GIT_OUTPUT_BYTES = 1024 * 1024;
export const MAX_GIT_CAPTURE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_GIT_TIMEOUT_MS = 30_000;
export const MAX_GIT_TIMEOUT_MS = 300_000;

const CONTROL = /[\x00-\x1f\x7f]/;

export type GitCommandErrorCode =
  | "INVALID_INPUT"
  | "SPAWN_FAILED"
  | "OUTPUT_LIMIT"
  | "TIMEOUT"
  | "INVALID_UTF8"
  | "EXIT";

export class GitCommandError extends Error {
  constructor(
    readonly code: GitCommandErrorCode,
    message: string,
    readonly details: {
      readonly args?: readonly string[];
      readonly exitCode?: number | null;
      readonly signal?: NodeJS.Signals | null;
      readonly stdout?: string;
      readonly stderr?: string;
    } = {},
  ) {
    super(message);
    this.name = "GitCommandError";
  }
}

export interface RunGitOptions {
  readonly cwd: string;
  readonly args: readonly string[];
  /** Redact stdout/stderr before returning them (default true). */
  readonly redactOutput?: boolean;
  /** Literal secrets to redact in addition to detection patterns. */
  readonly secrets?: readonly string[];
  readonly maxOutputBytes?: number;
  readonly timeoutMs?: number;
  /** "binary" returns raw stdout bytes without UTF-8 decoding or redaction. */
  readonly encoding?: "utf8" | "binary";
}

export interface GitResult {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  /** Raw stdout bytes when encoding is "binary". */
  readonly stdoutBytes?: Buffer;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly timedOut: boolean;
}

/**
 * Builds a minimal environment that never inherits Git directory, index,
 * worktree, config, credential or hook overrides from the caller.
 */
export function createSafeGitEnv(): NodeJS.ProcessEnv {
  return Object.freeze({
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: "/nonexistent",
    XDG_CONFIG_HOME: "/nonexistent",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_SYSTEM: devNull,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_PAGER: "",
    GIT_EDITOR: "",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    GIT_SSH_COMMAND: "false",
    LC_ALL: "C",
    LANG: "C",
  });
}

function gitGlobalArgs(): readonly string[] {
  return [
    "--no-optional-locks",
    "-c", `core.hooksPath=${devNull}`,
    "-c", "core.fsmonitor=false",
    "-c", "core.untrackedCache=false",
    "-c", "gc.auto=0",
    "-c", "maintenance.auto=false",
    "-c", "submodule.recurse=false",
    "-c", "credential.helper=",
    "-c", "core.askPass=",
    "-c", "core.symlinks=true",
    "-c", "advice.detachedHead=false",
  ];
}

function validateArgs(args: unknown): readonly string[] {
  if (!Array.isArray(args) || args.length === 0 || args.length > MAX_GIT_ARGS) {
    throw new GitCommandError("INVALID_INPUT", "Invalid Git argument list");
  }
  let total = 0;
  const validated: string[] = [];
  for (const arg of args) {
    if (typeof arg !== "string" || arg.length === 0 || CONTROL.test(arg)) {
      throw new GitCommandError("INVALID_INPUT", "Invalid Git argument");
    }
    const bytes = Buffer.byteLength(arg, "utf8");
    if (bytes > MAX_GIT_ARG_BYTES) {
      throw new GitCommandError("INVALID_INPUT", "Git argument is too large");
    }
    total += bytes;
    if (total > MAX_GIT_ARGV_BYTES) {
      throw new GitCommandError("INVALID_INPUT", "Git argument list is too large");
    }
    validated.push(arg);
  }
  return Object.freeze(validated);
}

function validateCwd(cwd: unknown): string {
  if (
    typeof cwd !== "string" || cwd.length === 0 || cwd.length > 4096 ||
    !isAbsolute(cwd) || CONTROL.test(cwd)
  ) {
    throw new GitCommandError("INVALID_INPUT", "Invalid Git working directory");
  }
  try {
    if (!statSync(cwd).isDirectory()) throw new Error("Not a directory");
  } catch {
    throw new GitCommandError("INVALID_INPUT", "Invalid Git working directory");
  }
  return cwd;
}

function validateLimit(value: unknown, fallback: number, max: number, label: string): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max
  ) {
    throw new GitCommandError("INVALID_INPUT", `Invalid ${label}`);
  }
  return value;
}

function redactResult(text: string, options: RunGitOptions): string {
  if (options.redactOutput === false) return text;
  return redactBoundedText(text, {
    maxBytes: options.maxOutputBytes ?? MAX_GIT_OUTPUT_BYTES,
    ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
  });
}

/** Runs Git with bounded argv, explicit cwd and no shell. */
export function runGit(options: RunGitOptions): Promise<GitResult> {
  let cwd: string;
  let args: readonly string[];
  let maxOutputBytes: number;
  let timeoutMs: number;
  try {
    if (typeof options !== "object" || options === null) {
      throw new GitCommandError("INVALID_INPUT", "Invalid Git command options");
    }
    cwd = validateCwd(options.cwd);
    args = validateArgs(options.args);
    if (
      options.encoding !== undefined && options.encoding !== "utf8" && options.encoding !== "binary"
    ) {
      throw new GitCommandError("INVALID_INPUT", "Invalid Git output encoding");
    }
    maxOutputBytes = validateLimit(
      options.maxOutputBytes,
      MAX_GIT_OUTPUT_BYTES,
      MAX_GIT_CAPTURE_BYTES,
      "Git output limit",
    );
    timeoutMs = validateLimit(
      options.timeoutMs,
      DEFAULT_GIT_TIMEOUT_MS,
      MAX_GIT_TIMEOUT_MS,
      "Git timeout",
    );
    if (
      options.redactOutput !== undefined && typeof options.redactOutput !== "boolean"
    ) {
      throw new GitCommandError("INVALID_INPUT", "Invalid Git redaction option");
    }
    if (options.secrets !== undefined) {
      if (
        !Array.isArray(options.secrets) ||
        options.secrets.some((secret) => typeof secret !== "string")
      ) {
        throw new GitCommandError("INVALID_INPUT", "Invalid Git redaction secrets");
      }
    }
  } catch (error) {
    return Promise.reject(error);
  }

  return new Promise<GitResult>((resolve, reject) => {
    const child = spawn("git", [...gitGlobalArgs(), ...args], {
      cwd,
      env: createSafeGitEnv(),
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clearTimer = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const killForLimit = (): void => {
      if (truncated || timedOut) return;
      truncated = true;
      child.kill("SIGKILL");
    };
    const collect = (chunks: Buffer[], chunk: Buffer, current: number): number => {
      if (truncated || timedOut) return current;
      const remaining = maxOutputBytes - current;
      if (chunk.length > remaining) {
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
        killForLimit();
        return maxOutputBytes;
      }
      chunks.push(chunk);
      return current + chunk.length;
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes = collect(stdoutChunks, chunk, stdoutBytes);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes = collect(stderrChunks, chunk, stderrBytes);
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimer();
      reject(new GitCommandError("SPAWN_FAILED", "Failed to launch Git", {
        args,
      }));
    });
    timer = setTimeout(() => {
      if (settled || truncated) return;
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    timer.unref?.();
    child.on("close", (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimer();
      const decodeStrict = (bytes: Buffer, label: string): string => {
        try {
          return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          throw new GitCommandError("INVALID_UTF8", `Git ${label} is not valid UTF-8`, {
            args,
            exitCode,
            signal,
          });
        }
      };
      if (truncated) {
        reject(new GitCommandError("OUTPUT_LIMIT", "Git output exceeded the capture limit", {
          args,
          exitCode,
          signal,
        }));
        return;
      }
      if (timedOut) {
        reject(new GitCommandError("TIMEOUT", "Git command exceeded its deadline", {
          args,
          exitCode,
          signal,
        }));
        return;
      }
      let stderrText: string;
      let stdoutText = "";
      let stdoutBytes: Buffer | undefined;
      try {
        stderrText = redactResult(
          decodeStrict(Buffer.concat(stderrChunks), "stderr"),
          options,
        );
        if (options.encoding === "binary") {
          stdoutBytes = Buffer.concat(stdoutChunks);
        } else {
          stdoutText = redactResult(
            decodeStrict(Buffer.concat(stdoutChunks), "stdout"),
            options,
          );
        }
      } catch (error) {
        reject(error);
        return;
      }
      const result: GitResult = {
        args,
        cwd,
        exitCode,
        signal,
        stdout: stdoutText,
        ...(stdoutBytes === undefined ? {} : { stdoutBytes }),
        stderr: stderrText,
        truncated,
        timedOut,
      };
      resolve(result);
    });
  });
}

/** Runs Git and rejects when it exits non-zero; outputs remain redacted. */
export async function runGitChecked(
  options: RunGitOptions,
): Promise<GitResult & { readonly exitCode: 0 }> {
  const result = await runGit(options);
  if (result.exitCode !== 0) {
    throw new GitCommandError(
      "EXIT",
      `Git command failed: ${redactText(result.stderr.trim() || result.stdout.trim())}`,
      {
        args: result.args,
        exitCode: result.exitCode,
        signal: result.signal,
        stdout: result.stdout,
        stderr: result.stderr,
      },
    );
  }
  return { ...result, exitCode: 0 };
}
