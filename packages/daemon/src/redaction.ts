import {
  closeSync, constants, lstatSync, openSync, readSync, realpathSync,
} from "node:fs";
import { isAbsolute, join, parse } from "node:path";

export const REDACTED = "[REDACTED]";
export const DEFAULT_BOUNDED_TEXT_BYTES = 64 * 1024;
const MAX_AUTH_FILE_BYTES = 256 * 1024;
const MAX_CONFIGURED_SECRET_CHARS = 8192;
const PROVIDER_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

export interface RedactionOptions {
  /** Literal secret values that must never survive redaction. */
  readonly secrets?: readonly string[];
  readonly maxBytes?: number;
}

const PRIVATE_KEY_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PRIVATE_KEY_MARKER = /-----(?:BEGIN|END) [A-Z0-9 ]*PRIVATE KEY-----/g;
const URL_USERINFO = /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s/@]+)@/g;
const AUTHORIZATION_HEADER =
  /(\b(?:authorization|proxy-authorization)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n]+)/gi;
const JSON_SENSITIVE_VALUE =
  /((?:"|')(?:authorization|password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|credentials)(?:"|')\s*:\s*)(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\s,}\]]+)/gi;
const ASSIGNED_SENSITIVE_VALUE =
  /(\b[A-Za-z0-9_.-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|credentials)[A-Za-z0-9_.-]*\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"]+)/gi;
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const KNOWN_TOKEN =
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;
const QUERY_SECRET = /([?&](?:token|access_token|api_key|key|sig|signature|password)=)[^&#\s]+/gi;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateSecrets(secrets: unknown): string[] {
  if (secrets === undefined) return [];
  if (!Array.isArray(secrets)) throw new TypeError("Redaction secrets must be an array");
  const values: string[] = [];
  for (const secret of secrets) {
    if (typeof secret !== "string") throw new TypeError("Redaction secret must be a string");
    if (secret.length > 0 && !values.includes(secret)) values.push(secret);
  }
  return values.sort((a, b) => b.length - a.length);
}

function validateMaxBytes(value: unknown): number {
  if (value === undefined) return DEFAULT_BOUNDED_TEXT_BYTES;
  if (
    typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 ||
    value > 16 * 1024 * 1024
  ) {
    throw new RangeError("Invalid redaction byte limit");
  }
  return value;
}

/**
 * Removes known credentials, authorization values, private keys and token-like
 * literals from text before it is persisted or returned as an observation.
 */
export function redactText(input: string, options?: RedactionOptions): string {
  if (typeof input !== "string") throw new TypeError("Redaction input must be a string");
  const record = isRecord(options) ? options : {};
  for (const key of Object.keys(record)) {
    if (key !== "secrets" && key !== "maxBytes") {
      throw new TypeError("Unknown redaction option");
    }
  }
  if (options !== undefined && !isRecord(options)) {
    throw new TypeError("Invalid redaction options");
  }
  const secrets = validateSecrets(record.secrets);
  let text = input;
  for (const secret of secrets) {
    text = text.split(secret).join(REDACTED);
    // A check may echo a credential in JSON-escaped form; redact that
    // representation too so serialization cannot smuggle the literal out.
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (escaped.length > 0 && escaped !== secret) {
      text = text.split(escaped).join(REDACTED);
    }
  }
  return text
    .replace(PRIVATE_KEY_BLOCK, "[REDACTED PRIVATE KEY]")
    .replace(PRIVATE_KEY_MARKER, "[REDACTED PRIVATE KEY]")
    .replace(URL_USERINFO, `$1${REDACTED}@`)
    .replace(AUTHORIZATION_HEADER, `$1${REDACTED}`)
    .replace(JSON_SENSITIVE_VALUE, `$1"${REDACTED}"`)
    .replace(ASSIGNED_SENSITIVE_VALUE, `$1${REDACTED}`)
    .replace(AUTH_SCHEME, `$1 ${REDACTED}`)
    .replace(KNOWN_TOKEN, REDACTED)
    .replace(QUERY_SECRET, `$1${REDACTED}`);
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let used = 0;
  let result = "";
  for (const character of text) {
    const bytes = Buffer.byteLength(character, "utf8");
    if (used + bytes > maxBytes) break;
    used += bytes;
    result += character;
  }
  return result;
}

function credentialUnavailable(): Error {
  return new Error("Configured worker credentials are unavailable");
}

function ownedDirectoryOrNull(base: string, segment: string): string | null {
  const next = join(base, segment);
  const stats = lstatSync(next, { throwIfNoEntry: false });
  if (stats === undefined) return null;
  if (stats.isSymbolicLink() || !stats.isDirectory()) throw credentialUnavailable();
  let real: string;
  try {
    real = realpathSync.native(next);
  } catch {
    throw credentialUnavailable();
  }
  if (real !== next) throw credentialUnavailable();
  return real;
}

/**
 * Collects the literal configured worker credentials from the isolated
 * `<home>/worker/.looper/worker/auth.json` file for redaction only. The
 * values are never returned over the wire or persisted by callers; a
 * missing file yields no secrets, while a present-but-unsafe or invalid
 * file fails closed with a generic error that carries no credential.
 */
export function collectConfiguredSecrets(homeInput: string): readonly string[] {
  if (
    typeof homeInput !== "string" || homeInput.length === 0 || homeInput.length > 4096 ||
    !isAbsolute(homeInput) || CONTROL_CHARS.test(homeInput)
  ) {
    throw credentialUnavailable();
  }
  const homeStats = lstatSync(homeInput, { throwIfNoEntry: false });
  if (homeStats === undefined) return [];
  if (homeStats.isSymbolicLink() || !homeStats.isDirectory()) throw credentialUnavailable();
  let home: string;
  try {
    home = realpathSync.native(homeInput);
  } catch {
    throw credentialUnavailable();
  }
  if (home === parse(home).root) throw credentialUnavailable();
  let current = home;
  for (const segment of ["worker", ".looper", "worker"]) {
    const next = ownedDirectoryOrNull(current, segment);
    if (next === null) return [];
    current = next;
  }
  const authPath = join(current, "auth.json");
  const stats = lstatSync(authPath, { throwIfNoEntry: false });
  if (stats === undefined) return [];
  if (
    !stats.isFile() || stats.isSymbolicLink() || (stats.mode & 0o077) !== 0 ||
    stats.size > MAX_AUTH_FILE_BYTES
  ) {
    throw credentialUnavailable();
  }
  let realAuth: string;
  try {
    realAuth = realpathSync.native(authPath);
  } catch {
    throw credentialUnavailable();
  }
  if (realAuth !== authPath) throw credentialUnavailable();
  let fd: number;
  try {
    fd = openSync(authPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw credentialUnavailable();
  }
  let parsed: unknown;
  try {
    const buffer = Buffer.alloc(MAX_AUTH_FILE_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, buffer.length - size, null);
      if (count === 0) break;
      size += count;
    }
    if (size > MAX_AUTH_FILE_BYTES) throw credentialUnavailable();
    parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)),
    ) as unknown;
  } catch (error) {
    if (error instanceof Error && error.message === "Configured worker credentials are unavailable") {
      throw error;
    }
    throw credentialUnavailable();
  } finally {
    closeSync(fd);
  }
  if (!isRecord(parsed)) throw credentialUnavailable();
  const values: string[] = [];
  for (const [provider, credential] of Object.entries(parsed)) {
    if (!PROVIDER_TOKEN.test(provider)) throw credentialUnavailable();
    if (!isRecord(credential)) throw credentialUnavailable();
    for (const key of Object.keys(credential)) {
      if (key !== "type" && key !== "key") throw credentialUnavailable();
    }
    if (
      credential.type !== "api_key" || typeof credential.key !== "string" ||
      credential.key.length === 0 || credential.key.length > MAX_CONFIGURED_SECRET_CHARS ||
      Buffer.byteLength(credential.key, "utf8") > 32768 ||
      CONTROL_CHARS.test(credential.key) || credential.key.startsWith("!")
    ) {
      throw credentialUnavailable();
    }
    if (!values.includes(credential.key)) values.push(credential.key);
  }
  if (values.length > 64) throw credentialUnavailable();
  return Object.freeze(values);
}

/** Redacts text and caps its UTF-8 representation with an explicit marker. */
export function redactBoundedText(input: string, options?: RedactionOptions): string {
  const record = isRecord(options) ? options : {};
  const maxBytes = validateMaxBytes(record.maxBytes);
  const redacted = redactText(input, record);
  if (Buffer.byteLength(redacted, "utf8") <= maxBytes) return redacted;
  const marker = "\n[truncated]\n";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (maxBytes <= markerBytes) return truncateUtf8(marker, maxBytes);
  return truncateUtf8(redacted, maxBytes - markerBytes) + marker;
}
