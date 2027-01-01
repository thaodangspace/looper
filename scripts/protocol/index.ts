import { adaptiveReview, HANDOFF_LIMIT, object, review, text } from '../evidence/index.ts';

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

const ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
function id(input: unknown, max = 64) {
  const value = scalar(input, max);
  if (!ID.test(value)) throw new Error('Invalid identifier');
  return value;
}

function literalPath(input: unknown) {
  const name = scalar(input);
  if (/[\\*?\[\]{}]/.test(name) || name.split('/').some(p => ['', '.', '..', '.git'].includes(p.toLowerCase()))) {
    throw new Error('Use literal repository-relative file paths');
  }
  return name;
}

// Stable phase IDs: digits plus at most one short (1-2 letter) suffix, e.g.
// `0`, `2`, `2R`, `11b`. Canonical form drops leading zeros in the numeric
// part; identity and order compare the suffix case-insensitively.
export function parsePhaseId(value: string): { num: number; suffix: string; id: string } | undefined {
  const m = /^(\d{1,4})([A-Za-z]{0,2})$/.exec(value);
  if (!m) return undefined;
  const num = Number(m[1]);
  return { num, suffix: m[2], id: `${num}${m[2]}` };
}

export function comparePhaseIds(a: string, b: string): number {
  const pa = parsePhaseId(a);
  const pb = parsePhaseId(b);
  if (!pa || !pb) throw new Error(`Invalid phase id ${a} or ${b}`);
  if (pa.num !== pb.num) return pa.num - pb.num;
  const sa = pa.suffix.toLowerCase();
  const sb = pb.suffix.toLowerCase();
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

export function phaseIdList(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 100) throw new Error('Expected 1-100 phase ids');
  const ids = value.map(v => {
    const raw = scalar(v);
    const parsed = parsePhaseId(raw);
    if (!parsed) throw new Error(`Invalid phase id ${raw}`);
    return parsed.id;
  });
  for (let i = 1; i < ids.length; i++) {
    const cmp = comparePhaseIds(ids[i - 1], ids[i]);
    if (cmp === 0) throw new Error(`Duplicate phase id ${ids[i]}`);
    if (cmp > 0) throw new Error(`Phase order goes backward: ${ids[i - 1]} before ${ids[i]}`);
  }
  return ids;
}

// Phase kinds: `change` is the default commit flow; `evidence` proves
// something on an unchanged tree; `gate` waits for an explicit user decision.
export const PHASE_KINDS = ['change', 'evidence', 'gate'] as const;
export type PhaseKind = typeof PHASE_KINDS[number];

function kindList(value: unknown, count: number): PhaseKind[] {
  if (!Array.isArray(value) || value.length !== count) throw new Error('Phase kinds must match the phase count');
  return value.map(v => enumValue(v, PHASE_KINDS, 'phase kind') as PhaseKind);
}

function dependsList(value: unknown, count: number, ids: string[]): string[][] {
  if (!Array.isArray(value) || value.length !== count) throw new Error('Phase dependencies must match the phase count');
  return value.map((entry, i) => {
    if (!Array.isArray(entry) || entry.length > 100) throw new Error('Phase dependencies must be lists of phase ids');
    const deps = entry.map(v => {
      const raw = scalar(v);
      const parsed = parsePhaseId(raw);
      if (!parsed) throw new Error(`Invalid dependency phase id ${raw}`);
      return parsed.id;
    });
    if (new Set(deps.map(d => d.toLowerCase())).size !== deps.length) throw new Error('Duplicate dependency phase id');
    for (const dep of deps) {
      const at = ids.findIndex(id => id.toLowerCase() === dep.toLowerCase());
      if (at < 0) throw new Error(`Dependency on unknown phase ${dep}`);
      if (at >= i) throw new Error(`Dependency on later phase ${dep}: a phase may depend only on earlier phases`);
    }
    return deps;
  });
}

function changedList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 100) throw new Error('Invalid changed phase list');
  const changed = value.map(v => { const p = parsePhaseId(scalar(v)); if (!p) throw new Error(`Invalid phase id ${String(v)}`); return p.id; });
  if (new Set(changed.map(c => c.toLowerCase())).size !== changed.length) throw new Error('Duplicate changed phase id');
  return changed;
}

function digestList(value: unknown, count: number) {
  if (!Array.isArray(value) || value.length !== count) throw new Error('Section digests must match the phase count');
  return value.map(oid);
}

export function fileList(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 256) throw new Error('Expected 1–256 explicit file paths');
  const files = value.map(literalPath);
  if (new Set(files).size !== files.length) throw new Error('Duplicate path');
  return files.sort();
}

function pathList(value: unknown, allowEmpty = true) {
  if (!Array.isArray(value) || (!allowEmpty && !value.length) || value.length > 256) throw new Error('Expected literal file paths');
  const files = value.map(literalPath);
  if (new Set(files).size !== files.length) throw new Error('Duplicate path');
  return files.sort();
}

function enumValue(value: unknown, allowed: readonly string[], label: string): string {
  if (typeof value !== 'string' || !allowed.includes(value)) throw new Error(`Invalid ${label}`);
  return value;
}

function idList(value: unknown, max: number, nonempty = true) {
  if (!Array.isArray(value) || (nonempty && !value.length) || value.length > max) throw new Error('Expected identifiers');
  const ids = value.map(item => id(item));
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate identifier');
  return ids;
}

// --- looper-phase manifest (protocol v1) ---

export function manifest(value: unknown) {
  const m = object(value, ['version', 'files', 'objectives', 'checks', 'limits']);
  if (m.version !== 1) throw new Error('Unsupported looper-phase manifest version');
  const files = fileList(m.files);
  if (!Array.isArray(m.checks) || !m.checks.length || m.checks.length > 32) throw new Error('Manifest requires 1–32 checks');
  const checks = m.checks.map(item => {
    const c = object(item, ['id', 'kind', 'expect']);
    return { id: id(c.id), kind: enumValue(c.kind, ['test', 'negative', 'suite', 'integrated-review'], 'check kind'), expect: scalar(c.expect, 500) };
  });
  if (new Set(checks.map(c => c.id)).size !== checks.length) throw new Error('Duplicate check id in manifest');
  const checkIds = new Set(checks.map(c => c.id));
  if (!Array.isArray(m.objectives) || !m.objectives.length || m.objectives.length > 16) throw new Error('Manifest requires 1–16 objectives');
  const objectives = m.objectives.map(item => {
    const o = object(item, ['id', 'requirement', 'accept', 'checks']);
    const refs = idList(o.checks, 32);
    for (const ref of refs) if (!checkIds.has(ref)) throw new Error(`Objective references unknown check ${ref}`);
    return { id: id(o.id), requirement: scalar(o.requirement, 240), accept: scalar(o.accept, 500), checks: refs };
  });
  if (new Set(objectives.map(c => c.id)).size !== objectives.length) throw new Error('Duplicate objective id in manifest');
  const accounted = new Set(objectives.flatMap(o => o.checks));
  if (checks.some(c => !accounted.has(c.id))) throw new Error('Every manifest check must back an objective');
  const limits = object(m.limits, ['tasks', 'starts', 'adaptations']);
  const num = (v: unknown, hi: number, label: string) => {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > hi) throw new Error(`Invalid ${label} limit`);
    return v;
  };
  const lim = {
    tasks: num(limits.tasks, 24, 'tasks'),
    starts: num(limits.starts, 36, 'starts'),
    adaptations: num(limits.adaptations, 8, 'adaptations'),
  };
  if (!lim.tasks || !lim.starts || lim.starts > lim.tasks * 2) throw new Error('Manifest limits are unsatisfiable');
  return { version: 1 as const, files, objectives, checks, limits: lim };
}

export type Manifest = ReturnType<typeof manifest>;

export function manifestJson(raw: string): Manifest {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error('Malformed looper-phase manifest JSON'); }
  return manifest(parsed);
}

function taskDef(value: unknown) {
  const t = object(value, ['id', 'objectives', 'kind', 'outcome', 'paths', 'depends', 'finding']);
  return {
    id: id(t.id),
    objectives: idList(t.objectives, 16),
    kind: enumValue(t.kind, ['inspect', 'edit', 'test'], 'task kind'),
    outcome: scalar(t.outcome, 500),
    paths: pathList(t.paths),
    depends: idList(t.depends, 24, false),
    finding: t.finding === null ? null : id(t.finding),
  };
}

function findingDef(value: unknown) {
  const f = object(value, ['id', 'task', 'objectives', 'category', 'observation', 'evidence', 'paths', 'blocking']);
  if (typeof f.blocking !== 'boolean') throw new Error('Finding blocking must be boolean');
  return {
    id: id(f.id),
    task: f.task === null ? null : id(f.task),
    objectives: idList(f.objectives, 16),
    category: enumValue(f.category, ['defect', 'gap', 'constraint', 'uncertain-effect'], 'finding category'),
    observation: scalar(f.observation, 500),
    evidence: scalar(f.evidence, 240),
    paths: pathList(f.paths),
    blocking: f.blocking,
  };
}

function decisionDef(value: unknown) {
  const d = object(value, ['id', 'findings', 'disposition', 'justification', 'tasks', 'evidence']);
  const findings = idList(d.findings, 32, false);
  const tasks = idList(d.tasks, 24, false);
  if (!findings.length && !tasks.length) throw new Error('Decision must reference a finding or task');
  return {
    id: id(d.id), findings, disposition: enumValue(d.disposition, ['adapt', 'repair', 'pause', 'propose-revision', 'resolve'], 'disposition'),
    justification: scalar(d.justification, 500), tasks, evidence: scalar(d.evidence, 240),
  };
}

function phaseNum(value: unknown) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100) throw new Error('Invalid phase');
  return value;
}

function opFields(raw: Record<string, unknown>, keys: string[]) {
  const e = object(raw, ['type', 'v', ...keys]);
  if (e.v !== 1) throw new Error('Unsupported adaptive event version');
  return { phase: phaseNum(e.phase), claim: scalar(e.claim, 128), op: scalar(e.op, 128) };
}

// Validate ledger events on both ingress and replay. No result can supply a command.
export function event(raw: unknown) {
  if (!raw || typeof raw !== 'object' || !('type' in raw)) throw new Error('Invalid event');
  const fields = (...keys: string[]) => object(raw, ['type', ...keys]);
  const type = raw.type;
  switch (type) {
    case 'init': {
      if ('mode' in raw) {
        const base = ['root', 'branch', 'head', 'plan', 'spec', 'digest', 'count', 'mode', 'protocol', 'contract', 'manifests'];
        const ids = 'phaseIds' in raw || 'sectionDigests' in raw;
        const meta = 'kinds' in raw || 'dependsOn' in raw;
        const e = fields(...base, ...(ids ? ['phaseIds', 'sectionDigests'] : []), ...(meta ? ['kinds', 'dependsOn'] : []));
        if (typeof e.count !== 'number' || !Number.isInteger(e.count) || e.count < 1 || e.count > 100) throw new Error('Invalid phase count');
        if (e.mode !== 'adaptive' || e.protocol !== 1) throw new Error('Unsupported run mode or protocol version');
        if (!Array.isArray(e.manifests) || e.manifests.length !== e.count) throw new Error('Adaptive run requires one manifest per phase');
        if (ids && ('phaseIds' in e) !== ('sectionDigests' in e)) throw new Error('Phase ids and section digests must appear together');
        if (meta && ('kinds' in e) !== ('dependsOn' in e)) throw new Error('Phase kinds and dependencies must appear together');
        const manifests = e.manifests.map(manifest);
        const phaseIds = ids ? phaseIdList(e.phaseIds) : undefined;
        if (phaseIds && phaseIds.length !== e.count) throw new Error('Phase ids must match the phase count');
        const effectiveIds = phaseIds ?? Array.from({ length: e.count }, (_, i) => String(i + 1));
        const kinds = meta ? kindList(e.kinds, e.count) : Array.from({ length: e.count }, (): PhaseKind => 'change');
        const dependsOn = meta ? dependsList(e.dependsOn, e.count, effectiveIds) : Array.from({ length: e.count }, () => [] as string[]);
        return { type, root: scalar(e.root, 4096), branch: scalar(e.branch), head: oid(e.head),
          plan: scalar(e.plan, 4096), spec: e.spec === null ? null : scalar(e.spec, 4096), digest: oid(e.digest), count: e.count,
          mode: 'adaptive' as const, protocol: 1 as const,
          contract: (() => { const c = scalar(e.contract); if (!/^[0-9a-f]{64}$/.test(c)) throw new Error('Invalid contract identity'); return c; })(),
          manifests, kinds, dependsOn,
          ...(phaseIds ? { phaseIds, sectionDigests: digestList(e.sectionDigests, e.count) } : {}) } as const;
      }
      const ids = 'phaseIds' in raw || 'sectionDigests' in raw;
      const meta = 'kinds' in raw || 'dependsOn' in raw;
      const e = fields('root', 'branch', 'head', 'plan', 'spec', 'digest', 'count',
        ...(ids ? ['phaseIds', 'sectionDigests'] : []), ...(meta ? ['kinds', 'dependsOn'] : []));
      if (typeof e.count !== 'number' || !Number.isInteger(e.count) || e.count < 1 || e.count > 100) throw new Error('Invalid phase count');
      if (ids && ('phaseIds' in e) !== ('sectionDigests' in e)) throw new Error('Phase ids and section digests must appear together');
      if (meta && ('kinds' in e) !== ('dependsOn' in e)) throw new Error('Phase kinds and dependencies must appear together');
      const phaseIds = ids ? phaseIdList(e.phaseIds) : undefined;
      if (phaseIds && phaseIds.length !== e.count) throw new Error('Phase ids must match the phase count');
      const effectiveIds = phaseIds ?? Array.from({ length: e.count }, (_, i) => String(i + 1));
      const kinds = meta ? kindList(e.kinds, e.count) : Array.from({ length: e.count }, (): PhaseKind => 'change');
      const dependsOn = meta ? dependsList(e.dependsOn, e.count, effectiveIds) : Array.from({ length: e.count }, () => [] as string[]);
      return { type, root: scalar(e.root, 4096), branch: scalar(e.branch), head: oid(e.head),
        plan: scalar(e.plan, 4096), spec: e.spec === null ? null : scalar(e.spec, 4096), digest: oid(e.digest), count: e.count,
        kinds, dependsOn,
        ...(phaseIds ? { phaseIds, sectionDigests: digestList(e.sectionDigests, e.count) } : {}) } as const;
    }
    case 'claim': {
      if ('v' in raw) {
        const e = fields('v', 'scope', 'claim', 'baseTree');
        if (e.v !== 1) throw new Error('Unsupported adaptive event version');
        return { type, v: 1 as const, scope: fileList(e.scope), claim: scalar(e.claim, 128), baseTree: oid(e.baseTree) } as const;
      }
      // An empty scope is the evidence claim; the core refuses it for change phases.
      return { type, scope: pathList(fields('scope').scope) } as const;
    }
    case 'tasks-added': {
      const bind = opFields(raw, ['phase', 'claim', 'op', 'finding', 'tasks']);
      const e = raw as Record<string, unknown>;
      if (!Array.isArray(e.tasks) || !e.tasks.length || e.tasks.length > 24) throw new Error('Expected 1–24 tasks in batch');
      const tasks = e.tasks.map(taskDef);
      if (new Set(tasks.map(t => t.id)).size !== tasks.length) throw new Error('Duplicate task id in batch');
      return { type, v: 1 as const, ...bind, finding: e.finding === null ? null : id(e.finding), tasks } as const;
    }
    case 'task-started': {
      const bind = opFields(raw, ['phase', 'claim', 'op', 'task', 'tree']);
      const e = raw as Record<string, unknown>;
      return { type, v: 1 as const, ...bind, task: id(e.task), tree: oid(e.tree) } as const;
    }
    case 'task-checkpoint': {
      const bind = opFields(raw, ['phase', 'claim', 'op', 'task', 'outcome', 'result', 'tree', 'changed']);
      const e = raw as Record<string, unknown>;
      return { type, v: 1 as const, ...bind, task: id(e.task), outcome: enumValue(e.outcome, ['succeeded', 'failed', 'blocked'], 'checkpoint outcome'),
        result: scalar(e.result, 500), tree: oid(e.tree), changed: pathList(e.changed) } as const;
    }
    case 'finding-reported': {
      const bind = opFields(raw, ['phase', 'claim', 'op', 'finding']);
      return { type, v: 1 as const, ...bind, finding: findingDef((raw as Record<string, unknown>).finding) } as const;
    }
    case 'tasks-replaced': {
      const bind = opFields(raw, ['phase', 'claim', 'op', 'finding', 'supersede', 'tasks']);
      const e = raw as Record<string, unknown>;
      if (!Array.isArray(e.tasks) || !e.tasks.length || e.tasks.length > 24) throw new Error('Replacement batch must be nonempty');
      const tasks = e.tasks.map(taskDef);
      if (new Set(tasks.map(t => t.id)).size !== tasks.length) throw new Error('Duplicate task id in batch');
      return { type, v: 1 as const, ...bind, finding: id(e.finding), supersede: idList(e.supersede, 24), tasks } as const;
    }
    case 'decision': {
      const bind = opFields(raw, ['phase', 'claim', 'op', 'decision', 'tree']);
      const e = raw as Record<string, unknown>;
      return { type, v: 1 as const, ...bind, decision: decisionDef(e.decision), tree: oid(e.tree) } as const;
    }
    case 'submit': {
      const e = fields('worker', 'handoff', 'files', 'tree');
      // Evidence submissions carry no files; change phases are refused empty
      // files by the core (legacy) and by the Git candidate check (workflow).
      return { type, worker: scalar(e.worker, 128), handoff: text(e.handoff, HANDOFF_LIMIT), files: pathList(e.files), tree: oid(e.tree) } as const;
    }
    case 'review': {
      const e = fields('verifier', 'report');
      const isAdaptive = !!e.report && typeof e.report === 'object' && !Array.isArray(e.report) && 'v' in (e.report as object);
      return { type, verifier: scalar(e.verifier, 128), report: isAdaptive ? adaptiveReview(e.report) : review(e.report) } as const;
    }
    case 'seal': fields(); return { type } as const;
    case 'record': {
      if (!('kind' in raw)) return { type, head: oid(fields('head').head) } as const;
      if (raw.kind === 'gate') {
        const e = fields('head', 'kind', 'decision', 'approved', 'approvedBy');
        if (e.approved !== true) throw new Error('Gate record requires explicit user approval (approved: true); a denied gate never advances');
        return { type, head: oid(e.head), kind: 'gate' as const, decision: text(e.decision), approved: true as const, approvedBy: scalar(e.approvedBy, 240) } as const;
      }
      if (raw.kind === 'evidence') {
        const e = fields('head', 'kind');
        return { type, head: oid(e.head), kind: 'evidence' as const } as const;
      }
      throw new Error('Invalid record kind');
    }
    case 'retry': {
      if ('v' in raw) {
        const bind = opFields(raw, ['phase', 'claim', 'op', 'reason', 'carry', 'invalidate', 'tree', 'writer']);
        const e = raw as Record<string, unknown>;
        return { type, v: 1 as const, ...bind, reason: text(e.reason), carry: enumValue(e.carry, ['valid', 'none'], 'carry mode'),
          writer: scalar(e.writer, 128), invalidate: idList(e.invalidate, 24, false), tree: oid(e.tree) } as const;
      }
      return { type, reason: text(fields('reason').reason) } as const;
    }
    case 'extend': {
      const e = fields('added', 'reason', 'approvedBy');
      return { type, added: fileList(e.added), reason: text(e.reason),
        approvedBy: scalar(e.approvedBy, 240) } as const;
    }
    case 'amend': {
      const meta = 'kinds' in raw || 'dependsOn' in raw;
      if ('manifests' in raw) {
        const e = fields('reason', 'approvedBy', 'oldDigest', 'newDigest', 'plan', 'spec', 'count', 'phaseIds', 'sectionDigests', 'previousSectionDigests', 'changed', 'manifests', 'contract', ...(meta ? ['kinds', 'dependsOn'] : []));
        if (typeof e.count !== 'number' || !Number.isInteger(e.count) || e.count < 1 || e.count > 100) throw new Error('Invalid phase count');
        if (!Array.isArray(e.manifests) || e.manifests.length !== e.count) throw new Error('Adaptive amendment requires one manifest per phase');
        if (meta && ('kinds' in e) !== ('dependsOn' in e)) throw new Error('Phase kinds and dependencies must appear together');
        const amendIds = phaseIdList(e.phaseIds);
        const kinds = meta ? kindList(e.kinds, e.count) : Array.from({ length: e.count }, (): PhaseKind => 'change');
        const dependsOn = meta ? dependsList(e.dependsOn, e.count, amendIds) : Array.from({ length: e.count }, () => [] as string[]);
        return { type, reason: text(e.reason), approvedBy: scalar(e.approvedBy, 240), oldDigest: oid(e.oldDigest), newDigest: oid(e.newDigest),
          plan: scalar(e.plan, 4096), spec: e.spec === null ? null : scalar(e.spec, 4096), count: e.count,
          phaseIds: amendIds, sectionDigests: digestList(e.sectionDigests, e.count),
          previousSectionDigests: (() => { if (!Array.isArray(e.previousSectionDigests) || e.previousSectionDigests.length < 1 || e.previousSectionDigests.length > 100) throw new Error('Invalid previous section digests'); return e.previousSectionDigests.map(oid); })(),
          changed: changedList(e.changed),
          manifests: e.manifests.map(manifest), kinds, dependsOn,
          contract: (() => { const c = scalar(e.contract); if (!/^[0-9a-f]{64}$/.test(c)) throw new Error('Invalid contract identity'); return c; })() } as const;
      }
      const e = fields('reason', 'approvedBy', 'oldDigest', 'newDigest', 'plan', 'spec', 'count', 'phaseIds', 'sectionDigests', 'previousSectionDigests', 'changed', ...(meta ? ['kinds', 'dependsOn'] : []));
      if (typeof e.count !== 'number' || !Number.isInteger(e.count) || e.count < 1 || e.count > 100) throw new Error('Invalid phase count');
      if (!Array.isArray(e.previousSectionDigests) || e.previousSectionDigests.length < 1 || e.previousSectionDigests.length > 100) throw new Error('Invalid previous section digests');
      if (meta && ('kinds' in e) !== ('dependsOn' in e)) throw new Error('Phase kinds and dependencies must appear together');
      const amendIds = phaseIdList(e.phaseIds);
      const kinds = meta ? kindList(e.kinds, e.count) : Array.from({ length: e.count }, (): PhaseKind => 'change');
      const dependsOn = meta ? dependsList(e.dependsOn, e.count, amendIds) : Array.from({ length: e.count }, () => [] as string[]);
      return { type, reason: text(e.reason), approvedBy: scalar(e.approvedBy, 240), oldDigest: oid(e.oldDigest), newDigest: oid(e.newDigest),
        plan: scalar(e.plan, 4096), spec: e.spec === null ? null : scalar(e.spec, 4096), count: e.count,
        phaseIds: amendIds, sectionDigests: digestList(e.sectionDigests, e.count),
        previousSectionDigests: e.previousSectionDigests.map(oid), changed: changedList(e.changed), kinds, dependsOn } as const;
    }
    case 'abandon': return { type, reason: text(fields('reason').reason) } as const;
    default: throw new Error('Unknown event');
  }
}

export type Event = ReturnType<typeof event>;

// Canonical fingerprint of an operation-bearing event, excluding workflow-observed
// tree fields that may be recomputed differently on a lost-ack retry.
export function fingerprint(data: Event): string {
  const copy: Record<string, unknown> = { ...(data as unknown as Record<string, unknown>) };
  delete copy.tree;
  delete copy.changed;
  delete copy.baseTree;
  return JSON.stringify(copy);
}
