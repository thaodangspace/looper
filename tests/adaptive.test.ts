import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { apply, taskSummary } from '../scripts/core/index.ts';
import { phases } from '../scripts/plan/index.ts';
import { openLedger } from '../scripts/ledger/index.ts';

const cli = fileURLToPath(new URL('../scripts/cli/looper.ts', import.meta.url));

type Obj = { id: string; requirement: string; accept: string; checks: string[] };
type Chk = { id: string; kind: string; expect: string };
const manifest = (files: string[], objectives: Obj[], checks: Chk[], limits: object) => ({ version: 1, files, objectives, checks, limits });
const m1 = manifest(
  ['src.txt', 'notes.txt', 'new1.txt', 'draft1.txt'],
  [{ id: 'O1', requirement: 'FR1', accept: 'First objective holds.', checks: ['C1', 'C2'] },
   { id: 'O2', requirement: 'FR2', accept: 'Second objective holds.', checks: ['C3'] }],
  [{ id: 'C1', kind: 'test', expect: 'Focused pass.' }, { id: 'C2', kind: 'negative', expect: 'Negative control fails without fix.' }, { id: 'C3', kind: 'test', expect: 'Second pass.' }],
  { tasks: 10, starts: 14, adaptations: 3 });
const m2 = manifest(
  ['src.txt', 'notes.txt', 'new2.txt', 'draft2.txt'],
  [{ id: 'O3', requirement: 'FR3', accept: 'Integrated objective holds.', checks: ['C4', 'C5', 'C6'] }],
  [{ id: 'C4', kind: 'suite', expect: 'Full suite passes.' }, { id: 'C5', kind: 'integrated-review', expect: 'Integrated review passes.' }, { id: 'C6', kind: 'test', expect: 'Focused integrated pass.' }],
  { tasks: 6, starts: 8, adaptations: 2 });

function adaptivePlan(a: unknown = m1, b: unknown = m2) {
  return `# Adaptive sample
## Phase order
1 → 2
## Phase 1 — Build
Files: src.txt, notes.txt, new1.txt, draft1.txt
\`\`\`looper-phase
${JSON.stringify(a)}
\`\`\`
### Verification
Run focused checks.
## Phase 2 — Integrate
Files: src.txt, notes.txt, new2.txt, draft2.txt
\`\`\`looper-phase
${JSON.stringify(b)}
\`\`\`
### Verification
Run the suite and integrated review.
`;
}

const T = (id: string, objectives: string[], kind: string, paths: string[] = [], depends: string[] = [], finding: string | null = null) =>
  ({ id, objectives, kind, outcome: `${id} outcome`, paths, depends, finding });

const pass1 = (verifierChecks = ['C1', 'C2', 'C3']) => JSON.stringify({
  v: 1, verdict: 'pass',
  checks: verifierChecks.map(id => ({ id, result: 'pass', evidence: `${id} evidence` })),
  objectives: [{ id: 'O1', result: 'met', evidence: 'O1 evidence' }, { id: 'O2', result: 'met', evidence: 'O2 evidence' }],
  summary: 'Verified objectives',
});
const pass2 = () => JSON.stringify({
  v: 1, verdict: 'pass',
  checks: ['C4', 'C5', 'C6'].map(id => ({ id, result: 'pass', evidence: `${id} evidence` })),
  objectives: [{ id: 'O3', result: 'met', evidence: 'O3 evidence' }],
  summary: 'Integrated verified',
});

function sandbox(t: TestContext, planText: string = adaptivePlan()) {
  const cwd = mkdtempSync(join(tmpdir(), 'looper-adaptive-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { HOME: cwd, TMPDIR: tmpdir(), PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const write = (path: string, data: string) => writeFileSync(join(cwd, path), data);
  const call = (args: string[], input = '', failure?: RegExp): any => {
    const p = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8', input, timeout: 15000 });
    if (failure) {
      assert.equal(p.status, 1, p.stdout + p.stderr);
      assert.match(p.stderr, failure);
      return undefined;
    }
    assert.equal(p.status, 0, p.stderr);
    return JSON.parse(p.stdout);
  };
  git('init', '-q', '-b', 'main');
  write('plan.md', planText);
  write('spec.md', 'Approved adaptive spec');
  write('src.txt', 'src0');
  write('notes.txt', 'notes0');
  write('draft1.txt', 'draft1');
  write('draft2.txt', 'draft2');
  git('add', 'plan.md', 'spec.md', 'src.txt', 'notes.txt', 'draft1.txt', 'draft2.txt');
  git('commit', '-qm', 'start');
  const init = (adaptive = true) => call(adaptive ? ['init', '--adaptive', 'plan.md', 'spec.md'] : ['init', 'plan.md', 'spec.md']);
  return { cwd, git, write, call, init };
}

function writer(s: ReturnType<typeof sandbox>, ticket: string, claim: string) {
  const run = (command: string, op: string, body: unknown, failure?: RegExp) =>
    s.call([command, ticket, claim, op], JSON.stringify(body), failure);
  return {
    add: (op: string, tasks: unknown[], finding: unknown = null, failure?: RegExp) => run('task-add', op, { finding, tasks }, failure),
    start: (op: string, task: string, failure?: RegExp) => run('task-start', op, { task }, failure),
    checkpoint: (op: string, task: string, outcome: string, result: string, failure?: RegExp) => run('task-checkpoint', op, { task, outcome, result }, failure),
    replace: (op: string, finding: string, supersede: string[], tasks: unknown[], failure?: RegExp) => run('task-replace', op, { finding, supersede, tasks }, failure),
    finding: (op: string, body: unknown, failure?: RegExp) => run('finding', op, body, failure),
  };
}

function claimAdaptive(s: ReturnType<typeof sandbox>, ticket: string) {
  const claimed = s.call(['claim', ticket]);
  assert.equal(claimed.action, 'implement');
  assert.equal(claimed.mode, 'adaptive');
  const claim = claimed.adaptive.summary.claim as string;
  assert.ok(claim);
  return { claimed, claim };
}

test('lost acknowledgement for a checkpoint recovers without duplicate effects', t => {
  const s = sandbox(t);
  const started = s.init();
  assert.equal(started.mode, 'adaptive');
  assert.equal(started.protocol, 1);
  assert.match(started.contract, /^[0-9a-f]{64}$/);
  s.call(['claim', started.ticket, 'src.txt'], '', /match the manifest/);
  const { claim } = claimAdaptive(s, started.ticket);
  let ticket = s.call(['tasks', claim]).ticket;
  let w = writer(s, ticket, claim);
  ticket = w.add('op-add', [
    T('I1', ['O1'], 'inspect'),
    T('E1', ['O1', 'O2'], 'edit', ['src.txt'], ['I1']),
    T('T1', ['O2'], 'test', [], ['E1']),
  ]).ticket;
  w = writer(s, ticket, claim);
  w.start('op-early', 'E1', /Prerequisite/);
  assert.equal(s.call(['status']).ticket, ticket);
  ticket = w.start('op-start-i', 'I1').ticket;
  w = writer(s, ticket, claim);
  w.start('op-two', 'E1', /already running/);
  ticket = w.checkpoint('op-ck-i', 'I1', 'succeeded', 'inspected').ticket;
  w = writer(s, ticket, claim);
  ticket = w.start('op-start-e', 'E1').ticket;
  w = writer(s, ticket, claim);
  s.write('src.txt', 'src1');
  const beforeSubmitTicket = ticket;
  const first = w.checkpoint('op-ck-e', 'E1', 'succeeded', 'edited'); // acknowledgement "lost"
  const eventsAfterFirst = s.call(['status']).adaptive.summary.counters.taskEvents;
  const view = s.call(['tasks', claim]); // safe resume: reread current ticket
  assert.equal(view.ticket, first.ticket);
  w = writer(s, beforeSubmitTicket, claim);
  const retry = w.checkpoint('op-ck-e', 'E1', 'succeeded', 'edited');
  assert.equal(retry.duplicate, true);
  assert.equal(retry.operation.op, 'op-ck-e');
  assert.equal(retry.operation.type, 'task-checkpoint');
  assert.deepEqual(retry.checkpoint.changed, ['src.txt']);
  assert.equal(retry.checkpoint.result, 'edited');
  assert.equal(retry.ticket, view.ticket);
  const resumed = view.adaptive.summary.tasks.find((x: any) => x.id === 'E1');
  assert.equal(resumed.result, 'edited');
  assert.equal(resumed.tree, view.adaptive.summary.tree);
  assert.deepEqual(resumed.changed, ['src.txt']);
  assert.equal(s.call(['status']).adaptive.summary.counters.taskEvents, eventsAfterFirst);
  assert.equal(s.call(['status']).adaptive.summary.tasks.find((x: any) => x.id === 'E1').starts, 1);
  w.checkpoint('op-ck-e', 'E1', 'succeeded', 'changed payload', /different payload/);
  w.start('op-fresh', 'T1', /stale ticket/);
  ticket = view.ticket;
  w = writer(s, ticket, claim);
  s.call(['submit', ticket, 'worker-1'], 'done', /Unresolved/);
  ticket = w.start('op-start-t', 'T1').ticket;
  w = writer(s, ticket, claim);
  ticket = w.checkpoint('op-ck-t', 'T1', 'succeeded', 'tested').ticket;
  const submitted = s.call(['submit', ticket, 'worker-1'], 'Implemented objectives');
  assert.equal(submitted.action, 'verify');
  const approved = s.call(['review', submitted.ticket, 'verifier-1'], pass1());
  s.git('add', '--', 'src.txt');
  const sealed = s.call(['seal', approved.ticket]);
  s.git('commit', '-qm', 'phase 1');
  const second = s.call(['record', sealed.ticket]);
  assert.equal(second.phase, 2);
  assert.deepEqual(second.adaptive.summary.tasks, []);
  // Phase 2 completes adaptively.
  const p2 = claimAdaptive(s, second.ticket);
  let t2 = p2.claimed.ticket;
  let w2 = writer(s, t2, p2.claim);
  t2 = w2.add('p2-add', [
    T('E2', ['O3'], 'edit', ['src.txt', 'new2.txt']),
    T('D2', ['O3'], 'edit', ['draft2.txt'], ['E2']),
  ]).ticket;
  w2 = writer(s, t2, p2.claim);
  t2 = w2.start('p2-start-e', 'E2').ticket;
  s.write('src.txt', 'src2');
  s.write('new2.txt', 'new2');
  t2 = writer(s, t2, p2.claim).checkpoint('p2-ck-e', 'E2', 'succeeded', 'edited').ticket;
  t2 = writer(s, t2, p2.claim).start('p2-start-d', 'D2').ticket;
  rmSync(join(s.cwd, 'draft2.txt'));
  t2 = writer(s, t2, p2.claim).checkpoint('p2-ck-d', 'D2', 'succeeded', 'deleted').ticket;
  const sub2 = s.call(['submit', t2, 'worker-2'], 'Integrated');
  assert.deepEqual(sub2.candidate.files, ['draft2.txt', 'new2.txt', 'src.txt']);
  const app2 = s.call(['review', sub2.ticket, 'verifier-2'], pass2());
  s.git('add', '--', 'draft2.txt', 'new2.txt', 'src.txt');
  const seal2 = s.call(['seal', app2.ticket]);
  s.git('commit', '-qm', 'phase 2');
  assert.equal(s.call(['record', seal2.ticket]).action, 'complete');
  assert.equal(s.git('status', '--porcelain'), '');
  assert.equal(existsSync(join(s.cwd, 'draft2.txt')), false);
});

test('manifest strictness, explicit selection, and legacy fallback rejection', t => {
  assert.throws(() => phases('# X\n## Phase 1 — A\n```looper-phase\n{bad\n```\nVerification: x\n'), /Malformed/);
  assert.equal(phases(adaptivePlan(m1, m2)).length, 2);
  const dup = adaptivePlan(m1, m2).replace('### Verification\nRun focused checks.', '```looper-phase\n' + JSON.stringify(m1) + '\n```\n### Verification\nRun focused checks.');
  assert.throws(() => phases(dup), /Exactly one/);

  const missing = sandbox(t, adaptivePlan(m1, m2).replace('```looper-phase\n' + JSON.stringify(m2) + '\n```\n', ''));
  missing.call(['init', '--adaptive', 'plan.md', 'spec.md'], '', /exactly one looper-phase/);

  const legacySilent = sandbox(t);
  legacySilent.call(['init', 'plan.md', 'spec.md'], '', /silent fallback/);

  const noSuite = manifest(m2.files, m2.objectives, m2.checks.map(c => c.id === 'C5' ? { ...c, kind: 'test' } : c), m2.limits);
  const badLast = sandbox(t, adaptivePlan(m1, noSuite));
  badLast.call(['init', '--adaptive', 'plan.md', 'spec.md'], '', /suite and integrated-review/);

  const badRef = manifest(m1.files, [{ ...m1.objectives[0], checks: ['CX'] }, m1.objectives[1]], m1.checks, m1.limits);
  const badPlan = sandbox(t, adaptivePlan(badRef, m2));
  badPlan.call(['init', '--adaptive', 'plan.md', 'spec.md'], '', /unknown check/);

  const version2 = { ...m1, version: 2 };
  const v2 = sandbox(t, adaptivePlan(version2, m2));
  v2.call(['init', '--adaptive', 'plan.md', 'spec.md'], '', /version/);
});

test('legacy plans still work and reject task commands', t => {
  const legacy = `# Legacy
## Phase 1 — One
Files: src.txt
Verification: run checks
`;
  const s = sandbox(t, legacy);
  const started = s.init(false);
  assert.equal(started.mode, 'legacy');
  const claimed = s.call(['claim', started.ticket, 'src.txt']);
  assert.equal(claimed.action, 'implement');
  s.call(['task-add', claimed.ticket, 'any', 'op'], JSON.stringify({ finding: null, tasks: [] }), /Adaptive mode required/);
  s.write('src.txt', 'legacy edit');
  const submitted = s.call(['submit', claimed.ticket, 'w1'], 'done');
  const approved = s.call(['review', submitted.ticket, 'v1'], JSON.stringify({
    verdict: 'pass', checks: [{ name: 'fixture', result: 'pass' }], summary: 'ok',
  }));
  assert.equal(approved.action, 'seal');
});

test('task graph guards are atomic and checkpoints reject drift', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  let w = writer(s, ticket, claim);
  // Forward dependency inside the batch rejects the whole batch.
  w.add('bad-batch', [T('A1', ['O1'], 'inspect', [], ['A2']), T('A2', ['O1'], 'inspect')], null, /unknown, later, or superseded/);
  assert.equal(s.call(['status']).ticket, ticket);
  assert.equal(s.call(['status']).adaptive.summary.counters.tasks, 0);
  w.add('bad-obj', [T('A1', ['OX'], 'inspect')], null, /unknown objective/);
  w.add('bad-paths', [T('A1', ['O1'], 'inspect', ['src.txt'])], null, /may not declare write paths/);
  w.add('bad-scope', [T('A1', ['O1'], 'edit', ['other.txt'])], null, /outside phase scope/);
  ticket = w.add('op-add', [
    T('I1', ['O1'], 'inspect'),
    T('E1', ['O1'], 'edit', ['src.txt'], ['I1']),
    T('E2', ['O2'], 'edit', ['notes.txt'], ['E1']),
    T('X1', ['O2'], 'test', [], ['E2']),
  ]).ticket;
  w = writer(s, ticket, claim);
  ticket = w.start('s-i', 'I1').ticket;
  s.write('src.txt', 'drift during inspect');
  writer(s, ticket, claim).checkpoint('c-i', 'I1', 'succeeded', 'x', /Read-only|empty delta/);
  s.write('src.txt', 'src0');
  ticket = writer(s, ticket, claim).checkpoint('c-i', 'I1', 'succeeded', 'inspected').ticket;
  ticket = writer(s, ticket, claim).start('s-e1', 'E1').ticket;
  s.write('src.txt', 'src-ok');
  s.write('notes.txt', 'escape');
  writer(s, ticket, claim).checkpoint('c-e1', 'E1', 'succeeded', 'x', /outside task paths/);
  s.write('notes.txt', 'notes0');
  s.write('new1.txt', 'not in task');
  writer(s, ticket, claim).checkpoint('c-e1', 'E1', 'succeeded', 'x', /outside task paths/);
  rmSync(join(s.cwd, 'new1.txt'));
  ticket = writer(s, ticket, claim).checkpoint('c-e1', 'E1', 'succeeded', 'edited').ticket;
  s.write('notes.txt', 'external drift');
  writer(s, ticket, claim).start('s-e2', 'E2', /changed since/);
  s.write('notes.txt', 'notes0');
  ticket = writer(s, ticket, claim).start('s-e2', 'E2').ticket;
  s.write('notes.txt', 'notes1');
  ticket = writer(s, ticket, claim).checkpoint('c-e2', 'E2', 'succeeded', 'edited').ticket;
  // Real index untouched by snapshots.
  assert.equal(s.git('diff', '--cached', '--name-only'), '');
  ticket = writer(s, ticket, claim).start('s-x', 'X1').ticket;
  s.write('src.txt', 'staged drift');
  s.git('add', 'src.txt');
  writer(s, ticket, claim).checkpoint('c-x', 'X1', 'succeeded', 'x', /Unexpected staged/);
  s.git('restore', '--staged', 'src.txt');
  s.write('src.txt', 'src-ok');
  ticket = writer(s, ticket, claim).checkpoint('c-x', 'X1', 'succeeded', 'tested').ticket;
  const submitted = s.call(['submit', ticket, 'worker'], 'done');
  assert.equal(submitted.action, 'verify');
});

test('replacement is atomic, retains coverage, and supersedes dependents together', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claim).add('op-add', [
    T('I1', ['O1'], 'inspect'),
    T('E1', ['O1'], 'edit', ['src.txt'], ['I1']),
    T('T1', ['O1', 'O2'], 'test', [], ['E1']),
    T('E2', ['O2'], 'edit', ['notes.txt'], ['E1']),
  ]).ticket;
  ticket = writer(s, ticket, claim).start('s-i', 'I1').ticket;
  ticket = writer(s, ticket, claim).checkpoint('c-i', 'I1', 'succeeded', 'ok').ticket;
  ticket = writer(s, ticket, claim).start('s-e', 'E1').ticket;
  s.write('src.txt', 'collision');
  ticket = writer(s, ticket, claim).checkpoint('c-e', 'E1', 'failed', 'collision').ticket;
  ticket = writer(s, ticket, claim).finding('op-f1', {
    id: 'F1', task: 'E1', objectives: ['O1'], category: 'defect', observation: 'distinct updates collide',
    evidence: 'src.txt:1', paths: ['src.txt'], blocking: false,
  }).ticket;
  const before = s.call(['status']).ticket;
  writer(s, ticket, claim).replace('r-bad', 'F1', ['E1'], [T('E3', ['O1'], 'edit', ['src.txt'], ['I1'], 'F1')], /together/);
  writer(s, ticket, claim).replace('r-bad2', 'F1', ['E1', 'T1', 'E2'], [T('E3', ['O1'], 'edit', ['other.txt'], ['I1'], 'F1')], /outside phase scope/);
  writer(s, ticket, claim).replace('r-bad3', 'F1', ['E1', 'T1', 'E2'], [], /nonempty/);
  assert.equal(s.call(['status']).ticket, before);
  ticket = writer(s, ticket, claim).replace('r-good', 'F1', ['E1', 'T1', 'E2'], [
    T('E3', ['O1'], 'edit', ['src.txt'], ['I1'], 'F1'),
    T('T2', ['O1', 'O2'], 'test', [], ['E3'], 'F1'),
  ]).ticket;
  const summary = s.call(['tasks', claim]).adaptive.summary;
  assert.equal(summary.counters.adaptations, 1);
  assert.equal(summary.tasks.find((x: any) => x.id === 'E1').status, 'superseded');
  ticket = writer(s, ticket, claim).start('s-e3', 'E3').ticket;
  s.write('src.txt', 'fixed');
  ticket = writer(s, ticket, claim).checkpoint('c-e3', 'E3', 'succeeded', 'fixed').ticket;
  ticket = writer(s, ticket, claim).start('s-t2', 'T2').ticket;
  ticket = writer(s, ticket, claim).checkpoint('c-t2', 'T2', 'succeeded', 'tested').ticket;
  const submitted = s.call(['submit', ticket, 'worker'], 'replaced and verified');
  assert.equal(submitted.action, 'verify');
});

test('hold, parent decision resolution, and stale resolution evidence', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claim).add('op-add', [
    T('I1', ['O1'], 'inspect'),
    T('E1', ['O1', 'O2'], 'edit', ['src.txt'], ['I1']),
  ]).ticket;
  ticket = writer(s, ticket, claim).start('s-i', 'I1').ticket;
  ticket = writer(s, ticket, claim).checkpoint('c-i', 'I1', 'succeeded', 'ok').ticket;
  ticket = writer(s, ticket, claim).start('s-e', 'E1').ticket;
  ticket = writer(s, ticket, claim).finding('op-f', {
    id: 'F1', task: 'E1', objectives: ['O1'], category: 'uncertain-effect', observation: 'effect uncertain',
    evidence: 'src.txt:1', paths: ['src.txt'], blocking: true,
  }).ticket;
  s.write('src.txt', 'tentative');
  ticket = writer(s, ticket, claim).checkpoint('c-e-block', 'E1', 'blocked', 'needs decision').ticket;
  const held = s.call(['next']);
  assert.equal(held.action, 'hold');
  writer(s, held.ticket, claim).start('s-again', 'E1', /hold/);
  const decided = s.call(['decision', held.ticket, 'dec-1'], JSON.stringify({
    id: 'D1', findings: ['F1'], disposition: 'resolve', justification: 'Inspected the tentative diff; safe to continue.',
    tasks: ['E1'], evidence: 'inspected diff src.txt',
  }));
  assert.equal(decided.action, 'await-worker');
  ticket = decided.ticket;
  ticket = writer(s, ticket, claim).start('s-e2', 'E1').ticket;
  s.write('src.txt', 'final');
  ticket = writer(s, ticket, claim).checkpoint('c-e2', 'E1', 'succeeded', 'final').ticket;
  const staleView = s.call(['tasks', claim]).adaptive.summary;
  assert.deepEqual(staleView.blockers, ['F1']);
  assert.deepEqual(staleView.staleBlockers, ['F1']);
  const staleFinding = staleView.findings.find((x: any) => x.id === 'F1');
  assert.equal(staleFinding.status, 'resolved');
  assert.ok(staleFinding.resolvedTree);
  assert.notEqual(staleFinding.resolvedTree, staleView.tree);
  s.call(['submit', ticket, 'worker'], 'done', /stale|Blocking|unresolved/);
  const decided2 = s.call(['decision', ticket, 'dec-2'], JSON.stringify({
    id: 'D2', findings: ['F1'], disposition: 'resolve', justification: 'New evidence on the final tree.',
    tasks: [], evidence: 'final tree inspected',
  }));
  const submitted = s.call(['submit', decided2.ticket, 'worker'], 'done');
  assert.equal(submitted.action, 'verify');
  const status = s.call(['status']);
  assert.equal(status.adaptive.summary.counters.decisions, 2);
  assert.equal(status.adaptive.summary.counters.findings, 1);
});

test('parent retry carries valid progress, fences stale writers, and rejects uncovered drift', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claim).add('op-add', [
    T('I1', ['O1'], 'inspect'),
    T('E1', ['O1'], 'edit', ['src.txt'], ['I1']),
    T('E2', ['O2'], 'edit', ['notes.txt'], ['E1']),
    T('T1', ['O2'], 'test', [], ['E2']),
  ]).ticket;
  ticket = writer(s, ticket, claim).start('s-i', 'I1').ticket;
  ticket = writer(s, ticket, claim).checkpoint('c-i', 'I1', 'succeeded', 'ok').ticket;
  ticket = writer(s, ticket, claim).start('s-e1', 'E1').ticket;
  s.write('src.txt', 'carried');
  ticket = writer(s, ticket, claim).checkpoint('c-e1', 'E1', 'succeeded', 'carried work').ticket;
  ticket = writer(s, ticket, claim).start('s-e2', 'E2').ticket;
  s.write('notes.txt', 'partial notes');
  const retryBody = (invalidate: string[], op = 'retry-1') => JSON.stringify({ op, claim, writer: 'writer-A', reason: 'writer lost', carry: 'valid', invalidate });
  s.call(['retry', ticket], retryBody([]), /not covered/);
  assert.equal(s.call(['status']).ticket, ticket);
  const retried = s.call(['retry', ticket], retryBody(['E2']));
  assert.equal(retried.action, 'claim');
  // Lost-ack retry of the parent operation is an exact duplicate.
  const dupe = s.call(['retry', ticket], retryBody(['E2']));
  assert.equal(dupe.ticket, retried.ticket);
  s.call(['tasks', claim], '', /active writer claim/);
  const fresh = claimAdaptive(s, retried.ticket);
  assert.notEqual(fresh.claim, claim);
  const summary = s.call(['tasks', fresh.claim]).adaptive.summary;
  assert.equal(summary.tasks.find((x: any) => x.id === 'E1').status, 'succeeded');
  assert.equal(summary.tasks.find((x: any) => x.id === 'E2').status, 'pending');
  assert.equal(summary.tasks.find((x: any) => x.id === 'E2').starts, 1);
  writer(s, fresh.claimed.ticket, claim).start('old-start', 'E2', /claim/);
  let t2 = writer(s, fresh.claimed.ticket, fresh.claim).start('s-e2b', 'E2').ticket;
  t2 = writer(s, t2, fresh.claim).checkpoint('c-e2b', 'E2', 'succeeded', 'inspected partial work').ticket;
  t2 = writer(s, t2, fresh.claim).start('s-t1', 'T1').ticket;
  t2 = writer(s, t2, fresh.claim).checkpoint('c-t1', 'T1', 'succeeded', 'tested').ticket;
  const submitted = s.call(['submit', t2, 'writer-2'], 'recovered');
  assert.equal(submitted.action, 'verify');
});

test('carry-none retry invalidates all succeeded tasks', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claim).add('op-add', [
    T('I1', ['O1'], 'inspect'),
    T('E1', ['O1', 'O2'], 'edit', ['src.txt'], ['I1']),
    T('T1', ['O2'], 'test', [], ['E1']),
  ]).ticket;
  ticket = writer(s, ticket, claim).start('s-i', 'I1').ticket;
  ticket = writer(s, ticket, claim).checkpoint('c-i', 'I1', 'succeeded', 'ok').ticket;
  ticket = writer(s, ticket, claim).start('s-e', 'E1').ticket;
  s.write('src.txt', 'v1');
  ticket = writer(s, ticket, claim).checkpoint('c-e', 'E1', 'succeeded', 'ok').ticket;
  const retried = s.call(['retry', ticket], JSON.stringify({ op: 'retry-none', claim, writer: 'writer-A', reason: 'unknown effect', carry: 'none', invalidate: [] }));
  assert.equal(retried.action, 'claim');
  const fresh = claimAdaptive(s, retried.ticket);
  const summary = s.call(['tasks', fresh.claim]).adaptive.summary;
  assert.equal(summary.tasks.find((x: any) => x.id === 'I1').status, 'pending');
  assert.equal(summary.tasks.find((x: any) => x.id === 'E1').status, 'pending');
});

test('budgets persist across restarts and replay is deterministic', t => {
  const small1 = manifest(m1.files, m1.objectives, m1.checks, { tasks: 3, starts: 3, adaptations: 1 });
  const s = sandbox(t, adaptivePlan(small1, m2));
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claim).add('op-add', [
    T('I1', ['O1'], 'inspect'),
    T('E1', ['O1', 'O2'], 'edit', ['src.txt'], ['I1']),
  ]).ticket;
  ticket = writer(s, ticket, claim).finding('op-f1', {
    id: 'F1', task: 'E1', objectives: ['O1'], category: 'gap', observation: 'needs test',
    evidence: 'src.txt:1', paths: ['src.txt'], blocking: false,
  }).ticket;
  ticket = writer(s, ticket, claim).add('op-add2', [T('T1', ['O2'], 'test', [], ['E1'], 'F1')], 'F1').ticket;
  ticket = writer(s, ticket, claim).finding('op-f2', {
    id: 'F2', task: 'T1', objectives: ['O2'], category: 'gap', observation: 'more work',
    evidence: 'notes.txt:1', paths: ['notes.txt'], blocking: false,
  }).ticket;
  const before = s.call(['status']);
  writer(s, ticket, claim).add('op-add3', [T('T2', ['O2'], 'test', [], ['T1'], 'F2')], 'F2', /Adaptation budget/);
  assert.equal(s.call(['status']).ticket, before.ticket);
  ticket = writer(s, ticket, claim).start('s-i', 'I1').ticket;
  ticket = writer(s, ticket, claim).checkpoint('c-i', 'I1', 'succeeded', 'ok').ticket;
  ticket = writer(s, ticket, claim).start('s-e1', 'E1').ticket;
  s.write('src.txt', 'bad');
  ticket = writer(s, ticket, claim).checkpoint('c-e1', 'E1', 'failed', 'bad').ticket;
  ticket = writer(s, ticket, claim).start('s-e2', 'E1').ticket;
  ticket = writer(s, ticket, claim).checkpoint('c-e2', 'E1', 'failed', 'still bad').ticket;
  writer(s, ticket, claim).start('s-e3', 'E1', /start budget/);
  // Deterministic replay from the ledger agrees with the live view.
  const db = openLedger(join(s.cwd, '.git'), false);
  const other = openLedger(join(s.cwd, '.git'), false);
  t.after(() => { db.close(); other.close(); });
  assert.deepEqual(db.load(), other.load());
  assert.deepEqual(db.load()?.counters.tasks, 3);
  assert.equal(db.load()?.counters.starts, 3);
  assert.equal(db.load()?.counters.adaptations, 1);
});

test('adaptive review requires exact coverage and independence from every phase writer', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claim).add('op-add', [
    T('I1', ['O1'], 'inspect'),
    T('E1', ['O1', 'O2'], 'edit', ['src.txt'], ['I1']),
  ]).ticket;
  ticket = writer(s, ticket, claim).start('s-i', 'I1').ticket;
  ticket = writer(s, ticket, claim).checkpoint('c-i', 'I1', 'succeeded', 'ok').ticket;
  ticket = writer(s, ticket, claim).start('s-e', 'E1').ticket;
  s.write('src.txt', 'candidate');
  ticket = writer(s, ticket, claim).checkpoint('c-e', 'E1', 'succeeded', 'ok').ticket;
  const submitted = s.call(['submit', ticket, 'writer-A'], 'done');
  s.call(['review', submitted.ticket, 'verifier'], pass1(['C1', 'C3']), /coverage/);
  const dup = JSON.stringify({ v: 1, verdict: 'pass', checks: [
    { id: 'C1', result: 'pass', evidence: 'e' }, { id: 'C1', result: 'pass', evidence: 'e' },
    { id: 'C2', result: 'pass', evidence: 'e' }, { id: 'C3', result: 'pass', evidence: 'e' },
  ], objectives: [{ id: 'O1', result: 'met', evidence: 'e' }, { id: 'O2', result: 'met', evidence: 'e' }], summary: 'ok' });
  s.call(['review', submitted.ticket, 'verifier'], dup, /Duplicate/);
  const unknownObj = JSON.stringify({ v: 1, verdict: 'pass', checks: ['C1', 'C2', 'C3'].map(id => ({ id, result: 'pass', evidence: 'e' })),
    objectives: [{ id: 'O1', result: 'met', evidence: 'e' }, { id: 'OX', result: 'met', evidence: 'e' }], summary: 'ok' });
  s.call(['review', submitted.ticket, 'verifier'], unknownObj, /coverage/);
  const unproven = JSON.stringify({ v: 1, verdict: 'pass', checks: ['C1', 'C2', 'C3'].map(id => ({ id, result: 'pass', evidence: 'e' })),
    objectives: [{ id: 'O1', result: 'met', evidence: 'e' }, { id: 'O2', result: 'unproven', evidence: 'e' }], summary: 'ok' });
  s.call(['review', submitted.ticket, 'verifier'], unproven, /cannot pass/);
  s.call(['review', submitted.ticket, 'writer-A'], pass1(), /independent/);
  // Candidate drift blocks review; restoring the exact content unblocks it.
  s.write('src.txt', 'drifted');
  s.call(['review', submitted.ticket, 'verifier'], pass1(), /Candidate changed/);
  s.write('src.txt', 'candidate');
  const failed = s.call(['review', submitted.ticket, 'verifier-1'], JSON.stringify({
    v: 1, verdict: 'fail',
    checks: [{ id: 'C1', result: 'fail', evidence: 'C1 evidence' }, { id: 'C2', result: 'pass', evidence: 'C2 evidence' }, { id: 'C3', result: 'pass', evidence: 'C3 evidence' }],
    objectives: [{ id: 'O1', result: 'not-met', evidence: 'O1 evidence' }, { id: 'O2', result: 'met', evidence: 'O2 evidence' }],
    summary: 'Fix the defect',
  }));
  assert.equal(failed.action, 'claim');
  assert.equal(failed.feedback, 'Fix the defect');
  assert.ok(failed.adaptive.summary.tasks.every((x: any) => x.status === 'pending'));
  // A failed adaptive review invalidates every success: the fresh writer must
  // redo the tasks before resubmitting, and a prior writer may not verify.
  const repair = claimAdaptive(s, failed.ticket);
  s.call(['submit', repair.claimed.ticket, 'writer-B'], 'no repair yet', /Unresolved/);
  let rt = repair.claimed.ticket;
  rt = writer(s, rt, repair.claim).start('repair-s-i', 'I1').ticket;
  rt = writer(s, rt, repair.claim).checkpoint('repair-c-i', 'I1', 'succeeded', 'reinspected').ticket;
  rt = writer(s, rt, repair.claim).start('repair-s-e', 'E1').ticket;
  rt = writer(s, rt, repair.claim).checkpoint('repair-c-e', 'E1', 'succeeded', 'rechecked').ticket;
  const resubmitted = s.call(['submit', rt, 'writer-B'], 'repaired candidate unchanged');
  s.call(['review', resubmitted.ticket, 'writer-A'], pass1(), /independent/);
  s.call(['review', resubmitted.ticket, 'writer-B'], pass1(), /independent/);
  const approved = s.call(['review', resubmitted.ticket, 'verifier-2'], pass1());
  assert.equal(approved.action, 'seal');
  s.call(['seal', approved.ticket], '', /Stage exactly/);
});

test('snapshots capture additions and deletions without touching the real index', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claim).add('op-add', [
    T('D1', ['O1'], 'edit', ['draft1.txt', 'new1.txt']),
    T('I1', ['O2'], 'inspect', [], ['D1']),
  ]).ticket;
  ticket = writer(s, ticket, claim).start('s-d', 'D1').ticket;
  rmSync(join(s.cwd, 'draft1.txt'));
  s.write('new1.txt', 'added');
  ticket = writer(s, ticket, claim).checkpoint('c-d', 'D1', 'succeeded', 'added and deleted').ticket;
  assert.equal(s.git('diff', '--cached', '--name-only'), '');
  assert.match(s.git('status', '--porcelain'), /D draft1\.txt/);
  ticket = writer(s, ticket, claim).start('s-i', 'I1').ticket;
  ticket = writer(s, ticket, claim).checkpoint('c-i', 'I1', 'succeeded', 'ok').ticket;
  const submitted = s.call(['submit', ticket, 'worker'], 'done');
  assert.deepEqual(submitted.candidate.files, ['draft1.txt', 'new1.txt']);
});

test('old writer exact replay after retry cannot leak the new ticket or claim', t => {
  const s = sandbox(t);
  const { claim: claimA, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claimA).add('op-add', [
    T('I1', ['O1'], 'inspect'),
    T('E1', ['O1', 'O2'], 'edit', ['src.txt'], ['I1']),
  ]).ticket;
  ticket = writer(s, ticket, claimA).start('s-i', 'I1').ticket;
  ticket = writer(s, ticket, claimA).checkpoint('c-i', 'I1', 'succeeded', 'ok').ticket;
  ticket = writer(s, ticket, claimA).start('s-e', 'E1').ticket;
  const checkpointTicket = ticket;
  s.write('src.txt', 'src1');
  const checkpointed = writer(s, ticket, claimA).checkpoint('c-e', 'E1', 'succeeded', 'edited');
  const eventsBeforeRetry = s.call(['status']).adaptive.summary.counters;
  const retried = s.call(['retry', checkpointed.ticket], JSON.stringify({
    op: 'retry-old', claim: claimA, writer: 'worker-A', reason: 'writer lost', carry: 'valid', invalidate: [],
  }));
  assert.equal(retried.action, 'claim');
  const eventsAfterRetry = s.call(['status']).adaptive.summary.counters;
  assert.equal(eventsAfterRetry.taskEvents, eventsBeforeRetry.taskEvents + 1);
  assert.ok(eventsAfterRetry.taskBytes > eventsBeforeRetry.taskBytes);
  writer(s, checkpointTicket, claimA).checkpoint('c-e', 'E1', 'succeeded', 'edited', /active writer claim/);
  s.call(['tasks', claimA], '', /active writer claim/);
  assert.equal(s.call(['status']).ticket, retried.ticket);
  const fresh = claimAdaptive(s, retried.ticket);
  assert.notEqual(fresh.claim, claimA);
  writer(s, checkpointTicket, claimA).checkpoint('c-e', 'E1', 'succeeded', 'edited', /active writer claim/);
  writer(s, fresh.claimed.ticket, claimA).start('old-start', 'E1', /active writer claim/);
  s.call(['tasks', claimA], '', /active writer claim/);
  assert.equal(s.call(['status']).ticket, fresh.claimed.ticket);
});

test('writer ops fail on staged, out-of-scope and wrong HEAD before appending', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claim).add('op-add', [T('I1', ['O1'], 'inspect')]).ticket;
  const findingBody = {
    id: 'F1', task: 'I1', objectives: ['O1'], category: 'gap', observation: 'needs work',
    evidence: 'src.txt:1', paths: ['src.txt'], blocking: false,
  };
  s.write('outside.txt', 'outside');
  writer(s, ticket, claim).finding('op-f-out', findingBody, /outside the claimed scope/);
  assert.equal(s.call(['status']).ticket, ticket);
  rmSync(join(s.cwd, 'outside.txt'));
  s.write('src.txt', 'staged');
  s.git('add', 'src.txt');
  writer(s, ticket, claim).finding('op-f-staged', findingBody, /Unexpected staged/);
  assert.equal(s.call(['status']).ticket, ticket);
  s.git('restore', '--staged', 'src.txt');
  s.write('src.txt', 'src0');
  s.git('commit', '--allow-empty', '-qm', 'drift head');
  writer(s, ticket, claim).add('op-next', [T('I2', ['O1'], 'inspect')], null, /Unexpected HEAD/);
  assert.equal(s.call(['status']).ticket, ticket);
});

test('carry-valid retry rejects every changed path not covered by invalidated tasks', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claim).add('op-add', [
    T('E1', ['O1'], 'edit', ['src.txt']),
    T('E2', ['O2'], 'edit', ['notes.txt'], ['E1']),
  ]).ticket;
  ticket = writer(s, ticket, claim).start('s-e1', 'E1').ticket;
  s.write('src.txt', 'src1');
  ticket = writer(s, ticket, claim).checkpoint('c-e1', 'E1', 'succeeded', 'ok').ticket;
  const retry = (op: string, invalidate: string[]) => s.call(['retry', ticket], JSON.stringify({
    op, claim, writer: 'worker-A', reason: 'writer lost', carry: 'valid', invalidate,
  }));
  s.write('new1.txt', 'in manifest but in no task');
  s.call(['retry', ticket], JSON.stringify({ op: 'r-uncovered-1', claim, writer: 'worker-A', reason: 'lost', carry: 'valid', invalidate: ['E1'] }), /not covered/);
  s.call(['retry', ticket], JSON.stringify({ op: 'r-uncovered-2', claim, writer: 'worker-A', reason: 'lost', carry: 'valid', invalidate: [] }), /not covered/);
  assert.equal(s.call(['status']).ticket, ticket);
  rmSync(join(s.cwd, 'new1.txt'));
  s.write('src.txt', 'uncheckpointed drift');
  s.call(['retry', ticket], JSON.stringify({ op: 'r-uncovered-3', claim, writer: 'worker-A', reason: 'lost', carry: 'valid', invalidate: [] }), /not covered/);
  assert.equal(s.call(['status']).ticket, ticket);
  s.write('src.txt', 'src1');
  const retried = retry('r-clean', []);
  assert.equal(retried.action, 'claim');
});

test('carry-none retry recovers when the previous snapshot tree was pruned', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claim).add('op-add', [
    T('E1', ['O1'], 'edit', ['src.txt']),
    T('E2', ['O2'], 'edit', ['notes.txt'], ['E1']),
  ]).ticket;
  ticket = writer(s, ticket, claim).start('s-e1', 'E1').ticket;
  s.write('src.txt', 'src1');
  ticket = writer(s, ticket, claim).checkpoint('c-e1', 'E1', 'succeeded', 'ok').ticket;
  const oldTree = s.call(['tasks', claim]).adaptive.summary.tasks.find((x: any) => x.id === 'E1').tree as string;
  ticket = writer(s, ticket, claim).start('s-e2', 'E2').ticket;
  s.write('notes.txt', 'partial notes');
  s.git('prune', '--expire', 'now');
  assert.notEqual(spawnSync('git', ['cat-file', '-e', `${oldTree}^{tree}`], { cwd: s.cwd }).status, 0);
  s.call(['retry', ticket], JSON.stringify({ op: 'r-gc-valid', claim, writer: 'worker-A', reason: 'lost', carry: 'valid', invalidate: ['E2'] }), /unavailable/);
  assert.equal(s.call(['status']).ticket, ticket);
  const retried = s.call(['retry', ticket], JSON.stringify({ op: 'r-gc-none', claim, writer: 'worker-A', reason: 'lost', carry: 'none', invalidate: [] }));
  assert.equal(retried.action, 'claim');
  const fresh = claimAdaptive(s, retried.ticket);
  const summary = s.call(['tasks', fresh.claim]).adaptive.summary;
  assert.equal(summary.tasks.find((x: any) => x.id === 'E1').status, 'pending');
  assert.equal(summary.tasks.find((x: any) => x.id === 'E2').status, 'pending');
  assert.equal(summary.tree, retried.adaptive.summary.tree);
  let t2 = writer(s, fresh.claimed.ticket, fresh.claim).start('gc-s-e1', 'E1').ticket;
  t2 = writer(s, t2, fresh.claim).checkpoint('gc-c-e1', 'E1', 'succeeded', 'inspected baseline').ticket;
  assert.ok(t2);
});

test('retry preserves a parent pause until an explicit decision resolves it', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claim).add('op-add', [
    T('I1', ['O1'], 'inspect'),
    T('E1', ['O1'], 'edit', ['src.txt'], ['I1']),
  ]).ticket;
  ticket = writer(s, ticket, claim).start('s-i', 'I1').ticket;
  ticket = writer(s, ticket, claim).checkpoint('c-i', 'I1', 'succeeded', 'ok').ticket;
  const paused = s.call(['decision', ticket, 'dec-pause'], JSON.stringify({
    id: 'D1', findings: [], disposition: 'pause', justification: 'Hold work for inspection.', tasks: ['I1'], evidence: 'parent instructed hold',
  }));
  assert.equal(paused.action, 'hold');
  const retried = s.call(['retry', paused.ticket], JSON.stringify({
    op: 'retry-pause', claim, writer: 'worker-A', reason: 'writer lost', carry: 'valid', invalidate: [],
  }));
  assert.equal(retried.action, 'hold');
  s.call(['claim', retried.ticket], '', /Resolve the hold/);
  assert.equal(s.call(['status']).ticket, retried.ticket);
  const resolved = s.call(['decision', retried.ticket, 'dec-resolve'], JSON.stringify({
    id: 'D2', findings: [], disposition: 'repair', justification: 'Hold lifted after inspection.', tasks: ['I1'], evidence: 'parent confirmed',
  }));
  assert.equal(resolved.action, 'claim');
  claimAdaptive(s, resolved.ticket);
});

test('pausing in verify prevents approval and sealing until resolved', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claim).add('op-add', [
    T('I1', ['O1'], 'inspect'),
    T('E1', ['O1', 'O2'], 'edit', ['src.txt'], ['I1']),
  ]).ticket;
  ticket = writer(s, ticket, claim).start('s-i', 'I1').ticket;
  ticket = writer(s, ticket, claim).checkpoint('c-i', 'I1', 'succeeded', 'ok').ticket;
  ticket = writer(s, ticket, claim).start('s-e', 'E1').ticket;
  s.write('src.txt', 'candidate');
  ticket = writer(s, ticket, claim).checkpoint('c-e', 'E1', 'succeeded', 'ok').ticket;
  const submitted = s.call(['submit', ticket, 'worker-A'], 'done');
  const paused = s.call(['decision', submitted.ticket, 'dec-pause-verify'], JSON.stringify({
    id: 'D1', findings: [], disposition: 'propose-revision', justification: 'Candidate needs parent review.', tasks: ['E1'], evidence: 'parent pause',
  }));
  assert.equal(paused.action, 'hold');
  s.call(['review', paused.ticket, 'verifier-1'], pass1(), /hold/);
  assert.equal(s.call(['status']).ticket, paused.ticket);
  const db = openLedger(join(s.cwd, '.git'), false);
  const loaded = db.load()!;
  assert.throws(() => apply({ ...loaded, paused: true, stage: 'approved' }, { ticket: 'pure-seal', date: '2026-01-01T00:00:00.000Z', data: { type: 'seal' } }), /hold/);
  db.close();
  const resolved = s.call(['decision', paused.ticket, 'dec-resolve-verify'], JSON.stringify({
    id: 'D2', findings: [], disposition: 'resolve', justification: 'Revision proposal rejected; candidate stands.', tasks: ['E1'], evidence: 'parent confirmed',
  }));
  assert.equal(resolved.action, 'verify');
  const approved = s.call(['review', resolved.ticket, 'verifier-1'], pass1());
  assert.equal(approved.action, 'seal');
});

test('each adaptation requires a new finding observation', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claim).add('op-add', [
    T('I1', ['O1'], 'inspect'),
    T('E1', ['O1'], 'edit', ['src.txt'], ['I1']),
  ]).ticket;
  const finding = (id: string) => ({
    id, task: 'E1', objectives: ['O1'], category: 'gap', observation: `observation ${id}`,
    evidence: 'src.txt:1', paths: ['src.txt'], blocking: false,
  });
  ticket = writer(s, ticket, claim).finding('op-f1', finding('F1')).ticket;
  ticket = writer(s, ticket, claim).add('op-add2', [T('T1', ['O2'], 'test', [], ['E1'], 'F1')], 'F1').ticket;
  ticket = writer(s, ticket, claim).finding('op-f2', finding('F2')).ticket;
  writer(s, ticket, claim).add('op-add3', [T('T2', ['O2'], 'test', [], ['T1'], 'F1')], 'F1', /already used for an adaptation/);
  assert.equal(s.call(['status']).adaptive.summary.counters.adaptations, 1);
  ticket = writer(s, ticket, claim).add('op-add4', [T('T2', ['O2'], 'test', [], ['T1'], 'F2')], 'F2').ticket;
  writer(s, ticket, claim).replace('op-reuse', 'F2', ['T2'], [T('T3', ['O2'], 'test', [], ['T1'], 'F2')], /already used for an adaptation/);
  assert.equal(s.call(['status']).ticket, ticket);
});

test('strict enum, null-body and duplicate-reference validation rejects writers before append', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claim).add('op-add', [T('I1', ['O1'], 'inspect')]).ticket;
  const arrayKind = { ...T('A1', ['O1'], 'inspect'), kind: ['edit'] };
  s.call(['task-add', ticket, claim, 'op-arr-kind'], JSON.stringify({ finding: null, tasks: [arrayKind] }), /Invalid task kind/);
  writer(s, ticket, claim).finding('op-f-arr', {
    id: 'F1', task: 'I1', objectives: ['O1'], category: ['defect'], observation: 'array category',
    evidence: 'src.txt:1', paths: ['src.txt'], blocking: false,
  }, /Invalid finding category/);
  s.call(['task-add', ticket, claim, 'op-null'], 'null', /Expected one JSON object/);
  assert.equal(s.call(['status']).ticket, ticket);
  ticket = writer(s, ticket, claim).start('s-i', 'I1').ticket;
  writer(s, ticket, claim).checkpoint('c-arr', 'I1', ['succeeded'] as unknown as string, 'x', /Invalid checkpoint outcome/);
  ticket = writer(s, ticket, claim).finding('op-f1', {
    id: 'F1', task: 'I1', objectives: ['O1'], category: 'gap', observation: 'needs work',
    evidence: 'src.txt:1', paths: ['src.txt'], blocking: false,
  }).ticket;
  s.call(['decision', ticket, 'dec-dup'], JSON.stringify({
    id: 'D1', findings: ['F1'], disposition: 'adapt', justification: 'duplicate ref', tasks: ['I1', 'I1'], evidence: 'test',
  }), /Duplicate identifier/);
  assert.equal(s.call(['status']).ticket, ticket);
  const badKindManifest = manifest(m1.files, m1.objectives, m1.checks.map(c => ({ ...c, kind: ['test'] as unknown as string })), m1.limits);
  assert.throws(() => phases(adaptivePlan(badKindManifest, m2)), /Invalid check kind/);
});

test('retry records the prior writer so independence survives a lost writer', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claim).add('op-add', [
    T('I1', ['O1'], 'inspect'),
    T('E1', ['O1', 'O2'], 'edit', ['src.txt'], ['I1']),
  ]).ticket;
  ticket = writer(s, ticket, claim).start('s-i', 'I1').ticket;
  ticket = writer(s, ticket, claim).checkpoint('c-i', 'I1', 'succeeded', 'ok').ticket;
  ticket = writer(s, ticket, claim).start('s-e', 'E1').ticket;
  s.write('src.txt', 'candidate');
  ticket = writer(s, ticket, claim).checkpoint('c-e', 'E1', 'succeeded', 'ok').ticket;
  const retried = s.call(['retry', ticket], JSON.stringify({
    op: 'retry-writer', claim, writer: 'writer-A', reason: 'writer lost before submit', carry: 'valid', invalidate: [],
  }));
  const fresh = claimAdaptive(s, retried.ticket);
  const submitted = s.call(['submit', fresh.claimed.ticket, 'writer-B'], 'done');
  s.call(['review', submitted.ticket, 'writer-A'], pass1(), /independent/);
  s.call(['review', submitted.ticket, 'writer-B'], pass1(), /independent/);
  assert.equal(s.call(['review', submitted.ticket, 'verifier-C'], pass1()).action, 'seal');
});

test('pure replay rejects mixed legacy and adaptive claim, review and retry events', t => {
  const date = '2026-01-01T00:00:00.000Z';
  const zero = '0'.repeat(40);
  const a = sandbox(t);
  const aInit = a.init();
  const dbA = openLedger(join(a.cwd, '.git'), false);
  const readyA = dbA.load()!;
  assert.throws(() => apply(readyA, { ticket: 'm1', date, data: { type: 'claim', scope: ['src.txt'] } as never }), /version 1 claim/);
  const { claim, claimed } = claimAdaptive(a, aInit.ticket);
  void claim;
  const workingA = dbA.load()!;
  assert.equal(workingA.ticket, claimed.ticket);
  assert.throws(() => apply(workingA, { ticket: 'm2', date, data: { type: 'retry', reason: 'lost' } as never }), /version 1 retry/);
  const exhaustedEvents = { ...workingA, counters: { ...workingA.counters, taskEvents: 256 } };
  assert.throws(() => apply(exhaustedEvents, { ticket: 'm3', date, data: { type: 'retry', v: 1, phase: 1, claim: workingA.claimId!, op: 'pure-retry', writer: 'w', reason: 'lost', carry: 'none', invalidate: [], tree: zero } }), /budget exhausted/);
  const exhaustedBytes = { ...workingA, counters: { ...workingA.counters, taskBytes: 256 * 1024 - 4 } };
  assert.throws(() => apply(exhaustedBytes, { ticket: 'm4', date, data: { type: 'retry', v: 1, phase: 1, claim: workingA.claimId!, op: 'pure-retry-2', writer: 'w', reason: 'lost', carry: 'none', invalidate: [], tree: zero } }), /budget exhausted/);
  dbA.close();
  let at = claimed.ticket;
  const ca = claimed.adaptive.summary.claim as string;
  at = writer(a, at, ca).add('op-add', [T('I1', ['O1'], 'inspect'), T('E1', ['O1', 'O2'], 'edit', ['src.txt'], ['I1'])]).ticket;
  at = writer(a, at, ca).start('s-i', 'I1').ticket;
  at = writer(a, at, ca).checkpoint('c-i', 'I1', 'succeeded', 'ok').ticket;
  at = writer(a, at, ca).start('s-e', 'E1').ticket;
  a.write('src.txt', 'candidate');
  at = writer(a, at, ca).checkpoint('c-e', 'E1', 'succeeded', 'ok').ticket;
  const submitted = a.call(['submit', at, 'writer-A'], 'done');
  const dbA2 = openLedger(join(a.cwd, '.git'), false);
  const verifyA = dbA2.load()!;
  assert.throws(() => apply(verifyA, { ticket: 'm5', date, data: { type: 'review', verifier: 'v', report: { verdict: 'pass', checks: [{ name: 'x', result: 'pass' }], summary: 'ok' } } as never }), /version 1 review/);
  dbA2.close();
  void submitted;
  const legacyPlan = '# Legacy\n## Phase 1 — One\nFiles: src.txt\nVerification: run checks\n';
  const l = sandbox(t, legacyPlan);
  const lInit = l.init(false);
  const dbL = openLedger(join(l.cwd, '.git'), false);
  const readyL = dbL.load()!;
  assert.throws(() => apply(readyL, { ticket: 'm6', date, data: { type: 'claim', v: 1, scope: ['src.txt'], claim: 'c1', baseTree: zero } as never }), /Legacy run rejects an adaptive claim/);
  const lClaimed = l.call(['claim', lInit.ticket, 'src.txt']);
  const workingL = dbL.load()!;
  assert.equal(workingL.ticket, lClaimed.ticket);
  assert.throws(() => apply(workingL, { ticket: 'm7', date, data: { type: 'tasks-added', v: 1, phase: 1, claim: 'c1', op: 'o1', finding: null, tasks: [] } as never }), /Adaptive event in a legacy run/);
  dbL.close();
  l.write('src.txt', 'legacy candidate');
  const lSubmitted = l.call(['submit', lClaimed.ticket, 'writer-L'], 'done');
  const dbL2 = openLedger(join(l.cwd, '.git'), false);
  const verifyL = dbL2.load()!;
  assert.throws(() => apply(verifyL, { ticket: 'm8', date, data: { type: 'review', verifier: 'v', report: JSON.parse(pass1()) } as never }), /Legacy run rejects an adaptive review/);
  dbL2.close();
  void lSubmitted;
});

test('retry never clears a blocked task and ready recovery preserves the hold', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claim).add('op-add', [
    T('I1', ['O1'], 'inspect'),
    T('E1', ['O1', 'O2'], 'edit', ['src.txt'], ['I1']),
  ]).ticket;
  ticket = writer(s, ticket, claim).start('s-i', 'I1').ticket;
  ticket = writer(s, ticket, claim).checkpoint('c-i', 'I1', 'succeeded', 'ok').ticket;
  ticket = writer(s, ticket, claim).start('s-e', 'E1').ticket;
  ticket = writer(s, ticket, claim).finding('op-f', {
    id: 'F1', task: 'E1', objectives: ['O1'], category: 'uncertain-effect', observation: 'effect uncertain',
    evidence: 'src.txt:1', paths: ['src.txt'], blocking: true,
  }).ticket;
  s.write('src.txt', 'tentative');
  ticket = writer(s, ticket, claim).checkpoint('c-e-block', 'E1', 'blocked', 'needs decision').ticket;
  const held = s.call(['next']);
  assert.equal(held.action, 'hold');
  assert.equal(held.adaptive.summary.held, true);
  assert.deepEqual(held.adaptive.summary.blockers, ['F1']);
  // Invalidating the prerequisite pulls its blocked dependent into the closure;
  // retry must still never transition the blocked task.
  const retried = s.call(['retry', held.ticket], JSON.stringify({
    op: 'retry-blocked', claim, writer: 'writer-A', reason: 'writer lost', carry: 'valid', invalidate: ['I1'],
  }));
  assert.equal(retried.action, 'hold');
  let summary = retried.adaptive.summary;
  assert.equal(summary.tasks.find((x: any) => x.id === 'E1').status, 'blocked');
  assert.equal(summary.tasks.find((x: any) => x.id === 'I1').status, 'pending');
  s.call(['claim', retried.ticket], '', /hold|blocking/);
  assert.equal(s.call(['status']).ticket, retried.ticket);
  // Ready-stage drift recovery under the previous claim preserves the hold.
  const treeBeforeDrift = summary.tree as string;
  s.write('src.txt', 'drifted baseline');
  const recovered = s.call(['retry', retried.ticket], JSON.stringify({
    op: 'retry-ready-blocked', claim, writer: 'writer-A', reason: 'inspected drift', carry: 'none', invalidate: [],
  }));
  assert.equal(recovered.action, 'hold');
  summary = recovered.adaptive.summary;
  assert.equal(summary.tasks.find((x: any) => x.id === 'E1').status, 'blocked');
  assert.notEqual(summary.tree, treeBeforeDrift);
  s.call(['claim', recovered.ticket], '', /hold|blocking/);
  // A repair decision that does not resolve the blocker must not clear it.
  const repaired = s.call(['decision', recovered.ticket, 'dec-repair'], JSON.stringify({
    id: 'D1', findings: ['F1'], disposition: 'repair', justification: 'Repair attempted without resolving the blocker.',
    tasks: ['E1'], evidence: 'repair attempt noted',
  }));
  assert.equal(repaired.action, 'hold');
  summary = repaired.adaptive.summary;
  assert.equal(summary.tasks.find((x: any) => x.id === 'E1').status, 'blocked');
  assert.equal(summary.decisions.find((x: any) => x.id === 'D1').actor, 'parent');
  // Only an explicit resolve on the current tree returns the task to pending.
  const resolved = s.call(['decision', repaired.ticket, 'dec-resolve'], JSON.stringify({
    id: 'D2', findings: ['F1'], disposition: 'resolve', justification: 'Inspected the drifted baseline; safe to continue.',
    tasks: ['E1'], evidence: 'inspected drifted baseline',
  }));
  assert.equal(resolved.action, 'claim');
  assert.equal(resolved.adaptive.summary.tasks.find((x: any) => x.id === 'E1').status, 'pending');
  const fresh = claimAdaptive(s, resolved.ticket);
  let t2 = fresh.claimed.ticket;
  t2 = writer(s, t2, fresh.claim).start('r-s-i', 'I1').ticket;
  t2 = writer(s, t2, fresh.claim).checkpoint('r-c-i', 'I1', 'succeeded', 'ok').ticket;
  t2 = writer(s, t2, fresh.claim).start('r-s-e', 'E1').ticket;
  t2 = writer(s, t2, fresh.claim).checkpoint('r-c-e', 'E1', 'succeeded', 'continued').ticket;
  assert.equal(s.call(['submit', t2, 'writer-B'], 'recovered after resolution').action, 'verify');
});

test('open blocking finding blocks claim and starts until a parent decision resolves it', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claim).add('op-add', [
    T('I1', ['O1'], 'inspect'),
    T('E1', ['O1', 'O2'], 'edit', ['src.txt'], ['I1']),
    T('T1', ['O2'], 'test', [], ['E1']),
  ]).ticket;
  ticket = writer(s, ticket, claim).start('s-i', 'I1').ticket;
  ticket = writer(s, ticket, claim).finding('op-f', {
    id: 'F1', task: 'I1', objectives: ['O1'], category: 'defect', observation: 'blocking defect observed',
    evidence: 'src.txt:1', paths: ['src.txt'], blocking: true,
  }).ticket;
  // Reporting and checkpointing the current task remain allowed under the blocker.
  ticket = writer(s, ticket, claim).checkpoint('c-i', 'I1', 'succeeded', 'inspected').ticket;
  const held = s.call(['next']);
  assert.equal(held.action, 'hold');
  writer(s, held.ticket, claim).start('s-e-blocked', 'E1', /hold|blocking/);
  assert.equal(s.call(['status']).ticket, held.ticket);
  const retried = s.call(['retry', held.ticket], JSON.stringify({
    op: 'retry-open-blocker', claim, writer: 'writer-A', reason: 'writer lost', carry: 'valid', invalidate: [],
  }));
  assert.equal(retried.action, 'hold');
  s.call(['claim', retried.ticket], '', /blocking|hold/);
  assert.equal(s.call(['status']).ticket, retried.ticket);
  const resolved = s.call(['decision', retried.ticket, 'dec-resolve'], JSON.stringify({
    id: 'D1', findings: ['F1'], disposition: 'resolve', justification: 'Inspected on the current tree; defect disposition recorded.',
    tasks: [], evidence: 'current tree inspected',
  }));
  assert.equal(resolved.action, 'claim');
  assert.ok(resolved.adaptive.summary.decisions.every((x: any) => x.actor === 'parent'));
  const fresh = claimAdaptive(s, resolved.ticket);
  let t2 = writer(s, fresh.claimed.ticket, fresh.claim).start('s-e', 'E1').ticket;
  s.write('src.txt', 'final candidate');
  t2 = writer(s, t2, fresh.claim).checkpoint('c-e', 'E1', 'succeeded', 'edited').ticket;
  // The resolution is stale on the new tree: it blocks starts and submission until renewed.
  writer(s, t2, fresh.claim).start('s-t-stale', 'T1', /hold|blocking/);
  assert.equal(s.call(['status']).ticket, t2);
  s.call(['submit', t2, 'writer-B'], 'done', /Blocking|stale|unresolved/);
  const renewed = s.call(['decision', t2, 'dec-renew'], JSON.stringify({
    id: 'D2', findings: ['F1'], disposition: 'resolve', justification: 'New evidence on the final tree.',
    tasks: [], evidence: 'final tree inspected',
  }));
  let t3 = writer(s, renewed.ticket, fresh.claim).start('s-t', 'T1').ticket;
  t3 = writer(s, t3, fresh.claim).checkpoint('c-t', 'T1', 'succeeded', 'tested').ticket;
  assert.equal(s.call(['submit', t3, 'writer-B'], 'done').action, 'verify');
});

test('failed-review ready drift recovers through inspected carry-none retry with the previous claim', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claim).add('op-add', [
    T('I1', ['O1'], 'inspect'),
    T('E1', ['O1', 'O2'], 'edit', ['src.txt'], ['I1']),
  ]).ticket;
  ticket = writer(s, ticket, claim).start('s-i', 'I1').ticket;
  ticket = writer(s, ticket, claim).checkpoint('c-i', 'I1', 'succeeded', 'ok').ticket;
  ticket = writer(s, ticket, claim).start('s-e', 'E1').ticket;
  s.write('src.txt', 'candidate');
  ticket = writer(s, ticket, claim).checkpoint('c-e', 'E1', 'succeeded', 'ok').ticket;
  const submitted = s.call(['submit', ticket, 'writer-A'], 'done');
  const candidateTree = submitted.candidate.tree as string;
  const failed = s.call(['review', submitted.ticket, 'verifier-1'], JSON.stringify({
    v: 1, verdict: 'fail',
    checks: [{ id: 'C1', result: 'fail', evidence: 'C1 evidence' }, { id: 'C2', result: 'pass', evidence: 'C2 evidence' }, { id: 'C3', result: 'pass', evidence: 'C3 evidence' }],
    objectives: [{ id: 'O1', result: 'not-met', evidence: 'O1 evidence' }, { id: 'O2', result: 'met', evidence: 'O2 evidence' }],
    summary: 'Fix the defect',
  }));
  assert.equal(failed.action, 'claim');
  assert.deepEqual(failed.adaptive.summary.lastRejection, { verifier: 'verifier-1', tree: candidateTree, summary: 'Fix the defect' });
  assert.ok(failed.adaptive.summary.tasks.every((x: any) => x.status === 'pending'));
  const recovery = (op: string, overrides: object = {}) => s.call(['retry', failed.ticket], JSON.stringify({
    op, claim, writer: 'writer-A', reason: 'inspected drift', carry: 'none', invalidate: [], ...overrides,
  }));
  // No drift: recovery is not a substitute for claim.
  s.call(['retry', failed.ticket], JSON.stringify({ op: 'r-nodrift', claim, writer: 'writer-A', reason: 'x', carry: 'none', invalidate: [] }), /drift|use claim/);
  assert.equal(s.call(['status']).ticket, failed.ticket);
  s.write('outside.txt', 'outside');
  s.call(['retry', failed.ticket], JSON.stringify({ op: 'r-outside', claim, writer: 'writer-A', reason: 'x', carry: 'none', invalidate: [] }), /outside the claimed scope/);
  assert.equal(s.call(['status']).ticket, failed.ticket);
  rmSync(join(s.cwd, 'outside.txt'));
  s.write('src.txt', 'staged drift');
  s.git('add', 'src.txt');
  s.call(['retry', failed.ticket], JSON.stringify({ op: 'r-staged', claim, writer: 'writer-A', reason: 'x', carry: 'none', invalidate: [] }), /Unexpected staged/);
  assert.equal(s.call(['status']).ticket, failed.ticket);
  s.git('restore', '--staged', 'src.txt');
  s.write('src.txt', 'candidate');
  s.call(['retry', failed.ticket], JSON.stringify({ op: 'r-valid', claim, writer: 'writer-A', reason: 'x', carry: 'valid', invalidate: [] }), /carry none/);
  s.call(['retry', failed.ticket], JSON.stringify({ op: 'r-wrong-claim', claim: 'bogus-claim', writer: 'writer-A', reason: 'x', carry: 'none', invalidate: [] }), /claim/);
  assert.equal(s.call(['status']).ticket, failed.ticket);
  s.write('src.txt', 'inspected drift');
  const recovered = recovery('r-ready', {});
  assert.equal(recovered.action, 'claim');
  assert.equal(recovered.attempt, 1);
  assert.notEqual(recovered.adaptive.summary.tree, candidateTree);
  assert.ok(recovered.adaptive.summary.tasks.every((x: any) => x.status === 'pending'));
  assert.deepEqual(recovered.adaptive.summary.lastRejection, { verifier: 'verifier-1', tree: candidateTree, summary: 'Fix the defect' });
  assert.ok(s.call(['status']).writers.includes('writer-A'));
  const fresh = claimAdaptive(s, recovered.ticket);
  assert.equal(fresh.claimed.attempt, 2);
  let t2 = writer(s, fresh.claimed.ticket, fresh.claim).start('r-s-i', 'I1').ticket;
  t2 = writer(s, t2, fresh.claim).checkpoint('r-c-i', 'I1', 'succeeded', 'ok').ticket;
  t2 = writer(s, t2, fresh.claim).start('r-s-e', 'E1').ticket;
  t2 = writer(s, t2, fresh.claim).checkpoint('r-c-e', 'E1', 'succeeded', 'drift accepted as baseline').ticket;
  const resubmitted = s.call(['submit', t2, 'writer-B'], 'repaired on inspected baseline');
  assert.equal(resubmitted.candidate.tree, recovered.adaptive.summary.tree);
  s.call(['review', resubmitted.ticket, 'writer-A'], pass1(), /independent/);
  const approved = s.call(['review', resubmitted.ticket, 'verifier-2'], pass1());
  assert.equal(approved.action, 'seal');
  assert.equal(s.call(['status']).adaptive.summary.lastRejection, null);
  s.git('add', '--', 'src.txt');
  const sealed = s.call(['seal', approved.ticket]);
  assert.equal(sealed.action, 'commit');
  const db = openLedger(join(s.cwd, '.git'), false);
  const loaded = db.load()!;
  assert.equal(loaded.stage, 'committing');
  assert.throws(() => apply(loaded, { ticket: 'pure-retry-committing', date: '2026-01-01T00:00:00.000Z',
    data: { type: 'retry', v: 1, phase: 1, claim: loaded.lastClaim!, op: 'pure-committing', writer: 'writer-B', reason: 'x', carry: 'none', invalidate: [], tree: '0'.repeat(40) } }), /Cannot retry while committing/);
  db.close();
});

test('ready recovery retry is unavailable before the first claim', t => {
  const s = sandbox(t);
  const started = s.init();
  s.call(['retry', started.ticket], JSON.stringify({
    op: 'r-first', claim: 'no-claim', writer: 'writer-A', reason: 'x', carry: 'none', invalidate: [],
  }), /claim/);
  assert.equal(s.call(['status']).ticket, started.ticket);
  const db = openLedger(join(s.cwd, '.git'), false);
  const loaded = db.load()!;
  assert.throws(() => apply(loaded, { ticket: 'pure-first-retry', date: '2026-01-01T00:00:00.000Z',
    data: { type: 'retry', v: 1, phase: 1, claim: 'no-claim', op: 'pure-first', writer: 'w', reason: 'x', carry: 'none', invalidate: [], tree: '0'.repeat(40) } }), /previous claim/);
  db.close();
});

test('duplicate checkpoint acknowledgement returns the original outcome after restart', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claim).add('op-add', [T('E1', ['O1', 'O2'], 'edit', ['src.txt'])]).ticket;
  const startTicket = writer(s, ticket, claim).start('s-e1', 'E1').ticket;
  s.write('src.txt', 'first-failed');
  const first = writer(s, startTicket, claim).checkpoint('ck-e1', 'E1', 'failed', 'first failed');
  const firstTree = s.call(['tasks', claim]).adaptive.summary.tree as string;
  assert.equal(s.call(['tasks', claim]).adaptive.summary.tasks.find((x: any) => x.id === 'E1').result, 'first failed');
  const restarted = writer(s, first.ticket, claim).start('s-e1b', 'E1').ticket;
  s.write('src.txt', 'second-ok');
  const second = writer(s, restarted, claim).checkpoint('ck-e1b', 'E1', 'succeeded', 'second ok');
  const eventsAfterSecond = s.call(['status']).adaptive.summary.counters.taskEvents;
  // Exact duplicate of the FIRST checkpoint, via its predecessor ticket.
  const dupe = writer(s, startTicket, claim).checkpoint('ck-e1', 'E1', 'failed', 'first failed');
  assert.equal(dupe.duplicate, true);
  assert.equal(dupe.operation.op, 'ck-e1');
  assert.equal(dupe.operation.ticket, first.ticket);
  assert.deepEqual(dupe.checkpoint, { task: 'E1', outcome: 'failed', result: 'first failed', tree: firstTree, changed: ['src.txt'] });
  assert.equal(dupe.ticket, second.ticket);
  const summary = s.call(['tasks', claim]).adaptive.summary;
  assert.equal(summary.tasks.find((x: any) => x.id === 'E1').status, 'succeeded');
  assert.equal(summary.tasks.find((x: any) => x.id === 'E1').result, 'second ok');
  assert.equal(s.call(['status']).adaptive.summary.counters.taskEvents, eventsAfterSecond);
  // Also via the current ticket: still the original outcome, still no effect.
  const dupe2 = writer(s, second.ticket, claim).checkpoint('ck-e1', 'E1', 'failed', 'first failed');
  assert.deepEqual(dupe2.checkpoint, dupe.checkpoint);
  writer(s, second.ticket, claim).checkpoint('ck-e1', 'E1', 'failed', 'different payload', /different payload/);
  assert.equal(s.call(['status']).adaptive.summary.counters.taskEvents, eventsAfterSecond);
});

test('ready recovery after a carry-valid retry invalidates carried successes', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  let ticket = claimed.ticket;
  ticket = writer(s, ticket, claim).add('op-add', [
    T('I1', ['O1'], 'inspect'),
    T('E1', ['O1', 'O2'], 'edit', ['src.txt'], ['I1']),
  ]).ticket;
  ticket = writer(s, ticket, claim).start('s-i', 'I1').ticket;
  ticket = writer(s, ticket, claim).checkpoint('c-i', 'I1', 'succeeded', 'ok').ticket;
  ticket = writer(s, ticket, claim).start('s-e', 'E1').ticket;
  s.write('src.txt', 'carried work');
  ticket = writer(s, ticket, claim).checkpoint('c-e', 'E1', 'succeeded', 'ok').ticket;
  const retried = s.call(['retry', ticket], JSON.stringify({
    op: 'retry-valid-ready', claim, writer: 'writer-A', reason: 'writer lost', carry: 'valid', invalidate: [],
  }));
  assert.equal(retried.action, 'claim');
  assert.ok(retried.adaptive.summary.tasks.every((x: any) => x.status === 'succeeded'));
  s.call(['retry', retried.ticket], JSON.stringify({
    op: 'r-nodrift-carried', claim, writer: 'writer-A', reason: 'x', carry: 'none', invalidate: [],
  }), /drift|use claim/);
  s.write('src.txt', 'drift after retry');
  const recovered = s.call(['retry', retried.ticket], JSON.stringify({
    op: 'r-carried-none', claim, writer: 'writer-A', reason: 'inspected drift', carry: 'none', invalidate: [],
  }));
  assert.equal(recovered.action, 'claim');
  assert.equal(recovered.attempt, 1);
  assert.ok(recovered.adaptive.summary.tasks.every((x: any) => x.status === 'pending'));
  const fresh = claimAdaptive(s, recovered.ticket);
  let t2 = writer(s, fresh.claimed.ticket, fresh.claim).start('r-s-i', 'I1').ticket;
  t2 = writer(s, t2, fresh.claim).checkpoint('r-c-i', 'I1', 'succeeded', 'ok').ticket;
  t2 = writer(s, t2, fresh.claim).start('r-s-e', 'E1').ticket;
  t2 = writer(s, t2, fresh.claim).checkpoint('r-c-e', 'E1', 'succeeded', 'rechecked drift').ticket;
  assert.equal(s.call(['submit', t2, 'writer-B'], 'done').action, 'verify');
});

test('final task-event and byte reserve admits only a parent stop reason and summary remainders clamp at zero', t => {
  const s = sandbox(t);
  const { claim, claimed } = claimAdaptive(s, s.init().ticket);
  writer(s, claimed.ticket, claim).add('op-add', [T('I1', ['O1'], 'inspect')]);
  const db = openLedger(join(s.cwd, '.git'), false);
  t.after(() => db.close());
  const loaded = db.load()!;
  const EVENT_CAP = 256;
  const BYTE_CAP = 256 * 1024;
  const BYTE_RESERVE = 2048;
  const date = '2026-01-01T00:00:00.000Z';
  const size = (data: unknown) => Buffer.byteLength(JSON.stringify(data));
  const entry = (data: unknown) => ({ ticket: 'pure-quota', date, data }) as never;
  const withCounters = (patch: Partial<typeof loaded.counters>) => ({ ...loaded, counters: { ...loaded.counters, ...patch } });
  const findingData = (id: string) => ({
    type: 'finding-reported', v: 1, phase: 1, claim, op: `op-${id}`,
    finding: { id, task: 'I1', objectives: ['O1'], category: 'gap', observation: 'gap', evidence: 'src.txt:1', paths: ['src.txt'], blocking: false },
  });
  const decisionData = (id: string, disposition: string) => ({
    type: 'decision', v: 1, phase: 1, claim, op: `op-${id}`,
    decision: { id, findings: [], disposition, justification: 'stop', tasks: ['I1'], evidence: 'quota test' }, tree: loaded.tree,
  });
  const rejects = (run: typeof loaded, data: unknown, pattern: RegExp) => {
    const before = JSON.stringify(run);
    assert.throws(() => apply(run, entry(data)), pattern);
    assert.equal(JSON.stringify(run), before);
  };
  // Summary exposes hard caps, total remainders, writer-available remainders and finding/decision remainders.
  const mid = taskSummary(withCounters({ tasks: 1, starts: 2, adaptations: 1, findings: 30, decisions: 31, taskEvents: 200, taskBytes: BYTE_CAP - 10_000 }))!;
  assert.equal(mid.limits.taskEventsHard, EVENT_CAP);
  assert.equal(mid.limits.taskBytesHard, BYTE_CAP);
  assert.equal(mid.limits.taskEventReserve, 1);
  assert.equal(mid.limits.taskByteReserve, BYTE_RESERVE);
  assert.equal(mid.remaining.findings, 2);
  assert.equal(mid.remaining.decisions, 1);
  assert.equal(mid.remaining.taskEvents, 56);
  assert.equal(mid.remaining.taskBytes, 10_000);
  assert.equal(mid.remaining.writerTaskEvents, 55);
  assert.equal(mid.remaining.writerTaskBytes, 10_000 - BYTE_RESERVE);
  // Over-cap counters never produce negative remainders.
  const over = taskSummary({ ...withCounters({ tasks: 99, starts: 99, adaptations: 99, findings: 40, decisions: 40, taskEvents: 300, taskBytes: BYTE_CAP + 5_000 }), attempt: 99 })!;
  assert.deepEqual([over.remaining.tasks, over.remaining.starts, over.remaining.adaptations, over.remaining.claims, over.remaining.findings, over.remaining.decisions, over.remaining.taskEvents, over.remaining.taskBytes, over.remaining.writerTaskEvents, over.remaining.writerTaskBytes], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  // Event boundary: ordinary work, non-stop decisions and retries cannot take the final event.
  const at255 = withCounters({ taskEvents: 255, taskBytes: 0, findings: 0, decisions: 0 });
  rejects(at255, findingData('F-EVENT'), /Task event budget exhausted/);
  rejects(at255, decisionData('D-ADAPT', 'adapt'), /Task event budget exhausted/);
  rejects(at255, { type: 'retry', v: 1, phase: 1, claim, op: 'pure-retry-quota', writer: 'w', reason: 'lost', carry: 'none', invalidate: [], tree: '0'.repeat(40) }, /Task event budget exhausted/);
  const paused = apply(at255, entry(decisionData('D-PAUSE', 'pause')));
  assert.equal(paused.counters.taskEvents, 256);
  assert.equal(paused.counters.decisions, 1);
  assert.equal(paused.paused, true);
  rejects(paused, decisionData('D-PAUSE-2', 'propose-revision'), /Task event budget exhausted/);
  const proposed = apply(at255, entry(decisionData('D-PROPOSE', 'propose-revision')));
  assert.equal(proposed.counters.taskEvents, 256);
  assert.equal(proposed.paused, true);
  // Byte boundary: ordinary work stops at cap-reserve; a stop reason may use the reserved bytes up to the hard cap.
  const findingBytes = size(findingData('F-BYTE'));
  const ordinaryByteLimit = BYTE_CAP - BYTE_RESERVE;
  const byteFit = apply(withCounters({ taskEvents: 0, taskBytes: ordinaryByteLimit - findingBytes, findings: 0 }), entry(findingData('F-BYTE')));
  assert.equal(byteFit.counters.taskBytes, ordinaryByteLimit);
  rejects(withCounters({ taskBytes: ordinaryByteLimit - findingBytes + 1, findings: 0 }), findingData('F-BYTE'), /Task payload budget exhausted/);
  const pauseData = decisionData('D-BYTE', 'pause');
  const pauseBytes = size(pauseData);
  const stopAtByteCap = withCounters({ taskEvents: 255, taskBytes: BYTE_CAP - pauseBytes, findings: 0, decisions: 0 });
  rejects({ ...stopAtByteCap, counters: { ...stopAtByteCap.counters, taskEvents: 254 } }, findingData('F-BYTE-ORD'), /Task payload budget exhausted/);
  const stopped = apply(stopAtByteCap, entry(pauseData));
  assert.equal(stopped.counters.taskEvents, 256);
  assert.equal(stopped.counters.taskBytes, BYTE_CAP);
  rejects(withCounters({ taskEvents: 0, taskBytes: BYTE_CAP - pauseBytes + 1, decisions: 0 }), pauseData, /Task payload budget exhausted/);
  // Lifecycle events remain unmetered at the reserve boundary.
  const succeeded = { ...at255, tasks: loaded.tasks.map(task => ({ ...task, status: 'succeeded' as const, objectives: ['O1', 'O2'] })) };
  const submitted = apply(succeeded, entry({ type: 'submit', files: [], tree: loaded.tree, worker: 'quota-worker', handoff: 'done' }));
  assert.equal(submitted.stage, 'verify');
  assert.deepEqual(submitted.counters, at255.counters);
});
