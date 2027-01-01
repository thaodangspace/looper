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
