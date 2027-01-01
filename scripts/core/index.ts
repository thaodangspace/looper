import { coverage, HANDOFF_TOTAL_LIMIT, type AdaptiveReview } from '../evidence/index.ts';
import { fingerprint, type Event, type Manifest, type PhaseKind } from '../protocol/index.ts';

export type { PhaseKind };
export { HANDOFF_TOTAL_LIMIT };

type Of<T> = Extract<Event, { type: T }>;
export type Entry = { ticket: string; date: string; data: Event };

export type TaskStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'blocked' | 'superseded' | 'interrupted';
export type TaskState = {
  id: string; objectives: string[]; kind: string; outcome: string; paths: string[];
  depends: string[]; finding: string | null; status: TaskStatus; starts: number;
  result?: string; tree?: string; changed?: string[];
};
export type FindingState = {
  id: string; task: string | null; objectives: string[]; category: string; observation: string;
  evidence: string; paths: string[]; blocking: boolean;
  status: 'open' | 'resolved'; resolvedBy?: string; resolvedTree?: string; adapted?: boolean;
};
export type DecisionState = {
  id: string; findings: string[]; disposition: string; justification: string;
  tasks: string[]; evidence: string; tree: string; actor: string;
};
export type RejectionState = { verifier: string; tree: string; summary: string };
export type ExtensionState = { phase: number; phaseId: string; added: string[]; reason: string; approvedBy: string };
export type Counters = { tasks: number; starts: number; adaptations: number; findings: number; decisions: number; taskEvents: number; taskBytes: number };

export type Run = {
  input: Of<'init'>;
  ticket: string;
  phase: number;
  attempt: number;
  head: string;
  stage: 'ready' | 'working' | 'verify' | 'approved' | 'committing' | 'blocked' | 'complete' | 'abandoned';
  scope?: string[];
  candidate?: Of<'submit'>;
  review?: Of<'review'>;
  feedback?: string;
  lastRejection?: RejectionState;
  commits: { phase: number; phaseId?: string; head: string; date: string; handoff: string; kind?: PhaseKind; decision?: string; approvedBy?: string; report?: string }[];
  extensions: ExtensionState[];
  // Adaptive (protocol v1) state; present for adaptive runs, carried for legacy.
  mode: 'legacy' | 'adaptive';
  claimId?: string;
  lastClaim?: string;
  tasks: TaskState[];
  findings: FindingState[];
  decisions: DecisionState[];
  counters: Counters;
  tree?: string;
  running?: string;
  paused?: boolean;
  writers: string[];
  ops: Record<string, OpRecord>;
};

export type OpRecord = {
  hash: string; ticket: string; prev?: string; type: string;
  task?: string; finding?: string; decision?: string;
  checkpoint?: { task: string; outcome: string; result: string; tree: string; changed: string[] };
};

const ZERO: Counters = { tasks: 0, starts: 0, adaptations: 0, findings: 0, decisions: 0, taskEvents: 0, taskBytes: 0 };
const TASK_EVENT_CAP = 256;
const TASK_BYTE_CAP = 256 * 1024;
const TASK_EVENT_RESERVE = 1;
const TASK_BYTE_RESERVE = 2048;
const FINDING_CAP = 32;
const DECISION_CAP = 32;

export function finished(run: Run) {
  return run.stage === 'complete' || run.stage === 'abandoned';
}

// Stable IDs come from the init/amend events; ledgers written before stable
// IDs carry only a count and derive `1..count`, replaying identically.
export function phaseIdsOf(run: Run): string[] {
  const ids = 'phaseIds' in run.input ? run.input.phaseIds : undefined;
  return ids ?? Array.from({ length: run.input.count }, (_, i) => String(i + 1));
}

export function currentPhaseId(run: Run): string {
  return phaseIdsOf(run)[run.phase - 1] ?? String(run.phase);
}

// Kinds and dependency handoffs are pinned on init/amend events; ledgers
// written before them derive the defaults (all `change`, no dependencies)
// and replay identically.
export function phaseKindsOf(run: Run): PhaseKind[] {
  const kinds = 'kinds' in run.input ? run.input.kinds : undefined;
  if (!kinds) return Array.from({ length: run.input.count }, (): PhaseKind => 'change');
  if (kinds.length !== run.input.count) throw new Error('Phase kinds do not match the phase count');
  return kinds;
}

export function dependsOnOf(run: Run): string[][] {
  const deps = 'dependsOn' in run.input ? run.input.dependsOn : undefined;
  if (!deps) return Array.from({ length: run.input.count }, () => [] as string[]);
  if (deps.length !== run.input.count) throw new Error('Phase dependencies do not match the phase count');
  return deps;
}

export function currentKind(run: Run): PhaseKind {
  return phaseKindsOf(run)[run.phase - 1] ?? 'change';
}

export type HandoffView = { phaseId: string; phase: number; head: string; date: string; handoff: string };

// Handoffs for the current phase: its declared dependencies first (in
// declared order), then the last completed phase. Inclusion stops at the
// total byte limit; omitted phases are named, never truncated silently.
export function handoffsFor(run: Run): { handoffs: HandoffView[]; omitted: string[]; totalBytes: number } {
  const wanted = [...(dependsOnOf(run)[run.phase - 1] ?? [])];
  const last = run.commits.at(-1);
  if (last) {
    const lastId = last.phaseId ?? String(last.phase);
    if (!wanted.some(id => id.toLowerCase() === lastId.toLowerCase())) wanted.push(lastId);
  }
  const byId = new Map(run.commits.map(c => [(c.phaseId ?? String(c.phase)).toLowerCase(), c]));
  const included: HandoffView[] = [];
  const omitted: string[] = [];
  let totalBytes = 0;
  for (const id of wanted) {
    const receipt = byId.get(id.toLowerCase());
    if (!receipt) { omitted.push(id); continue; }
    const bytes = Buffer.byteLength(receipt.handoff);
    if (totalBytes + bytes > HANDOFF_TOTAL_LIMIT) { omitted.push(receipt.phaseId ?? String(receipt.phase)); continue; }
    totalBytes += bytes;
    included.push({ phaseId: receipt.phaseId ?? String(receipt.phase), phase: receipt.phase, head: receipt.head, date: receipt.date, handoff: receipt.handoff });
  }
  included.sort((a, b) => a.phase - b.phase);
  return { handoffs: included, omitted, totalBytes };
}

function repair(run: Run, feedback: string): Run {
  return { ...run, stage: run.attempt >= 4 ? 'blocked' : 'ready', feedback, candidate: undefined, review: undefined, claimId: undefined, running: undefined };
}

function manifestsOf(run: Run): Manifest[] {
  if (run.mode !== 'adaptive') throw new Error('Adaptive mode required');
  if (!('manifests' in run.input)) throw new Error('Adaptive mode required');
  const manifests = run.input.manifests;
  if (!manifests) throw new Error('Adaptive mode required');
  return manifests;
}

function manifestOf(run: Run): Manifest {
  const m = manifestsOf(run)[run.phase - 1];
  if (!m) throw new Error('Missing phase manifest');
  return m;
}

export function blockedTasks(run: Run): TaskState[] {
  return run.tasks.filter(t => t.status === 'blocked');
}

export function openBlockers(run: Run): FindingState[] {
  return run.findings.filter(f => f.blocking && f.status === 'open');
}

export function isHeld(run: Run): boolean {
  // Effective blockers include stale resolutions: evidence recorded on an
  // older tree is unresolved on the current tree until renewed by decision.
  return !!run.paused || blockedTasks(run).length > 0 || effectiveBlockers(run).length > 0;
}

export function effectiveBlockers(run: Run): FindingState[] {
  const referenceTree = run.candidate?.tree ?? run.tree;
  return run.findings.filter(f => f.blocking && (f.status === 'open' ||
    (f.status === 'resolved' && referenceTree !== undefined && f.resolvedTree !== referenceTree)));
}

export function taskSummary(run: Run) {
  if (run.mode !== 'adaptive') return undefined;
  const m = manifestOf(run);
  const covered = (objective: string) => run.tasks.some(t => t.status === 'succeeded' && t.objectives.includes(objective));
  return {
    contract: (run.input as Of<'init'> & { contract?: string }).contract,
    claim: run.claimId,
    tree: run.tree,
    running: run.running,
    held: isHeld(run),
    counters: { ...run.counters },
    limits: { ...m.limits, claims: 4, findings: FINDING_CAP, decisions: DECISION_CAP, taskDefinitionsHard: 24, startsHard: 36, adaptationsHard: 8, taskEventsHard: TASK_EVENT_CAP, taskBytesHard: TASK_BYTE_CAP, taskEventReserve: TASK_EVENT_RESERVE, taskByteReserve: TASK_BYTE_RESERVE },
    remaining: {
      tasks: Math.max(0, m.limits.tasks - run.counters.tasks),
      starts: Math.max(0, m.limits.starts - run.counters.starts),
      adaptations: Math.max(0, m.limits.adaptations - run.counters.adaptations),
      claims: Math.max(0, 4 - run.attempt),
      findings: Math.max(0, FINDING_CAP - run.counters.findings),
      decisions: Math.max(0, DECISION_CAP - run.counters.decisions),
      taskEvents: Math.max(0, TASK_EVENT_CAP - run.counters.taskEvents),
      taskBytes: Math.max(0, TASK_BYTE_CAP - run.counters.taskBytes),
      writerTaskEvents: Math.max(0, TASK_EVENT_CAP - TASK_EVENT_RESERVE - run.counters.taskEvents),
      writerTaskBytes: Math.max(0, TASK_BYTE_CAP - TASK_BYTE_RESERVE - run.counters.taskBytes),
    },
    coverage: Object.fromEntries(m.objectives.map(o => [o.id, covered(o.id)])),
    tasks: run.tasks.map(t => ({ id: t.id, kind: t.kind, status: t.status, objectives: [...t.objectives], paths: [...t.paths], depends: [...t.depends], finding: t.finding, starts: t.starts, result: t.result ?? null, tree: t.tree ?? null, changed: [...(t.changed ?? [])] })),
    openFindings: run.findings.filter(f => f.status === 'open').map(f => ({ id: f.id, category: f.category, blocking: f.blocking, task: f.task, objectives: [...f.objectives] })),
    findings: run.findings.map(f => ({ id: f.id, status: f.status, category: f.category, blocking: f.blocking, task: f.task, objectives: [...f.objectives], resolvedTree: f.resolvedTree ?? null, adapted: !!f.adapted })),
    staleBlockers: effectiveBlockers(run).filter(f => f.status === 'resolved').map(f => f.id),
    blockers: effectiveBlockers(run).map(f => f.id),
    decisions: run.decisions.map(d => ({ id: d.id, disposition: d.disposition, actor: d.actor, findings: [...d.findings], tasks: [...d.tasks] })),
    lastRejection: run.lastRejection ? { ...run.lastRejection } : null,
  };
}

// Ordinary task events (writer operations, non-stop decisions and retries)
// may not enter the final-event/final-2048-byte reserve. Only a short parent
// stop reason (pause/propose-revision) may use it, up to the hard caps.
function spend(run: Run, data: Event, stopReason = false): Counters {
  const bytes = Buffer.byteLength(JSON.stringify(data));
  const events = run.counters.taskEvents + 1;
  const totalBytes = run.counters.taskBytes + bytes;
  const eventLimit = TASK_EVENT_CAP - (stopReason ? 0 : TASK_EVENT_RESERVE);
  const byteLimit = TASK_BYTE_CAP - (stopReason ? 0 : TASK_BYTE_RESERVE);
  if (events > eventLimit) throw new Error('Task event budget exhausted; stop and surface the counter');
  if (totalBytes > byteLimit) throw new Error('Task payload budget exhausted; stop and surface the counter');
  return { ...run.counters, taskEvents: events, taskBytes: totalBytes };
}

function recordOp(run: Run, entry: Entry, prevTicket?: string): Record<string, OpRecord> {
  const d = entry.data as unknown as Record<string, unknown>;
  if (typeof d.op !== 'string' || !d.op) return run.ops;
  const claim = typeof d.claim === 'string' && d.claim ? d.claim : 'parent';
  const key = `${claim}\u0000${d.op}`;
  const base: OpRecord = { hash: fingerprint(entry.data), ticket: entry.ticket, prev: prevTicket ?? run.ticket, type: entry.data.type };
  // Capture the committed operation's bounded outcome during replay so a
  // lost-acknowledgement duplicate returns this operation's own result,
  // even if the same task was later restarted and checkpointed again.
  switch (entry.data.type) {
    case 'task-checkpoint': {
      const c = entry.data;
      return { ...run.ops, [key]: { ...base, task: c.task, checkpoint: { task: c.task, outcome: c.outcome, result: c.result, tree: c.tree, changed: [...c.changed] } } };
    }
    case 'task-started': return { ...run.ops, [key]: { ...base, task: entry.data.task } };
    case 'finding-reported': return { ...run.ops, [key]: { ...base, finding: entry.data.finding.id } };
    case 'decision': return { ...run.ops, [key]: { ...base, decision: entry.data.decision.id } };
    default: return { ...run.ops, [key]: base };
  }
}

function taskById(run: Run, id: string): TaskState | undefined {
  return run.tasks.find(t => t.id === id);
}

export function dependentsOf(tasks: TaskState[], seeds: string[]): Set<string> {
  const result = new Set<string>();
  const queue = [...seeds];
  while (queue.length) {
    const cur = queue.pop()!;
    for (const t of tasks) {
      if (t.status !== 'superseded' && t.depends.includes(cur) && !result.has(t.id)) {
        result.add(t.id);
        queue.push(t.id);
      }
    }
  }
  return result;
}

type RawTask = Extract<Event, { type: 'tasks-added' }>['tasks'][number];

function validateBatch(run: Run, batch: RawTask[], usable: Set<string>) {
  const m = manifestOf(run);
  const objectiveIds = new Set(m.objectives.map(o => o.id));
  const earlier = new Set<string>();
  for (const def of batch) {
    if (run.tasks.some(t => t.id === def.id)) throw new Error(`Task ${def.id} already defined`);
    if (earlier.has(def.id)) throw new Error(`Duplicate task ${def.id} in batch`);
    for (const o of def.objectives) if (!objectiveIds.has(o)) throw new Error(`Task ${def.id} references unknown objective ${o}`);
    if (def.kind === 'edit') {
      if (!def.paths.length) throw new Error(`Edit task ${def.id} requires write paths`);
      for (const p of def.paths) if (!m.files.includes(p)) throw new Error(`Task ${def.id} path ${p} outside phase scope`);
    } else if (def.paths.length) {
      throw new Error(`Read-only task ${def.id} may not declare write paths`);
    }
    for (const dep of def.depends) {
      if (!usable.has(dep) && !earlier.has(dep)) throw new Error(`Task ${def.id} depends on unknown, later, or superseded task ${dep}`);
    }
    if (def.finding !== null && !run.findings.some(f => f.id === def.finding)) throw new Error(`Task ${def.id} references unknown finding ${def.finding}`);
    earlier.add(def.id);
  }
}

function freshTasks(batch: RawTask[]): TaskState[] {
  return batch.map(d => ({ ...d, objectives: [...d.objectives], paths: [...d.paths], depends: [...d.depends], status: 'pending' as TaskStatus, starts: 0 }));
}

function bindCheck(run: Run, data: { phase: number; claim: string }) {
  if (data.phase !== run.phase) throw new Error('Operation phase does not match the active phase');
  if (data.claim !== run.claimId) throw new Error('Operation claim does not match the active writer claim');
}

function adaptiveClaimCheck(run: Run, data: Extract<Event, { type: 'claim' }>) {
  if (!('v' in data)) return;
  const m = manifestOf(run);
  if (JSON.stringify(data.scope) !== JSON.stringify(m.files)) throw new Error('Adaptive claim scope must match the manifest files exactly');
  if (run.attempt >= 4) throw new Error('Writer claim budget exhausted');
  if (blockedTasks(run).length || run.paused) throw new Error('Resolve the hold before a fresh claim');
  if (effectiveBlockers(run).length) throw new Error('Resolve blocking findings before a fresh claim');
  if (run.tree !== undefined && data.baseTree !== run.tree) throw new Error('Workspace tree changed since the last accepted snapshot');
}

// Pure replay: time, identity, Git facts and harness reports come from the caller.
export function apply(prior: Run | undefined, entry: Entry): Run {
  const { ticket, date, data } = entry;
  if (data.type === 'init') {
    if (prior && !finished(prior)) throw new Error('Active run: use next or status');
    const adaptive = 'mode' in data;
    if (adaptive) {
      const initKinds = 'kinds' in data ? data.kinds : undefined;
      if (initKinds?.some(k => k !== 'change')) throw new Error('Adaptive phases must be change phases; evidence and gate kinds are legacy-only');
    }
    return {
      ticket, input: data, head: data.head, phase: 1, attempt: 0, stage: 'ready', commits: [], extensions: [],
      mode: adaptive ? 'adaptive' : 'legacy',
      tasks: [], findings: [], decisions: [], counters: { ...ZERO }, writers: [], ops: {},
    };
  }
  if (!prior || finished(prior)) throw new Error('No active run');
  const run = { ...prior, ticket };
  const adaptiveOnly: string[] = ['tasks-added', 'task-started', 'task-checkpoint', 'tasks-replaced', 'finding-reported', 'decision'];
  if (run.mode !== 'adaptive' && adaptiveOnly.includes(data.type)) throw new Error('Adaptive event in a legacy run');
  switch (data.type) {
    case 'claim': {
      if (run.stage !== 'ready') break;
      const claimKind = currentKind(run);
      if (claimKind === 'gate') throw new Error(`Gate phase ${currentPhaseId(run)} cannot be claimed; it waits for an explicit user decision (await-user)`);
      if (run.mode === 'adaptive' && claimKind !== 'change') throw new Error('Adaptive phases must be change phases; evidence and gate kinds are legacy-only');
      if (claimKind === 'evidence' && run.mode === 'legacy' && data.scope.length) throw new Error('Evidence phase claim must take no files; the tree must stay unchanged');
      if (claimKind === 'change' && run.mode === 'legacy' && !data.scope.length) throw new Error('Change phase claim requires at least one file');
      if (run.mode === 'adaptive') {
        if (!('v' in data)) throw new Error('Adaptive run requires a version 1 claim');
        adaptiveClaimCheck(run, data);
        const tasks = run.tasks.map(t => t.status === 'interrupted' ? { ...t, status: 'pending' as TaskStatus } : t);
        return { ...run, tasks, stage: 'working', attempt: run.attempt + 1, scope: data.scope,
          claimId: data.claim, lastClaim: data.claim, tree: data.baseTree, running: undefined, paused: false,
          ops: recordOp(run, entry, prior.ticket) };
      }
      if ('v' in data) throw new Error('Legacy run rejects an adaptive claim');
      if (run.scope && JSON.stringify(run.scope) !== JSON.stringify(data.scope)) throw new Error('Repair may not change scope');
      if (!run.scope) {
        const needed = (run.extensions ?? []).filter(e => e.phaseId === currentPhaseId(run)).flatMap(e => e.added);
        const missing = needed.filter(f => !data.scope.includes(f));
        if (missing.length) throw new Error(`Claim must include extended files: ${missing.join(', ')}`);
      }
      return { ...run, stage: 'working', attempt: run.attempt + 1, scope: data.scope };
    }
    case 'tasks-added': {
      if (run.stage !== 'working') break;
      bindCheck(run, data);
      if (isHeld(run)) throw new Error('Resolve the hold before adding tasks');
      const m = manifestOf(run);
      const usable = new Set(run.tasks.filter(t => t.status !== 'superseded').map(t => t.id));
      validateBatch(run, data.tasks, usable);
      const initial = run.tasks.length === 0;
      let adaptations = run.counters.adaptations;
      let findings = run.findings;
      if (!initial) {
        const used = run.findings.find(f => f.id === data.finding);
        if (!data.finding || !used) throw new Error('Post-initial batches require a finding observation');
        if (used.adapted) throw new Error(`Finding ${used.id} already used for an adaptation; report a new observation`);
        adaptations += 1;
        if (adaptations > m.limits.adaptations || adaptations > 8) throw new Error('Adaptation budget exhausted');
        findings = run.findings.map(f => f.id === used.id ? { ...f, adapted: true } : f);
      } else if (data.finding !== null && !run.findings.some(f => f.id === data.finding)) {
        throw new Error('Batch references unknown finding');
      }
      const total = run.counters.tasks + data.tasks.length;
      if (total > m.limits.tasks || total > 24) throw new Error('Task definition budget exhausted');
      const counters = { ...spend(run, data), tasks: total, adaptations };
      return { ...run, counters, findings, tasks: [...run.tasks, ...freshTasks(data.tasks)], ops: recordOp(run, entry, prior.ticket) };
    }
    case 'tasks-replaced': {
      if (run.stage !== 'working') break;
      bindCheck(run, data);
      if (run.running) throw new Error('Checkpoint the running task before replacing work');
      if (isHeld(run)) throw new Error('Resolve the hold before replacing tasks');
      const m = manifestOf(run);
      const usedFinding = run.findings.find(f => f.id === data.finding);
      if (!usedFinding) throw new Error('Replacement requires a finding observation');
      if (usedFinding.adapted) throw new Error(`Finding ${usedFinding.id} already used for an adaptation; report a new observation`);
      for (const id of data.supersede) {
        const t = taskById(run, id);
        if (!t) throw new Error(`Unknown task ${id}`);
        if (t.status !== 'pending' && t.status !== 'failed') throw new Error(`Cannot supersede ${t.status} task ${id}`);
      }
      const closure = dependentsOf(run.tasks, data.supersede);
      for (const dep of closure) if (!data.supersede.includes(dep)) throw new Error('Supersede unfinished dependents together with their prerequisites');
      const superseded = new Set(data.supersede);
      const usable = new Set(run.tasks.filter(t => t.status !== 'superseded' && !superseded.has(t.id)).map(t => t.id));
      validateBatch(run, data.tasks, usable);
      const lost = new Set(data.supersede.flatMap(id => taskById(run, id)!.objectives));
      const kept = new Set(run.tasks.filter(t => !superseded.has(t.id) && t.status !== 'superseded').flatMap(t => t.objectives));
      for (const t of data.tasks) for (const o of t.objectives) kept.add(o);
      for (const o of lost) if (!kept.has(o)) throw new Error('Replacement silently drops an objective obligation');
      const adaptations = run.counters.adaptations + 1;
      if (adaptations > m.limits.adaptations || adaptations > 8) throw new Error('Adaptation budget exhausted');
      const total = run.counters.tasks + data.tasks.length;
      if (total > m.limits.tasks || total > 24) throw new Error('Task definition budget exhausted');
      const counters = { ...spend(run, data), tasks: total, adaptations };
      const findings = run.findings.map(f => f.id === usedFinding.id ? { ...f, adapted: true } : f);
      const tasks = run.tasks.map(t => superseded.has(t.id) ? { ...t, status: 'superseded' as TaskStatus } : t);
      return { ...run, counters, findings, tasks: [...tasks, ...freshTasks(data.tasks)], ops: recordOp(run, entry, prior.ticket) };
    }
    case 'task-started': {
      if (run.stage !== 'working') break;
      bindCheck(run, data);
      if (isHeld(run)) throw new Error('Resolve the hold or blocking findings before starting tasks');
      if (run.running) throw new Error('Another task is already running');
      const m = manifestOf(run);
      const task = taskById(run, data.task);
      if (!task) throw new Error(`Unknown task ${data.task}`);
      if (task.status !== 'pending' && task.status !== 'failed') throw new Error(`Task ${data.task} is not startable from ${task.status}`);
      if (task.starts >= 2) throw new Error(`Task ${data.task} start budget exhausted`);
      if (run.counters.starts + 1 > m.limits.starts || run.counters.starts + 1 > 36) throw new Error('Task start budget exhausted');
      for (const dep of task.depends) if (taskById(run, dep)?.status !== 'succeeded') throw new Error(`Prerequisite ${dep} has not succeeded`);
      if (data.tree !== run.tree) throw new Error('Workspace changed since the last checkpoint; checkpoint or inspect before starting');
      const counters = { ...spend(run, data), starts: run.counters.starts + 1 };
      const tasks = run.tasks.map(t => t.id === task.id ? { ...t, status: 'running' as TaskStatus, starts: t.starts + 1 } : t);
      return { ...run, counters, tasks, running: task.id, ops: recordOp(run, entry, prior.ticket) };
    }
    case 'task-checkpoint': {
      if (run.stage !== 'working') break;
      bindCheck(run, data);
      const task = taskById(run, data.task);
      if (!task || run.running !== data.task) throw new Error('Only the running task may checkpoint');
      if (task.kind === 'edit') {
        for (const p of data.changed) if (!task.paths.includes(p)) throw new Error(`Checkpoint change ${p} outside task paths`);
      } else if (data.changed.length) {
        throw new Error('Read-only task checkpoint must have an empty delta');
      }
      const status: TaskStatus = data.outcome === 'succeeded' ? 'succeeded' : data.outcome === 'failed' ? 'failed' : 'blocked';
      const counters = spend(run, data);
      const tasks = run.tasks.map(t => t.id === task.id ? { ...t, status, result: data.result, tree: data.tree, changed: [...data.changed] } : t);
      return { ...run, counters, tasks, tree: data.tree, running: undefined, ops: recordOp(run, entry, prior.ticket) };
    }
    case 'finding-reported': {
      if (run.stage !== 'working') break;
      bindCheck(run, data);
      const m = manifestOf(run);
      if (run.findings.some(f => f.id === data.finding.id)) throw new Error(`Finding ${data.finding.id} already reported`);
      if (data.finding.task !== null && !taskById(run, data.finding.task)) throw new Error('Finding references unknown task');
      const objectiveIds = new Set(m.objectives.map(o => o.id));
      for (const o of data.finding.objectives) if (!objectiveIds.has(o)) throw new Error(`Finding references unknown objective ${o}`);
      if (run.counters.findings + 1 > FINDING_CAP) throw new Error('Finding budget exhausted');
      const counters = { ...spend(run, data), findings: run.counters.findings + 1 };
      const finding: FindingState = { ...data.finding, objectives: [...data.finding.objectives], paths: [...data.finding.paths], status: 'open', adapted: false };
      return { ...run, counters, findings: [...run.findings, finding], ops: recordOp(run, entry, prior.ticket) };
    }
    case 'decision': {
      if (!['working', 'verify', 'ready'].includes(run.stage)) break;
      if (data.phase !== run.phase) throw new Error('Decision phase does not match the active phase');
      const expectedClaim = run.stage === 'ready' ? run.lastClaim : run.claimId;
      if (data.claim !== expectedClaim) throw new Error('Decision claim does not fence the active attempt');
      if (run.decisions.some(d => d.id === data.decision.id)) throw new Error(`Decision ${data.decision.id} already recorded`);
      for (const fid of data.decision.findings) if (!run.findings.some(f => f.id === fid)) throw new Error(`Decision references unknown finding ${fid}`);
      for (const tid of data.decision.tasks) if (!taskById(run, tid)) throw new Error(`Decision references unknown task ${tid}`);
      if (run.counters.decisions + 1 > DECISION_CAP) throw new Error('Decision budget exhausted');
      const stopReason = data.decision.disposition === 'pause' || data.decision.disposition === 'propose-revision';
      const counters = { ...spend(run, data, stopReason), decisions: run.counters.decisions + 1 };
      const resolve = data.decision.disposition === 'resolve';
      const repairMove = resolve || data.decision.disposition === 'repair';
      const findings = run.findings.map(f => resolve && data.decision.findings.includes(f.id)
        ? { ...f, status: 'resolved' as const, resolvedBy: data.decision.id, resolvedTree: data.tree }
        : f);
      const referenceTree = run.candidate?.tree ?? data.tree;
      const remainingBlockers = findings.filter(f => f.blocking && (f.status === 'open' ||
        (f.status === 'resolved' && f.resolvedTree !== referenceTree)));
      const tasks = run.tasks.map(t => {
        if (!repairMove || !data.decision.tasks.includes(t.id) || (t.status !== 'blocked' && t.status !== 'interrupted')) return t;
        // A repair/resolve that leaves an associated blocking finding
        // unresolved must not silently clear the blocked hold: the task
        // stays blocked until a decision resolves it on the current tree.
        const associatedUnresolved = remainingBlockers.some(f => f.task === t.id || t.finding === f.id || data.decision.findings.includes(f.id));
        return associatedUnresolved ? t : { ...t, status: 'pending' as TaskStatus };
      });
      const paused = data.decision.disposition === 'pause' || data.decision.disposition === 'propose-revision' ? true
        : ((resolve || data.decision.disposition === 'repair') && !remainingBlockers.length ? false : run.paused);
      const decision: DecisionState = { ...data.decision, actor: 'parent', findings: [...data.decision.findings], tasks: [...data.decision.tasks], tree: data.tree };
      return { ...run, counters, tasks, findings, decisions: [...run.decisions, decision], paused, ops: recordOp(run, entry, prior.ticket) };
    }
    case 'extend': {
      if (run.mode === 'adaptive') throw new Error('Extend is refused in adaptive mode; the manifest fixes the scope - use amend to revise the manifest');
      if (currentKind(run) !== 'change') throw new Error(`Extend applies only to change phases; this ${currentKind(run)} phase has no file scope to widen`);
      if (!['ready', 'working'].includes(run.stage)) break;
      const overlap = run.scope ? data.added.filter(f => run.scope!.includes(f)) : [];
      if (overlap.length) throw new Error(`Extend may only add files; already in scope: ${overlap.join(', ')}`);
      const scope = run.scope ? [...run.scope, ...data.added].sort() : run.scope;
      if (scope && scope.length > 256) throw new Error('Extended scope exceeds 256 paths');
      const extension: ExtensionState = { phase: run.phase, phaseId: currentPhaseId(run), added: [...data.added], reason: data.reason, approvedBy: data.approvedBy };
      return { ...run, scope, candidate: undefined, review: undefined, extensions: [...(run.extensions ?? []), extension] };
    }
    case 'amend': {
      if (run.stage === 'committing' || run.stage === 'blocked') throw new Error(`Cannot amend while ${run.stage}`);
      if ((run.mode === 'adaptive') !== ('manifests' in data)) throw new Error('Amend cannot switch run mode');
      if (data.oldDigest !== run.input.digest) throw new Error('Amendment does not match the pinned digest; the pin changed since it was previewed');
      if (data.phaseIds.length !== data.count || data.sectionDigests.length !== data.count) throw new Error('Amendment phase identity does not match its count');
      const oldIds = phaseIdsOf(run);
      const oldDigests = ('sectionDigests' in run.input ? run.input.sectionDigests : undefined) ?? data.previousSectionDigests;
      if (!oldDigests || oldDigests.length !== run.input.count) throw new Error('Amendment cannot establish the previous phase sections');
      const completed = run.commits.length;
      for (let i = 0; i < completed; i++) {
        if (data.phaseIds[i] !== oldIds[i] || data.sectionDigests[i] !== oldDigests[i]) {
          throw new Error(`Completed phase ${oldIds[i]} is immutable and cannot be changed by amend`);
        }
      }
      if (data.count <= completed) throw new Error('Amendment leaves no pending phase to run');
      const amendKinds = 'kinds' in data ? data.kinds : undefined;
      if (amendKinds && (amendKinds.length !== data.count || !data.dependsOn || data.dependsOn.length !== data.count)) {
        throw new Error('Amendment kinds and dependencies do not match its count');
      }
      const input = { ...run.input, digest: data.newDigest, count: data.count, plan: data.plan, spec: data.spec,
        phaseIds: data.phaseIds, sectionDigests: data.sectionDigests,
        ...(amendKinds ? { kinds: amendKinds, dependsOn: data.dependsOn } : {}),
        ...('manifests' in data ? { manifests: data.manifests, contract: data.contract } : {}) } as Run['input'];
      const pointerId = data.phaseIds[completed];
      const currentId = oldIds[run.phase - 1];
      if (pointerId !== currentId) {
        if (run.attempt || run.extensions.length) throw new Error(`Cannot replace current phase ${currentId} after a claim or extension`);
        // A pending phase was inserted or removed at the pointer: the first
        // uncompleted phase is the new current one, with fresh per-phase
        // state. Receipts and completed phases are untouched.
        return { ...run, input, stage: 'ready', attempt: 0, extensions: [], scope: undefined, candidate: undefined, review: undefined,
          feedback: undefined, claimId: undefined, lastClaim: undefined, tasks: [], findings: [], decisions: [],
          counters: { ...ZERO }, tree: undefined, running: undefined, paused: false, writers: [],
          lastRejection: undefined, ops: {}, phase: completed + 1 };
      }
      // Section hashes alone cannot rule out changes to the spec or preamble.
      if (data.newDigest !== data.oldDigest || data.sectionDigests[completed] !== oldDigests[completed]) {
        const repaired = repair(run, data.reason);
        if ('manifests' in data && data.manifests) {
          return { ...repaired, input, scope: run.scope ? data.manifests[completed].files : undefined,
            tasks: [], findings: [], decisions: [], lastClaim: undefined,
            tree: undefined, paused: false, lastRejection: undefined };
        }
        // A kind flip of the current pending phase invalidates its claimed
        // scope (empty for evidence, files for change); attempts are kept.
        const newKinds = amendKinds ?? phaseKindsOf(run);
        if (newKinds[completed] !== phaseKindsOf(run)[run.phase - 1]) return { ...repaired, input, scope: undefined };
        return { ...repaired, input };
      }
      return { ...run, input };
    }
    case 'submit': {
      if (run.stage !== 'working') break;
      if (currentKind(run) === 'evidence') {
        if (data.files.length) throw new Error('Evidence phase submission must carry no files; the tree must stay unchanged');
      } else if (run.mode === 'legacy' && !data.files.length) {
        throw new Error('Change phase submission requires at least one changed file');
      }
      if (data.files.some(file => !run.scope?.includes(file))) throw new Error('File outside scope');
      if (run.mode === 'adaptive') {
        if (run.running) throw new Error('Checkpoint the running task before submitting');
        if (isHeld(run)) throw new Error('An unresolved hold blocks submission');
        const unresolved = run.tasks.filter(t => t.status !== 'succeeded' && t.status !== 'superseded');
        if (unresolved.length) throw new Error(`Unresolved tasks block submission: ${unresolved.map(t => t.id).join(', ')}`);
        if (data.tree !== run.tree) throw new Error('Candidate differs from the final checkpoint; checkpoint before submitting');
        const m = manifestOf(run);
        for (const o of m.objectives) {
          if (!run.tasks.some(t => t.status === 'succeeded' && t.objectives.includes(o.id))) throw new Error(`Objective ${o.id} has no successful task`);
        }
        if (effectiveBlockers(run).length) throw new Error('Blocking findings remain unresolved');
      }
      return { ...run, stage: 'verify', candidate: data,
        writers: data.worker ? [...new Set([...run.writers, data.worker])] : run.writers };
    }
    case 'review': {
      if (run.stage !== 'verify') break;
      if (run.candidate?.worker === data.verifier || run.writers.includes(data.verifier)) throw new Error('Use an independent verifier');
      if (run.mode === 'adaptive') {
        if (!('v' in data.report)) throw new Error('Adaptive run requires a version 1 review report');
        const m = manifestOf(run);
        coverage(data.report as AdaptiveReview, m);
        if (data.report.verdict === 'pass') {
          if (isHeld(run)) throw new Error('Resolve the hold before approving the candidate');
          if (effectiveBlockers(run).length) throw new Error('Blocking findings remain unresolved');
        }
      } else if ('v' in data.report) {
        throw new Error('Legacy run rejects an adaptive review report');
      }
      if (data.report.verdict === 'fail') {
        const lastRejection: RejectionState = run.candidate
          ? { verifier: data.verifier, tree: run.candidate.tree, summary: data.report.summary }
          : { verifier: data.verifier, tree: run.tree ?? '', summary: data.report.summary };
        if (run.mode === 'adaptive') {
          const tasks = run.tasks.map(t => t.status === 'succeeded' ? { ...t, status: 'pending' as TaskStatus } : t);
          return { ...repair(run, data.report.summary), tasks, lastRejection, ops: run.ops };
        }
        return { ...repair(run, data.report.summary), lastRejection, ops: run.ops };
      }
      return { ...run, stage: 'approved', review: data, lastRejection: undefined };
    }
    case 'retry': {
      if (run.mode === 'adaptive') {
        if (!('v' in data)) throw new Error('Adaptive run requires a version 1 retry');
        const ad = data as Extract<Event, { type: 'retry' }> & { phase: number; claim: string; carry: string; writer: string; invalidate: string[]; tree: string; reason: string };
        const readyRecovery = run.stage === 'ready';
        if (!readyRecovery && !['working', 'verify', 'approved'].includes(run.stage)) break;
        if (ad.phase !== run.phase) throw new Error('Retry phase does not match the active phase');
        if (readyRecovery) {
          // Explicit parent recovery after a repair left the phase in ready:
          // the parent inspected in-scope drift and establishes the current
          // tree as a new baseline under the previous claim. Never a first
          // claim (no previous claim), terminal or sealed stage reaches here.
          if (!run.lastClaim) throw new Error('Ready recovery retry requires a previous claim; use claim for the first writer');
          if (ad.claim !== run.lastClaim) throw new Error('Ready recovery retry claim does not match the previous writer claim');
          if (ad.carry !== 'none') throw new Error('Ready recovery retry requires carry none after inspecting the drift');
          if (!run.tree || ad.tree === run.tree) throw new Error('Ready recovery retry requires drift from the last accepted snapshot; use claim');
        } else if (ad.claim !== run.claimId) {
          throw new Error('Retry claim does not match the active writer claim');
        }
        for (const id of ad.invalidate) if (!taskById(run, id)) throw new Error(`Retry references unknown task ${id}`);
        const closure = dependentsOf(run.tasks, ad.invalidate);
        const invalidate = new Set([...ad.invalidate, ...closure]);
        const tasks = run.tasks.map(t => {
          // Blocked tasks are a parent-decision hold: retry never transitions
          // them, including carry none, explicit invalidation and dependents.
          if (t.status === 'superseded' || t.status === 'blocked') return t;
          if (t.id === run.running) return { ...t, status: (ad.carry === 'none' || invalidate.has(t.id) ? 'pending' : 'interrupted') as TaskStatus };
          if (t.status === 'succeeded' && (readyRecovery || ad.carry === 'none' || invalidate.has(t.id))) return { ...t, status: 'pending' as TaskStatus };
          if (t.status === 'interrupted' && invalidate.has(t.id)) return { ...t, status: 'pending' as TaskStatus };
          return t;
        });
        const counters = spend(run, data);
        const writers = [...new Set([...run.writers, ad.writer])];
        const repaired = repair({ ...run, tasks, tree: ad.tree, counters, writers }, ad.reason);
        return { ...repaired, ops: recordOp(run, entry, prior.ticket) };
      }
      if ('v' in data) throw new Error('Legacy run rejects an adaptive retry');
      if (!['working', 'verify', 'approved'].includes(run.stage)) break;
      return repair(run, data.reason);
    }
    case 'seal':
      if (run.stage !== 'approved') break;
      if (currentKind(run) !== 'change') throw new Error(`${currentKind(run)} phases do not seal or commit; record the receipt instead`);
      if (run.mode === 'adaptive' && isHeld(run)) throw new Error('Resolve the hold before sealing');
      return { ...run, stage: 'committing' };
    case 'record': {
      const recordKind = 'kind' in data ? data.kind : undefined;
      const done = run.phase === run.input.count;
      const advance = (receipt: Run['commits'][number]): Run => ({ input: run.input, ticket, stage: done ? 'complete' : 'ready', head: data.head,
        phase: done ? run.phase : run.phase + 1, attempt: 0, commits: [...run.commits, receipt], extensions: [],
        mode: run.mode, tasks: [], findings: [], decisions: [], counters: { ...ZERO }, writers: [], ops: {} });
      if (currentKind(run) === 'gate') {
        if (run.stage !== 'ready') break;
        if (recordKind !== 'gate' || !('approved' in data) || data.approved !== true) {
          throw new Error('Gate record requires explicit user approval (approved: true); a denied gate never advances');
        }
        if (data.head !== run.head) throw new Error('Gate receipt HEAD does not match the recorded HEAD');
        return advance({ phase: run.phase, phaseId: currentPhaseId(run), head: data.head, date,
          handoff: data.decision, kind: 'gate', decision: data.decision, approvedBy: data.approvedBy });
      }
      if (currentKind(run) === 'evidence') {
        if (run.stage !== 'approved' || !run.candidate) break;
        if (recordKind !== 'evidence') throw new Error('Evidence record requires an evidence receipt on the checked HEAD');
        if (data.head !== run.head) throw new Error('Evidence receipt HEAD does not match the checked HEAD; the HEAD chain would break');
        return advance({ phase: run.phase, phaseId: currentPhaseId(run), head: data.head, date,
          handoff: run.candidate.handoff, kind: 'evidence', report: run.review?.report.summary });
      }
      if (run.stage !== 'committing' || !run.candidate) break;
      if (recordKind !== undefined) throw new Error('Change phase record takes no kind; evidence and gate receipts belong to their phases');
      return advance({ phase: run.phase, phaseId: currentPhaseId(run), head: data.head, date, handoff: run.candidate.handoff });
    }
    case 'abandon': return { ...run, stage: 'abandoned', feedback: data.reason };
  }
  throw new Error(`Cannot ${data.type} while ${run.stage}`);
}
