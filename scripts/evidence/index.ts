// A value after `name:` looks like a secret only when it is long and/or mixes
// character classes (32-character random token: refused; a type name, a CSS
// custom property, a URL, a number, or an ordinary word: not refused).
function secretLike(v: string): boolean {
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-zA-Z0-9]/].filter(re => re.test(v)).length;
  return v.length >= 24 || (v.length >= 16 && classes >= 2) || (v.length >= 12 && classes >= 3);
}

// Common placeholders and technical examples in reports.
function benignPairValue(v: string): boolean {
  return /^--[\w-]+$/.test(v) || /^https?:\/\//i.test(v) || /^\d{1,8}$/.test(v)
    || /^(?:null|none|nil|undefined|true|false|masked|redacted|placeholder|example|todo|pending|unset|missing|empty|string|number|boolean|object|unknown|any|void)$/i.test(v)
    || /^(?:\*+|x+)$/i.test(v);
}

// Handoffs get their own larger limit than every other report field: a
// phase with several exports and deviations needs more than 2,000 bytes,
// while summaries, reasons and decisions stay at the tighter bound.
export const HANDOFF_LIMIT = 8192;
// Total bytes of dependency/last-phase handoffs returned by `next` at once.
export const HANDOFF_TOTAL_LIMIT = 16384;

// Reports are attestations by the parent, not shell commands or captured transcripts.
export function text(value: unknown, limit = 2000): string {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x08\x0b-\x1f\x7f]/.test(value)) {
    throw new Error(`Expected nonempty text of at most ${limit} bytes`);
  }
  const size = Buffer.byteLength(value);
  if (size > limit) {
    throw new Error(`Expected nonempty text of at most ${limit} bytes (got ${size} bytes)`);
  }
  // Refusals name the matched rule and never echo the matched value.
  const refuse = (rule: string): never => {
    throw new Error(`Refused credential-like report text (rule: ${rule}); remove credentials and private reasoning from the report`);
  };
  if (/-----BEGIN .*PRIVATE KEY/i.test(value)) refuse('private-key');
  if (/\b(?:sk-|gh[pousr]_)[\w-]{12,}/i.test(value)) refuse('known-key-prefix');
  if (/\beyJ[\w-]+\.[\w-]+\.[\w-]+/.test(value)) refuse('jwt');
  if (/\bbearer\s+\S+/i.test(value)) refuse('bearer-token');
  if (/<thinking>/i.test(value)) refuse('private-reasoning');
  for (const match of value.matchAll(/(password|api[_-]?key|token)\s*([:=])\s*([^\s]+)/gi)) {
    const v = (match[3] ?? '').replace(/^["'`([{<]+/, '').replace(/["'`)\]}>.,;:!?]+$/, '');
    if (!v || benignPairValue(v)) continue;
    // `=` binds the next token as the value, so a nontrivial bare assignment
    // is refused. A colon in prose or a type (`token: string`) is refused
    // only when the following token looks like a secret.
    if ((match[2] === '=' && v.length >= 4) || secretLike(v)) refuse('credential-pair');
  }
  return value.trim();
}

export function object(value: unknown, fields: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== fields.length || !fields.every(key => Object.hasOwn(value, key))) {
    throw new Error(`Expected exactly these fields: ${fields.join(', ')}`);
  }
  return value as Record<string, unknown>;
}

function ref(value: unknown, limit = 240): string {
  const result = text(value, limit);
  if (result.includes('\n')) throw new Error('Expected a single-line reference');
  return result;
}

export function adaptiveReview(value: unknown) {
  const input = object(value, ['v', 'verdict', 'checks', 'objectives', 'summary']);
  if (input.v !== 1) throw new Error('Unsupported adaptive review version');
  if (input.verdict !== 'pass' && input.verdict !== 'fail') throw new Error('Invalid verdict');
  if (!Array.isArray(input.checks) || !input.checks.length || input.checks.length > 32) throw new Error('Provide independent check results');
  const checks = input.checks.map(item => {
    const check = object(item, ['id', 'result', 'evidence']);
    if (check.result !== 'pass' && check.result !== 'fail' && check.result !== 'missing') throw new Error('Invalid check result');
    return { id: ref(check.id, 64), result: check.result, evidence: ref(check.evidence) };
  });
  if (new Set(checks.map(c => c.id)).size !== checks.length) throw new Error('Duplicate check');
  if (!Array.isArray(input.objectives) || !input.objectives.length || input.objectives.length > 16) throw new Error('Provide objective results');
  const objectives = input.objectives.map(item => {
    const objective = object(item, ['id', 'result', 'evidence']);
    if (objective.result !== 'met' && objective.result !== 'not-met' && objective.result !== 'unproven') throw new Error('Invalid objective result');
    return { id: ref(objective.id, 64), result: objective.result, evidence: ref(objective.evidence) };
  });
  if (new Set(objectives.map(c => c.id)).size !== objectives.length) throw new Error('Duplicate objective');
  if (input.verdict === 'pass' && (checks.some(c => c.result !== 'pass') || objectives.some(c => c.result !== 'met'))) {
    throw new Error('Unmet objectives or missing checks cannot pass');
  }
  return { v: 1 as const, verdict: input.verdict, checks, objectives, summary: text(input.summary) };
}

export type AdaptiveReview = ReturnType<typeof adaptiveReview>;

// Exact coverage against the frozen manifest check/objective ID sets.
export function coverage(report: AdaptiveReview, manifest: { objectives: { id: string }[]; checks: { id: string }[] }) {
  const exact = (got: string[], want: string[], label: string) => {
    const g = [...got].sort(), w = [...want].sort();
    if (g.length !== w.length || g.some((v, i) => v !== w[i])) throw new Error(`Review ${label} coverage must exactly match the manifest`);
  };
  exact(report.checks.map(c => c.id), manifest.checks.map(c => c.id), 'check');
  exact(report.objectives.map(c => c.id), manifest.objectives.map(c => c.id), 'objective');
  return report;
}

export function review(value: unknown) {
  const input = object(value, ['verdict', 'checks', 'summary']);
  if (input.verdict !== 'pass' && input.verdict !== 'fail') throw new Error('Invalid verdict');
  if (!Array.isArray(input.checks) || !input.checks.length || input.checks.length > 32) {
    throw new Error('Provide 1–32 independent check results');
  }
  const checks = input.checks.map(item => {
    const check = object(item, ['name', 'result']);
    if (check.result !== 'pass' && check.result !== 'fail' && check.result !== 'missing') throw new Error('Invalid check result');
    return { name: text(check.name, 240), result: check.result };
  });
  if (new Set(checks.map(c => c.name)).size !== checks.length) throw new Error('Duplicate check');
  if (input.verdict === 'pass' && checks.some(check => check.result !== 'pass')) {
    throw new Error('Missing or failed checks cannot pass');
  }
  return { verdict: input.verdict, checks, summary: text(input.summary) };
}
