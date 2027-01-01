// Reports are attestations by the parent, not shell commands or captured transcripts.
export function text(value: unknown, limit = 2000): string {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > limit || /[\x00-\x08\x0b-\x1f\x7f]/.test(value)) {
    throw new Error(`Expected nonempty text of at most ${limit} bytes`);
  }
  if (/-----BEGIN .*PRIVATE KEY|\b(?:sk-|gh[pousr]_)[\w-]{12,}|\bbearer\s+\S+|(?:password|api[_-]?key|token)\s*[:=]\s*\S+|<thinking>/i.test(value)) {
    throw new Error('Remove credentials and private reasoning from the report');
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
