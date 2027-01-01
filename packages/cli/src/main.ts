#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { runDaemonCommand } from "./daemon.js";
import {
  CLI_EXIT_CODES, renderMainHelp, writeDiagnostic, type CliIO,
} from "./output.js";

export interface RunCliIO {
  readonly stdout?: CliIO["stdout"];
  readonly stderr?: CliIO["stderr"];
  readonly env?: CliIO["env"];
  readonly userHome?: string;
}

export async function runCli(
  argv: readonly string[] = process.argv.slice(2),
  input: RunCliIO = {},
): Promise<number> {
  const io: CliIO = {
    stdout: input.stdout ?? process.stdout,
    stderr: input.stderr ?? process.stderr,
    env: input.env ?? process.env,
    userHome: input.userHome ?? homedir(),
  };
  const [command, ...rest] = argv;
  if (
    command === undefined || command === "help" || command === "--help" || command === "-h"
  ) {
    io.stdout.write(renderMainHelp());
    return CLI_EXIT_CODES.OK;
  }
  if (command === "daemon") return await runDaemonCommand(rest, io);
  if (
    command === "start" || command === "list" || command === "inspect" ||
    command === "logs" || command === "pause" || command === "resume" || command === "stop"
  ) {
    const { runLoopsCommand } = await import("./loops.js");
    return await runLoopsCommand([command, ...rest], io);
  }
  writeDiagnostic(io.stderr, "INVALID_ARGUMENT", "Unknown command; run looper --help");
  return CLI_EXIT_CODES.USAGE;
}

function isEntryPoint(): boolean {
  const arg = process.argv[1];
  if (arg === undefined) return false;
  try {
    return realpathSync.native(arg) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  void runCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      process.stderr.write(`${JSON.stringify({
        event: "cli.error",
        code: "INTERNAL",
        message: "CLI failed",
      })}\n`);
      process.exitCode = CLI_EXIT_CODES.INTERNAL;
    });
}
