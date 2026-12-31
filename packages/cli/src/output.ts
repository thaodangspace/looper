import type { DaemonStatus } from "@looper/protocol";

export const CLI_EXIT_CODES = {
  OK: 0,
  USAGE: 2,
  UNAVAILABLE: 10,
  INCOMPATIBLE: 11,
  DEADLINE: 12,
  REMOTE: 13,
  INTERNAL: 14,
} as const;

export type CliExitCode = (typeof CLI_EXIT_CODES)[keyof typeof CLI_EXIT_CODES];

export interface CliWriter {
  write(text: string): unknown;
}

export interface CliIO {
  readonly stdout: CliWriter;
  readonly stderr: CliWriter;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly userHome: string;
}

const MAX_DIAGNOSTIC_LENGTH = 512;

function sanitizeLine(value: string): string {
  return value.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, MAX_DIAGNOSTIC_LENGTH);
}

export function writeJsonResult(writer: CliWriter, value: unknown): void {
  writer.write(`${JSON.stringify(value)}\n`);
}

export function writeDiagnostic(writer: CliWriter, code: string, message: string): void {
  writer.write(`${JSON.stringify({
    event: "cli.error",
    code: sanitizeLine(code),
    message: sanitizeLine(message),
  })}\n`);
}

export function formatStatus(status: DaemonStatus): string {
  return [
    `version: ${sanitizeLine(status.version)}`,
    `instance: ${sanitizeLine(status.installation.instance)}`,
    `installation: ${sanitizeLine(status.installation.installationId)}`,
    `home: ${JSON.stringify(status.home)}`,
    `schema: ${status.schemaVersion}`,
    `recovery: ${sanitizeLine(status.recoveryStage)}`,
    `ready: ${status.ready}`,
    `revision: ${status.revision}`,
    `lastSequence: ${status.lastSequence}`,
  ].join("\n") + "\n";
}

export function renderMainHelp(): string {
  return `Looper CLI (M0 foundation)

Usage:
  looper --help
  looper daemon status [--json] [--instance stable|dev|test] [--home <path>]
  looper daemon run --foreground [--instance stable|dev|test] [--home <path>]

Commands:
  daemon status   Query the running daemon with the typed local client.
                  --json writes one JSON result to stdout; diagnostics go to stderr.
  daemon run      Run the separately built daemon executable in the foreground.
                  --foreground is required; no background service is installed.
                  SIGINT, SIGTERM and SIGHUP are forwarded to the daemon process.

Target resolution:
  Explicit --home wins over LOOPER_HOME, which wins over instance defaults
  (stable: ~/.looper, dev: ~/.looper-dev). An invalid LOOPER_HOME is ignored
  when --home is given. The test instance requires an explicit existing
  temporary --home directory. A bounded <home>/config.yaml installation_id
  pin, when present, supplies the expected handshake identity.

Exit codes for \`daemon status\`:
  0   success
  2   invalid arguments or target configuration
  10  daemon unavailable or disconnected
  11  incompatible protocol major or installation identity
  12  request deadline exceeded or unknown outcome
  13  remote error or invalid response
  14  internal CLI failure

Exit codes for \`daemon run --foreground\`:
  The daemon process exit code is returned:
  0   stopped cleanly
  2   invalid daemon arguments or configuration
  3   home is owned by another daemon
  4   unsafe home, permissions or socket path
  5   storage or schema failure
  6   daemon startup failure
  1   daemon terminated unexpectedly by signal
  14  launcher or manifest resolution failure
`;
}

export function renderDaemonHelp(): string {
  return `Looper daemon commands

Usage:
  looper daemon status [--json] [--instance stable|dev|test] [--home <path>]
  looper daemon run --foreground [--instance stable|dev|test] [--home <path>]

\`daemon status --json\` writes one JSON result to stdout and diagnostics to stderr.
Explicit --home overrides LOOPER_HOME, including an invalid inherited value.
A bounded <home>/config.yaml installation_id pin supplies the expected identity.
\`daemon run --foreground\` resolves the separately built daemon from the build
manifest and forwards SIGINT, SIGTERM and SIGHUP. No service is installed.

Exit codes for \`daemon status\`:
  0   success
  2   invalid arguments or target configuration
  10  daemon unavailable or disconnected
  11  incompatible protocol major or installation identity
  12  request deadline exceeded or unknown outcome
  13  remote error or invalid response
  14  internal CLI failure

Exit codes for \`daemon run --foreground\`:
  0   stopped cleanly
  1   daemon terminated unexpectedly by signal
  2   invalid daemon arguments or configuration
  3   home is owned by another daemon
  4   unsafe home, permissions or socket path
  5   storage or schema failure
  6   daemon startup failure
  14  launcher or manifest resolution failure
`;
}
