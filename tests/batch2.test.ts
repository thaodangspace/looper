import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { phases } from '../scripts/plan/index.ts';
import { apply, currentPhaseId, phaseIdsOf, type Entry } from '../scripts/core/index.ts';
import { openLedger } from '../scripts/ledger/index.ts';

const cli = fileURLToPath(new URL('../scripts/cli/looper.ts', import.meta.url));
const PASS = JSON.stringify({ verdict: 'pass', checks: [{ name: 'fixture', result: 'pass' }], summary: 'Verified' });
const approval = JSON.stringify({ reason: 'fixture needed', approvedBy: 'user' });
const hex = (c: string) => c.repeat(64);
const tree = 'b'.repeat(40);

const planFor = (sections: [string, string][]) => ['# Sample', ...sections.map(([id, file]) =>
  `## Phase ${id} \u2014 Work ${id}\nFiles: ${file}\nVerification: run checks for ${file}`)].join('\n') + '\n';

function sandbox(t: TestContext, planText: string, starters: Record<string, string> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'looper-batch2-'));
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
  write('spec.md', 'Approved spec');
  for (const [name, content] of Object.entries({ 'a.txt': 'a0', 'b.txt': 'b0', 'c.txt': 'c0', 'draft': 'd0', ...starters })) write(name, content);
  git('add', 'plan.md', 'spec.md', 'a.txt', 'b.txt', 'c.txt', 'draft', ...Object.keys(starters));
  git('commit', '-qm', 'start');
  const init = () => call(['init', 'plan.md', 'spec.md']);
  return { cwd, git, write, call, init };
}

function finishPhase(s: ReturnType<typeof sandbox>, ticket: string, file: string) {
  const claimed = s.call(['claim', ticket, file]);
  assert.equal(claimed.action, 'implement');
  s.write(file, `${file} done`);
  const submitted = s.call(['submit', claimed.ticket, `w-${file}`], `done ${file}`);
  const approved = s.call(['review', submitted.ticket, `v-${file}`], PASS);
  assert.equal(approved.action, 'seal');
  s.git('add', '--', file);
  const sealed = s.call(['seal', approved.ticket]);
  assert.equal(sealed.action, 'commit');
  s.git('commit', '-qm', `phase ${file}`);
  return s.call(['record', sealed.ticket]);
}

test('stable phase ids: gaps and suffixes accepted in document order', () => {
  const ids = ['0', '1', '2', '2R', '3', '11', '11b'];
  const list = phases(planFor(ids.map((id, i) => [id, `f${i}.txt`] as [string, string])));
  assert.deepEqual(list.map(p => p.id), ids);
  assert.deepEqual(list.map(p => p.position), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(list.map(p => p.number), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(phases(planFor([['01', 'a'], ['2', 'b']])).map(p => p.id), ['1', '2']);
  assert.equal(phases(planFor([['1', 'a'], ['3', 'b']])).length, 2);
});

test('stable phase ids: duplicates, backward order and missing titles refused', () => {
  assert.throws(() => phases(planFor([['1', 'a'], ['1', 'b']])), /Duplicate phase id 1/);
  assert.throws(() => phases(planFor([['2R', 'a'], ['2r', 'b']])), /Duplicate phase id/);
  assert.throws(() => phases(planFor([['1', 'a'], ['01', 'b']])), /Duplicate phase id/);
  assert.throws(() => phases(planFor([['3', 'a'], ['2', 'b']])), /order goes backward.*3/);
  assert.throws(() => phases(planFor([['2R', 'a'], ['2', 'b']])), /order goes backward/);
  assert.throws(() => phases('# X\n## Phase 1 \u2014\nVerification: x\n'), /titled Phase/);
  assert.throws(() => phases('# X\n## Phase 1ABC \u2014 T\nVerification: x\n'), /valid id/);
  assert.throws(() => phases('# X\n## Phase 1 T\nVerification: x\n'), /titled Phase/);
});

test('stable ids run in order across processes and appear in receipts', t => {
  const s = sandbox(t, planFor([['0', 'a.txt'], ['1', 'b.txt'], ['2R', 'c.txt']]));
  const started = s.init();
  assert.equal(started.phase, 1);
  assert.equal(started.phaseId, '0');
  assert.equal(started.section.id, '0');
  assert.equal(s.call(['status']).phaseId, '0');
  let result = finishPhase(s, started.ticket, 'a.txt');
  assert.equal(result.phaseId, '1');
  result = finishPhase(s, result.ticket, 'b.txt');
  assert.equal(result.phaseId, '2R');
  result = finishPhase(s, result.ticket, 'c.txt');
  assert.equal(result.action, 'complete');
  const status = s.call(['status']);
  assert.deepEqual(status.commits.map((c: any) => c.phaseId), ['0', '1', '2R']);
  assert.deepEqual(status.commits.map((c: any) => c.phase), [1, 2, 3]);
});

const entry = (ticket: string, data: unknown): Entry => ({ ticket, date: '2026-01-01', data: data as Entry['data'] });

test('old number-only ledgers replay with derived ids; pure extend and amend', () => {
  const head = 'a'.repeat(40);
  let run = apply(undefined, entry('t0', { type: 'init', root: '/tmp/x', branch: 'main', head,
    plan: '/tmp/x/plan.md', spec: null, digest: hex('c'), count: 2 }));
  assert.deepEqual(phaseIdsOf(run), ['1', '2']);
  assert.equal(currentPhaseId(run), '1');
  run = apply(run, entry('t1', { type: 'claim', scope: ['a.txt'] }));
  run = apply(run, entry('t2', { type: 'retry', reason: 'writer stopped' }));
  run = apply(run, entry('t3', { type: 'extend', added: ['b.txt'], reason: 'fixture', approvedBy: 'user' }));
  assert.deepEqual(run.scope, ['a.txt', 'b.txt']);
  assert.equal(run.extensions[0].reason, 'fixture');
  run = apply(run, entry('t4', { type: 'claim', scope: ['a.txt', 'b.txt'] }));
  assert.equal(run.attempt, 2);
  run = apply(run, entry('t5', { type: 'submit', worker: 'w', handoff: 'done', files: ['a.txt', 'b.txt'], tree }));
  run = apply(run, entry('t6', { type: 'review', verifier: 'v',
    report: { verdict: 'pass', checks: [{ name: 'x', result: 'pass' }], summary: 'ok' } }));
  run = apply(run, entry('t7', { type: 'seal' }));
  run = apply(run, entry('t8', { type: 'record', head: 'd'.repeat(40) }));
  assert.equal(run.commits[0].phaseId, '1');
  assert.deepEqual(run.extensions, []);
  assert.equal(currentPhaseId(run), '2');
  // Insert 2R before the current phase 2.
  const amended = apply(run, entry('t9', { type: 'amend', reason: 'repair inserted', approvedBy: 'user',
    oldDigest: hex('c'), newDigest: hex('e'), plan: '/tmp/x/plan.md', spec: null, count: 3,
    phaseIds: ['1', '2R', '2'], sectionDigests: [hex('1'), hex('2'), hex('3')],
    previousSectionDigests: [hex('1'), hex('3')], changed: ['2R'] }));
  assert.equal(currentPhaseId(amended), '2R');
  assert.equal(amended.phase, 2);
  assert.equal(amended.commits.length, 1);
  assert.equal(amended.input.count, 3);
  // Removing the current pending phase moves the pointer to the next one.
  const removal = entry('t9b', { type: 'amend', reason: 'repair dropped', approvedBy: 'user',
    oldDigest: hex('e'), newDigest: hex('a'), plan: '/tmp/x/plan.md', spec: null, count: 2,
    phaseIds: ['1', '2'], sectionDigests: [hex('1'), hex('3')],
    previousSectionDigests: [hex('1'), hex('2'), hex('3')], changed: ['2R'] });
  const extended = apply(amended, entry('ex', { type: 'extend', added: ['b.txt'], reason: 'fixture', approvedBy: 'user' }));
  const claimed = apply(amended, entry('cl', { type: 'claim', scope: ['a.txt'] }));
  for (const active of [extended, claimed]) assert.throws(() => apply(active, removal), /Cannot replace current phase/);
  assert.throws(() => apply({ ...claimed, stage: 'blocked', attempt: 4 }, removal), /blocked/);
  for (const stage of ['complete', 'abandoned'] as const) assert.throws(() => apply({ ...amended, stage }, removal), /No active run/);
  const removed = apply(amended, removal);
  assert.deepEqual(removed.extensions, []);
  assert.equal(currentPhaseId(removed), '2');
  assert.equal(removed.phase, 2);
  assert.equal(removed.attempt, 0);
  assert.equal(removed.commits.length, 1);
  assert.throws(() => apply(amended, entry('t10', { type: 'amend', reason: 'rewrite history', approvedBy: 'user',
    oldDigest: hex('e'), newDigest: hex('f'), plan: '/tmp/x/plan.md', spec: null, count: 3,
    phaseIds: ['1', '2R', '2'], sectionDigests: [hex('9'), hex('2'), hex('3')],
    previousSectionDigests: [hex('1'), hex('2'), hex('3')], changed: ['1'] })), /Completed phase 1.*immutable/);
});

test('extend before the first claim must be included in that claim (pure)', () => {
  let run = apply(undefined, entry('p0', { type: 'init', root: '/tmp/x', branch: 'main', head: 'a'.repeat(40),
    plan: '/tmp/x/plan.md', spec: null, digest: hex('c'), count: 1 }));
  run = apply(run, entry('p1', { type: 'extend', added: ['b.txt'], reason: 'needed', approvedBy: 'user' }));
  assert.equal(run.scope, undefined);
  assert.throws(() => apply(run, entry('p2', { type: 'claim', scope: ['a.txt'] })), /must include extended/);
  run = apply(run, entry('p3', { type: 'claim', scope: ['a.txt', 'b.txt'] }));
  assert.equal(run.stage, 'working');
});

test('extend in ready widens scope for the next claim and persists after restart', t => {
  const s = sandbox(t, planFor([['1', 'a.txt'], ['2', 'draft']]));
  const started = s.init();
  s.call(['claim', started.ticket, 'a.txt']);
  s.write('a.txt', 'a work');
  const ready = s.call(['retry', s.call(['status']).ticket], 'writer stopped; one more file needed');
  assert.equal(ready.stage, 'ready');
  // An undeclared file is still refused, and already-claimed files cannot be re-added.
  s.call(['claim', ready.ticket, 'a.txt', 'c.txt'], '', /change scope/);
  s.call(['extend', ready.ticket, 'a.txt'], approval, /already in scope|only add/);
  for (const invalid of ['plain text', 'null', '{"reason":"fixture"}', '{"reason":"fixture","approvedBy":null}']) {
    s.call(['extend', ready.ticket, 'c.txt'], invalid, /JSON|Expected|Invalid|text/i);
  }
  const extended = s.call(['extend', ready.ticket, 'c.txt'], approval);
  assert.equal(extended.action, 'claim');
  assert.deepEqual(extended.scope, ['a.txt', 'c.txt']);
  assert.equal(extended.attempt, 1);
  assert.equal(extended.extensions[0].reason.includes('fixture'), true);
  const status = s.call(['status']);
  assert.deepEqual(status.extensions[0].added, ['c.txt']);
  assert.equal(status.extensions[0].phaseId, '1');
  // The claim must include the extended file; earlier work on a.txt is kept.
  s.call(['claim', status.ticket, 'a.txt'], '', /change scope/);
  const claimed = s.call(['claim', status.ticket, 'a.txt', 'c.txt']);
  assert.equal(claimed.action, 'implement');
  assert.equal(claimed.attempt, 2);
  s.write('c.txt', 'fixture');
  const submitted = s.call(['submit', claimed.ticket, 'w1'], 'extended work');
  assert.deepEqual(submitted.candidate.files, ['a.txt', 'c.txt']);
});

test('extend is permitted while working and refuses ignored, duplicate and empty additions', t => {
  const s = sandbox(t, planFor([['1', 'a.txt'], ['2', 'draft']]), { '.gitignore': 'hidden\n' });
  const started = s.init();
  const claimed = s.call(['claim', started.ticket, 'a.txt']);
  s.write('a.txt', 'work');
  const extended = s.call(['extend', claimed.ticket, 'c.txt'], JSON.stringify({ reason: 'late fixture', approvedBy: 'user' }));
  assert.equal(extended.stage, 'working');
  assert.deepEqual(extended.scope, ['a.txt', 'c.txt']);
  assert.equal(extended.extensions[0].approvedBy, 'user');
  s.call(['extend', extended.ticket, 'hidden'], approval, /Ignored paths/);
  s.call(['extend', extended.ticket, 'c.txt', 'c.txt'], 'duplicate in list', /Duplicate path/);
  s.call(['extend', extended.ticket], 'no files', /at least one FILE/);
  // Writer can finish the widened scope without a new claim.
  s.write('c.txt', 'fixture');
  assert.equal(s.call(['submit', extended.ticket, 'w1'], 'done').action, 'verify');
});

test('extend after seal (committing) is refused', t => {
  const s = sandbox(t, planFor([['1', 'a.txt'], ['2', 'draft']]));
  const started = s.init();
  const claimed = s.call(['claim', started.ticket, 'a.txt']);
  s.write('a.txt', 'work');
  const submitted = s.call(['submit', claimed.ticket, 'w1'], 'done');
  const approved = s.call(['review', submitted.ticket, 'v1'], PASS);
  s.git('add', '--', 'a.txt');
  const sealed = s.call(['seal', approved.ticket]);
  assert.equal(sealed.action, 'commit');
  s.call(['extend', sealed.ticket, 'c.txt'], 'too late', /Cannot extend while committing/);
});

test('amend inserts 2R after completed phase 2; preview, digest gate and receipts', t => {
  const plan = planFor([['1', 'a.txt'], ['2', 'b.txt'], ['3', 'draft']]);
  const s = sandbox(t, plan);
  let result = finishPhase(s, s.init().ticket, 'a.txt');
  result = finishPhase(s, result.ticket, 'b.txt');
  assert.equal(result.phaseId, '3');
  const beforeTicket = result.ticket;
  const amendedPlan = plan.replace('## Phase 3', '## Phase 2R \u2014 Repair found in review\nFiles: c.txt\nVerification: rerun the repair checks\n## Phase 3');
  s.write('plan.md', amendedPlan);
  // An unapproved edit still stops the run.
  s.call(['next'], '', /Plan or spec changed/);
  const preview = s.call(['amend-preview']);
  assert.notEqual(preview.digest, s.call(['status']).input.digest);
  assert.deepEqual(preview.changedPhaseIds, ['2R']);
  assert.equal(preview.phases.find((p: any) => p.id === '2R').change, 'added');
  assert.equal(preview.phases.find((p: any) => p.id === '3').change, 'unchanged');
  s.call(['amend', beforeTicket], JSON.stringify({ reason: 'repair', approvedBy: 'user', digest: hex('0') }), /digest mismatch/);
  const amended = s.call(['amend', beforeTicket], JSON.stringify({ reason: 'repair phase inserted after review', approvedBy: 'user', digest: preview.digest }));
  assert.equal(amended.action, 'claim');
  assert.equal(amended.phaseId, '2R');
  assert.equal(amended.phase, 3);
  assert.equal(s.call(['status']).commits.length, 2);
  assert.equal(s.call(['status']).input.digest, preview.digest);
  assert.equal(s.call(['amend-preview']).digest, preview.digest);
  // Deterministic replay: reload the ledger in-process and compare identity.
  const db = openLedger(join(s.cwd, '.git'), false);
  t.after(() => db.close());
  const replayed = db.load()!;
  assert.equal(currentPhaseId(replayed), '2R');
  assert.deepEqual(replayed.commits.map(c => c.phaseId), ['1', '2']);
  assert.equal(replayed.input.digest, preview.digest);
  result = finishPhase(s, amended.ticket, 'c.txt');
  assert.equal(result.phaseId, '3');
  result = finishPhase(s, result.ticket, 'draft');
  assert.equal(result.action, 'complete');
  assert.deepEqual(s.call(['status']).commits.map((c: any) => c.phaseId), ['1', '2', '2R', '3']);
});

test('amend refuses edits to a completed phase and leaves the ledger untouched', t => {
  const plan = planFor([['1', 'a.txt'], ['2', 'draft']]);
  const s = sandbox(t, plan);
  const done = finishPhase(s, s.init().ticket, 'a.txt');
  s.write('plan.md', plan.replace('Verification: run checks for a.txt', 'Verification: rewritten after completion'));
  const preview = s.call(['amend-preview']);
  assert.deepEqual(preview.changedPhaseIds, ['1']);
  const ticketBefore = s.call(['status']).ticket;
  s.call(['amend', done.ticket], JSON.stringify({ reason: 'rewrite', approvedBy: 'user', digest: preview.digest }), /Completed phase 1/);
  assert.equal(s.call(['status']).ticket, ticketBefore);
});

test('amend of the current phase invalidates its review but keeps the attempt count', t => {
  const plan = planFor([['1', 'a.txt'], ['2', 'draft']]);
  const s = sandbox(t, plan);
  const started = s.init();
  let claimed = s.call(['claim', started.ticket, 'a.txt']);
  s.write('a.txt', 'first try');
  const ready = s.call(['retry', claimed.ticket], 'writer stopped');
  claimed = s.call(['claim', ready.ticket, 'a.txt']);
  assert.equal(claimed.attempt, 2);
  s.write('a.txt', 'second try');
  const submitted = s.call(['submit', claimed.ticket, 'w2'], 'done');
  const approved = s.call(['review', submitted.ticket, 'v2'], PASS);
  assert.equal(approved.action, 'seal');
  s.write('plan.md', plan.replace('Verification: run checks for a.txt', 'Verification: run checks for a.txt plus negative control'));
  const preview = s.call(['amend-preview']);
  assert.deepEqual(preview.changedPhaseIds, ['1']);
  const amended = s.call(['amend', approved.ticket], JSON.stringify({ reason: 'verification strengthened', approvedBy: 'user', digest: preview.digest }));
  assert.equal(amended.action, 'claim');
  assert.equal(amended.attempt, 2);
  assert.equal(amended.candidate, undefined);
  assert.equal(amended.review, undefined);
  // Files and attempt budget survive: the next claim is attempt 3 of 4.
  const again = s.call(['claim', amended.ticket, 'a.txt']);
  assert.equal(again.attempt, 3);
  s.write('a.txt', 'final try');
  const resubmitted = s.call(['submit', again.ticket, 'w3'], 'done again');
  const reapproved = s.call(['review', resubmitted.ticket, 'v3'], PASS);
  assert.equal(reapproved.action, 'seal');
  s.write('spec.md', 'Revised spec');
  const spec = s.call(['amend-preview']);
  assert.deepEqual(spec.changedPhaseIds, []);
  const revised = s.call(['amend', reapproved.ticket], JSON.stringify({ reason: 'spec change', approvedBy: 'user', digest: spec.digest }));
  assert.equal(revised.action, 'claim');
  assert.equal(revised.attempt, 3);
});

test('amend is refused while committing', t => {
  const plan = planFor([['1', 'a.txt'], ['2', 'draft']]);
  const s = sandbox(t, plan);
  const started = s.init();
  const claimed = s.call(['claim', started.ticket, 'a.txt']);
  s.write('a.txt', 'work');
  const submitted = s.call(['submit', claimed.ticket, 'w1'], 'done');
  const approved = s.call(['review', submitted.ticket, 'v1'], PASS);
  s.git('add', '--', 'a.txt');
  const sealed = s.call(['seal', approved.ticket]);
  s.write('plan.md', plan.replace('check for a.txt', 'check'));
  const preview = s.call(['amend-preview']);
  s.call(['amend', sealed.ticket], JSON.stringify({ reason: 'late change', approvedBy: 'user', digest: preview.digest }), /committing/);
});

const manifest = (files: string[], expect: string, checks: [string, string][]) => ({
  version: 1, files,
  objectives: [{ id: 'O1', requirement: 'FR1', accept: 'Objective holds.', checks: checks.map(c => c[0]) }],
  checks: checks.map(([id, kind], i) => ({ id, kind, expect: i === 0 ? expect : 'Passes.' })),
  limits: { tasks: 6, starts: 8, adaptations: 2 },
});
const adaptivePlan = (secondExpect = 'Integrated pass.') => {
  const m1 = manifest(['a.txt'], 'Unused', [['C1', 'test']]);
  const m2 = manifest(['b.txt'], secondExpect, [['C2', 'suite'], ['C3', 'integrated-review']]);
  return `# Adaptive\n## Phase 0 \u2014 Probe\n\`\`\`looper-phase\n${JSON.stringify(m1)}\n\`\`\`\nVerification: run probe\n`
    + `## Phase 1 \u2014 Integrate\n\`\`\`looper-phase\n${JSON.stringify(m2)}\n\`\`\`\nVerification: run suite\n`;
};

test('adaptive mode refuses extend, and amend recomputes the contract for pending phases', t => {
  const s = sandbox(t, adaptivePlan());
  const started = s.call(['init', '--adaptive', 'plan.md', 'spec.md']);
  assert.equal(started.phaseId, '0');
  assert.equal(started.mode, 'adaptive');
  const claimed = s.call(['claim', started.ticket]);
  assert.equal(claimed.action, 'implement');
  s.call(['extend', claimed.ticket, 'c.txt'], 'widen it', /refused in adaptive.*amend/);
  const revised = adaptivePlan('Integrated pass, revised expectation.');
  s.write('plan.md', revised);
  const preview = s.call(['amend-preview']);
  assert.deepEqual(preview.changedPhaseIds, ['1']);
  assert.ok(preview.contract);
  assert.notEqual(preview.contract, started.contract);
  const amended = s.call(['amend', claimed.ticket], JSON.stringify({ reason: 'revise pending manifest', approvedBy: 'user', digest: preview.digest }));
  assert.equal(amended.mode, 'adaptive');
  assert.equal(amended.contract, preview.contract);
  assert.equal(amended.phaseId, '0');
  assert.equal(amended.stage, 'ready');
  const second = s.call(['claim', amended.ticket]);
  s.write('a.txt', 'preserved');
  const revise = (files: string[], failure?: RegExp) => {
    s.write('plan.md', revised.replace('["a.txt"]', JSON.stringify(files)));
    const { digest } = s.call(['amend-preview']);
    return s.call(['amend', second.ticket], JSON.stringify({ reason: 'scope', approvedBy: 'user', digest }), failure);
  };
  revise(['c.txt'], /outside the claimed scope/);
  const widened = revise(['a.txt', 'c.txt']);
  const reclaimed = s.call(['claim', widened.ticket]);
  assert.deepEqual(reclaimed.scope, ['a.txt', 'c.txt']);
  assert.equal(reclaimed.attempt, 3);
  assert.match(s.git('diff', '--', 'a.txt'), /preserved/);
});

test('adaptive amend changing the current manifest resets tasks but keeps attempts (pure)', () => {
  const m = (expect: string) => ({ version: 1, files: ['a.txt'],
    objectives: [{ id: 'O1', requirement: 'FR1', accept: 'Holds.', checks: ['C1'] }],
    checks: [{ id: 'C1', kind: 'test', expect }], limits: { tasks: 6, starts: 8, adaptations: 2 } });
  let run = apply(undefined, entry('a0', { type: 'init', root: '/tmp/x', branch: 'main', head: 'a'.repeat(40),
    plan: '/tmp/x/plan.md', spec: null, digest: hex('c'), count: 1, mode: 'adaptive', protocol: 1,
    contract: hex('d'), manifests: [m('one')], phaseIds: ['0'], sectionDigests: [hex('1')] }));
  run = apply(run, entry('a1', { type: 'claim', v: 1, scope: ['a.txt'], claim: 'cl1', baseTree: tree }));
  assert.equal(run.attempt, 1);
  assert.throws(() => apply(run, entry('a2', { type: 'extend', added: ['b.txt'], reason: 'x', approvedBy: 'user' })), /amend/);
  const batch = { type: 'tasks-added', v: 1, phase: 1, claim: 'cl1', op: 'batch1', finding: null,
    tasks: [{ id: 'T1', kind: 'edit', objectives: ['O1'], paths: ['a.txt'], outcome: 'Updated', depends: [], finding: null }] } as const;
  run = apply(run, entry('a2b', batch));
  const amended = apply(run, entry('a3', { type: 'amend', reason: 'manifest revised', approvedBy: 'user',
    oldDigest: hex('c'), newDigest: hex('e'), plan: '/tmp/x/plan.md', spec: null, count: 1,
    phaseIds: ['0'], sectionDigests: [hex('2')], previousSectionDigests: [hex('1')], changed: ['0'],
    manifests: [m('two')], contract: hex('f') }));
  assert.equal(amended.stage, 'ready');
  assert.equal(amended.attempt, 1);
  assert.deepEqual(amended.tasks, []);
  assert.deepEqual(amended.counters, run.counters);
  const fresh = apply(amended, entry('a4', { type: 'claim', v: 1, scope: ['a.txt'], claim: 'cl2', baseTree: tree }));
  const added = apply(fresh, entry('a5', { ...batch, claim: 'cl2', op: 'batch2' }));
  assert.equal(added.counters.tasks, 2);
  assert.equal(amended.input.contract, hex('f'));
  assert.equal(currentPhaseId(amended), '0');
});
