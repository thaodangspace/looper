import { object, review, text } from '../evidence/index.ts';

function scalar(input: unknown, max = 500) {
  const value = text(input, max);
  if (input !== value || value.includes('\n')) throw new Error('Expected a single line without surrounding whitespace');
  return value;
}

function oid(input: unknown) {
  const value = scalar(input);
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)) throw new Error('Invalid content identity');
  return value;
}

export function fileList(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 256) throw new Error('Expected 1–256 explicit file paths');
  const files = value.map(item => {
    const name = scalar(item);
    if (/[\\*?\[\]{}]/.test(name) || name.split('/').some(p => ['', '.', '..', '.git'].includes(p.toLowerCase()))) {
      throw new Error('Use literal repository-relative file paths');
    }
    return name;
  });
  if (new Set(files).size !== files.length) throw new Error('Duplicate path');
  return files.sort();
}

// Validate ledger events on both ingress and replay. No result can supply a command.
export function event(raw: unknown) {
  if (!raw || typeof raw !== 'object' || !('type' in raw)) throw new Error('Invalid event');
  const fields = (...keys: string[]) => object(raw, ['type', ...keys]);
  const type = raw.type;
  switch (type) {
    case 'init': {
      const e = fields('root', 'branch', 'head', 'plan', 'spec', 'digest', 'count');
      if (typeof e.count !== 'number' || !Number.isInteger(e.count) || e.count < 1 || e.count > 100) throw new Error('Invalid phase count');
      return { type, root: scalar(e.root, 4096), branch: scalar(e.branch), head: oid(e.head),
        plan: scalar(e.plan, 4096), spec: e.spec === null ? null : scalar(e.spec, 4096), digest: oid(e.digest), count: e.count } as const;
    }
    case 'claim': return { type, scope: fileList(fields('scope').scope) } as const;
    case 'submit': {
      const e = fields('worker', 'handoff', 'files', 'tree');
      return { type, worker: scalar(e.worker, 128), handoff: text(e.handoff), files: fileList(e.files), tree: oid(e.tree) } as const;
    }
    case 'review': {
      const e = fields('verifier', 'report');
      return { type, verifier: scalar(e.verifier, 128), report: review(e.report) } as const;
    }
    case 'seal': fields(); return { type } as const;
    case 'record': return { type, head: oid(fields('head').head) } as const;
    case 'retry': case 'abandon': return { type, reason: text(fields('reason').reason) } as const;
    default: throw new Error('Unknown event');
  }
}

export type Event = ReturnType<typeof event>;
