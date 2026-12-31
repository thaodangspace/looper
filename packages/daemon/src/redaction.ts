export const REDACTED = "[REDACTED]";
export const DEFAULT_BOUNDED_TEXT_BYTES = 64 * 1024;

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
