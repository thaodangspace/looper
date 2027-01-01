import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { phases } from '../scripts/plan/index.ts';
import { HANDOFF_LIMIT, HANDOFF_TOTAL_LIMIT, text } from '../scripts/evidence/index.ts';
import { apply, currentKind, dependsOnOf, handoffsFor, phaseKindsOf, type Entry } from '../scripts/core/index.ts';
import { event } from '../scripts/protocol/index.ts';

const cli = fileURLToPath(new URL('../scripts/cli/looper.ts', import.meta.url));
const PASS = JSON.stringify({ verdict: 'pass', checks: [{ name: 'fixture', result: 'pass' }], summary: 'Verified' });
const FAIL = JSON.stringify({ verdict: 'fail', checks: [{ name: 'fixture', result: 'fail' }], summary: 'Probe inconclusive' });
const hex = (c: string) => c.repeat(64);
const tree = 'b'.repeat(40);

const section = (id: string, file: string, extra = '') =>
  `## Phase ${id} \u2014 Work ${id}\n${extra ? `${extra}\n` : ''}Files: ${file}\nVerification: run checks for ${file}`;
const planFor = (sections: string[]) => `# Sample\n${sections.join('\n')}\n`;

function sandbox(t: TestContext, planText: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'looper-batch3-'));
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
  for (const [name, content] of Object.entries({ 'a.txt': 'a0', 'b.txt': 'b0', 'c.txt': 'c0', 'd.txt': 'd0' })) write(name, content);
  git('add', 'plan.md', 'spec.md', 'a.txt', 'b.txt', 'c.txt', 'd.txt');
  git('commit', '-qm', 'start');
  const init = () => call(['init', 'plan.md', 'spec.md']);
  return { cwd, git, write, call, init };
}

function finishChange(s: ReturnType<typeof sandbox>, ticket: string, file: string, handoff = `done ${file}`) {
  const claimed = s.call(['claim', ticket, file]);
  assert.equal(claimed.action, 'implement');
  assert.equal(claimed.kind, 'change');
  s.write(file, `${file} done`);
  const submitted = s.call(['submit', claimed.ticket, `w-${file}`], handoff);
  const approved = s.call(['review', submitted.ticket, `v-${file}`], PASS);
  assert.equal(approved.action, 'seal');
  s.git('add', '--', file);
  const sealed = s.call(['seal', approved.ticket]);
  assert.equal(sealed.action, 'commit');
  s.git('commit', '-qm', `phase ${file}`);
  return s.call(['record', sealed.ticket]);
}

function finishEvidence(s: ReturnType<typeof sandbox>, ticket: string, handoff = 'probe report') {
  const claimed = s.call(['claim', ticket]);
  assert.equal(claimed.action, 'implement');
  assert.equal(claimed.kind, 'evidence');
  assert.deepEqual(claimed.scope, []);
  const submitted = s.call(['submit', claimed.ticket, `w-${claimed.phaseId}`], handoff);
  assert.deepEqual(submitted.candidate.files, []);
  const approved = s.call(['review', submitted.ticket, `v-${claimed.phaseId}`], PASS);
  assert.equal(approved.action, 'record');
  return s.call(['record', approved.ticket]);
}

const gateApproval = (decision = 'User approved the deployment') =>
  JSON.stringify({ approved: true, decision, approvedBy: 'user' });

test('plan parser: Kind and Depends on forms, defaults and prose compatibility', () => {
  const plain = phases(planFor([section('1', 'a.txt'), section('2', 'b.txt', 'Kind: change\nDepends on: 1')]));
  assert.equal(plain[0].kind, 'change');
  assert.deepEqual(plain[0].dependsOn, []);
  assert.equal(plain[1].kind, 'change');
  assert.deepEqual(plain[1].dependsOn, ['1']);

  for (const form of ['Kind: evidence', '**Kind**: gate', '- **Kind:** evidence', '* Kind: gate', '  - `Kind:` evidence']) {
    const booked = phases(planFor([section('1', 'a.txt', form)]));
    assert.equal(booked[0].kind, form.includes('gate') ? 'gate' : 'evidence', form);
  }
  for (const form of ['Depends on: 1', '- **Depends on**: 1', '**Depends on:** 1', '`Depends on:` 1', 'Depends on: 1.']) {
    const booked = phases(planFor([section('1', 'a.txt'), section('2', 'b.txt', form)]));
    assert.deepEqual(booked[1].dependsOn, ['1'], form);
  }
  // Suffix ids, whitespace separators and case-insensitive suffix matching.
  const suffixed = phases(planFor([section('1', 'a.txt'), section('2R', 'b.txt'), section('3', 'c.txt', 'Depends on: 1 2r')]));
  assert.deepEqual(suffixed[2].dependsOn, ['1', '2r']);
  // Older prose dependency lines stay prose rather than breaking the pin.
  const prose = phases(planFor([section('1', 'a.txt'), section('2', 'b.txt', 'Depends on: Phase 1 interface and defaults')]));
  assert.deepEqual(prose[1].dependsOn, []);
  // Fenced examples are not declarations.
  const fenced = phases(planFor([section('1', 'a.txt', '```md\nKind: gate\nDepends on: 9\n```')]));
  assert.equal(fenced[0].kind, 'change');
  assert.deepEqual(fenced[0].dependsOn, []);
});

test('plan parser: invalid Kind, duplicate fields and unknown/later/self dependencies refused', () => {
  assert.throws(() => phases(planFor([section('1', 'a.txt', 'Kind: publish')])), /Invalid Kind.*Phase 1.*change, evidence or gate/);
  assert.throws(() => phases(planFor([section('1', 'a.txt', 'Kind:')])), /Invalid Kind/);
  assert.throws(() => phases(planFor([section('1', 'a.txt', 'Kind: change\nKind: evidence')])), /Phase 1.*more than one Kind/);
  assert.throws(() => phases(planFor([section('1', 'a.txt'), section('2', 'b.txt', 'Depends on: 1\nDepends on: 1')])), /more than one Depends on/);
  assert.throws(() => phases(planFor([section('1', 'a.txt'), section('2', 'b.txt', 'Depends on: 1, 1')])), /Duplicate dependency/);
  assert.throws(() => phases(planFor([section('1', 'a.txt'), section('2', 'b.txt', 'Depends on: 1,')])), /Malformed Depends on/);
  assert.throws(() => phases(planFor([section('1', 'a.txt'), section('2', 'b.txt', 'Depends on: 9')])), /Phase 2.*Depends on unknown phase 9/);
  assert.throws(() => phases(planFor([section('1', 'a.txt', 'Depends on: 2'), section('2', 'b.txt')])), /Phase 1.*Depends on later phase 2/);
  assert.throws(() => phases(planFor([section('1', 'a.txt', 'Depends on: 1')])), /Depends on later phase 1/);
});

test('handoff limit is 8 KiB with the size in the error; other fields stay at 2,000 bytes', () => {
  assert.equal(HANDOFF_LIMIT, 8192);
  assert.equal(text('x'.repeat(8192), HANDOFF_LIMIT).length, 8192);
  assert.throws(() => text('x'.repeat(8193), HANDOFF_LIMIT), /at most 8192 bytes \(got 8193 bytes\)/);
  assert.throws(() => text('x'.repeat(2001)), /at most 2000 bytes \(got 2001 bytes\)/);
  // The protocol event for submit applies the handoff limit.
  const ok = event({ type: 'submit', worker: 'w', handoff: 'y'.repeat(8192), files: [], tree });
  assert.equal(ok.type, 'submit');
  assert.throws(() => event({ type: 'submit', worker: 'w', handoff: 'y'.repeat(8193), files: [], tree }), /at most 8192 bytes \(got 8193 bytes\)/);
});

test('shipped templates parse and divide the implementer handoff into four sections', () => {
  const draft = readFileSync(new URL('../templates/impl.md', import.meta.url), 'utf8');
  assert.throws(() => phases(draft), /inactive plan/);
  const ready = phases(draft.replace('status: draft', 'status: ready'));
  assert.deepEqual(ready.map(p => p.kind), ['change', 'change']);
  assert.deepEqual(ready[1].dependsOn, ['1']);
  const brief = readFileSync(new URL('../templates/implementer.md', import.meta.url), 'utf8');
  for (const heading of ['Public names and defaults:', 'Deviations:', 'Facts for later phases:', 'Checks that ran:']) {
    assert.ok(brief.includes(heading), heading);
  }
});

test('evidence first and last, gate in the middle: no commits for evidence/gate, HEAD chain intact', t => {
  const plan = planFor([
    section('0', 'a.txt', 'Kind: evidence'),
    section('1', 'a.txt'),
    section('2', 'b.txt', 'Kind: gate'),
    section('3', 'c.txt', 'Kind: evidence'),
  ]);
  const s = sandbox(t, plan);
  const initialHead = s.git('rev-parse', 'HEAD');
  const started = s.init();
  assert.equal(started.action, 'claim');
  assert.equal(started.kind, 'evidence');
  assert.equal(started.section.kind, 'evidence');
  // An evidence claim takes no files.
  s.call(['claim', started.ticket, 'a.txt'], '', /no files/);
  const claimed = s.call(['claim', started.ticket]);
  assert.equal(claimed.action, 'implement');
  assert.deepEqual(claimed.scope, []);
  // A changed file refuses submission and inspect.
  s.write('a.txt', 'drift');
  s.call(['submit', claimed.ticket, 'w0'], 'probe', /tree changed/);
  s.call(['next'], '', /tree changed/);
  s.write('a.txt', 'a0');
  const submitted = s.call(['submit', claimed.ticket, 'w0'], 'e'.repeat(8192));
  assert.deepEqual(submitted.candidate.files, []);
  assert.equal(submitted.candidate.tree, s.git('rev-parse', 'HEAD^{tree}'));
  // Drift after submission refuses review too.
  s.write('a.txt', 'drift2');
  s.call(['review', submitted.ticket, 'v0'], PASS, /tree changed/);
  s.write('a.txt', 'a0');
  const approved = s.call(['review', submitted.ticket, 'v0'], PASS);
  assert.equal(approved.action, 'record');
  s.call(['seal', approved.ticket], '', /never seal|do not seal/);
  assert.equal(s.call(['next']).action, 'record');
  const afterEvidence = s.call(['record', approved.ticket]);
  assert.equal(afterEvidence.phaseId, '1');
  assert.equal(s.git('rev-parse', 'HEAD'), initialHead);
  assert.equal(s.git('rev-list', '--count', 'HEAD'), '1');
  let status = s.call(['status']);
  assert.equal(status.commits[0].kind, 'evidence');
  assert.equal(status.commits[0].head, initialHead);
  assert.equal(status.commits[0].report, 'Verified');

  const afterChange = finishChange(s, afterEvidence.ticket, 'a.txt', 'change handoff');
  assert.equal(afterChange.phaseId, '2');
  assert.equal(afterChange.kind, 'gate');
  const changeHead = s.git('rev-parse', 'HEAD');
  assert.equal(s.git('rev-parse', 'HEAD^'), initialHead);

  // The gate stops here in both policies: resume still returns await-user,
  // and only an explicit approval record advances it (never a denial).
  assert.equal(s.call(['next']).action, 'await-user');
  s.call(['claim', afterChange.ticket, 'b.txt'], '', /cannot be claimed/);
  const gateTicket = s.call(['status']).ticket;
  s.call(['record', gateTicket], '', /explicit user approval/);
  s.call(['record', gateTicket], JSON.stringify({ approved: false, decision: 'No', approvedBy: 'user' }), /denied/);
  for (const raw of ['denied: do not deploy', 'No', 'maybe', 'yes']) {
    s.call(['record', gateTicket], raw, /JSON object/);
  }
  s.call(['record', gateTicket], JSON.stringify({ decision: 'go', approvedBy: 'user' }), /approved: true/);
  assert.equal(s.call(['status']).ticket, gateTicket);
  assert.equal(s.call(['next']).action, 'await-user');
  const afterGate = s.call(['record', gateTicket], gateApproval());
  assert.equal(afterGate.phaseId, '3');
  assert.equal(afterGate.kind, 'evidence');
  assert.equal(s.git('rev-parse', 'HEAD'), changeHead);
  status = s.call(['status']);
  assert.equal(status.commits[2].kind, 'gate');
  assert.equal(status.commits[2].decision, 'User approved the deployment');
  assert.equal(status.commits[2].handoff, 'User approved the deployment');
  assert.ok(status.commits[2].date);

  const done = finishEvidence(s, afterGate.ticket, 'final probe');
  assert.equal(done.action, 'complete');
  assert.equal(s.git('rev-parse', 'HEAD'), changeHead);
  status = s.call(['status']);
  assert.deepEqual(status.commits.map((c: any) => c.kind), ['evidence', undefined, 'gate', 'evidence']);
  assert.deepEqual(status.commits.map((c: any) => c.head), [initialHead, changeHead, changeHead, changeHead]);
});

test('failed evidence reviews repair within budget, then block; they never pass', t => {
  const s = sandbox(t, planFor([section('1', 'a.txt', 'Kind: evidence'), section('2', 'b.txt')]));
  let ticket = s.init().ticket;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const claimed = s.call(['claim', ticket]);
    assert.equal(claimed.attempt, attempt);
    const submitted = s.call(['submit', claimed.ticket, `w${attempt}`], 'probe');
    const reviewed = s.call(['review', submitted.ticket, `v${attempt}`], FAIL);
    ticket = reviewed.ticket;
    if (attempt < 4) {
      assert.equal(reviewed.action, 'claim');
      assert.equal(reviewed.feedback, 'Probe inconclusive');
    }
  }
  assert.equal(s.call(['status']).stage, 'blocked');
  assert.equal(s.call(['next']).action, 'blocked');
  assert.equal(s.call(['status']).commits.length, 0);
});

test('an 8 KiB change handoff is accepted and 8 KiB+1 refused without advancing; other fields keep 2,000 bytes', t => {
  const s = sandbox(t, planFor([section('1', 'a.txt'), section('2', 'b.txt')]));
  const claimed = s.call(['claim', s.init().ticket, 'a.txt']);
  s.write('a.txt', 'work');
  s.call(['submit', claimed.ticket, 'w1'], 'x'.repeat(8193), /at most 8192 bytes \(got 8193 bytes\)/);
  assert.equal(s.call(['status']).ticket, claimed.ticket);
  assert.equal(s.call(['status']).stage, 'working');
  const submitted = s.call(['submit', claimed.ticket, 'w1'], 'x'.repeat(8192));
  assert.equal(submitted.candidate.handoff.length, 8192);
  const longSummary = JSON.stringify({ verdict: 'pass', checks: [{ name: 'fixture', result: 'pass' }], summary: 's'.repeat(2001) });
  s.call(['review', submitted.ticket, 'v1'], longSummary, /at most 2000 bytes \(got 2001 bytes\)/);
  assert.equal(s.call(['status']).ticket, submitted.ticket);
  const approved = s.call(['review', submitted.ticket, 'v1'], PASS);
  s.git('add', '--', 'a.txt');
  const sealed = s.call(['seal', approved.ticket]);
  s.git('commit', '-qm', 'phase 1');
  assert.equal(s.call(['record', sealed.ticket]).phaseId, '2');
});

test('next returns dependency handoffs plus the last handoff, keeping previous for compatibility', t => {
  const plan = planFor([section('1', 'a.txt'), section('2', 'b.txt'), section('3', 'c.txt', 'Depends on: 1')]);
  const s = sandbox(t, plan);
  const afterFirst = finishChange(s, s.init().ticket, 'a.txt', 'H1 alpha defaults');
  assert.deepEqual(afterFirst.handoffs.map((h: any) => h.phaseId), ['1']);
  assert.deepEqual(afterFirst.handoffOmitted, []);
  const afterSecond = finishChange(s, afterFirst.ticket, 'b.txt', 'H2 beta names');
  assert.equal(afterSecond.phaseId, '3');
  assert.deepEqual(afterSecond.section.dependsOn, ['1']);
  assert.deepEqual(afterSecond.handoffs.map((h: any) => h.phaseId), ['1', '2']);
  assert.deepEqual(afterSecond.handoffs.map((h: any) => h.handoff), ['H1 alpha defaults', 'H2 beta names']);
  assert.deepEqual(afterSecond.handoffOmitted, []);
  assert.equal(afterSecond.previous.phaseId, '2');
  assert.equal(afterSecond.previous.handoff, 'H2 beta names');
  const done = finishChange(s, afterSecond.ticket, 'c.txt', 'H3 gamma');
  assert.equal(done.action, 'complete');
});

test('dependency handoffs stop at the total limit, name the omitted phases and never truncate', t => {
  const big = (n: number) => `${n}:` + 'x'.repeat(7996) + `:${n}`;
  assert.equal(Buffer.byteLength(big(1)), 8000);
  assert.ok(8000 * 2 <= HANDOFF_TOTAL_LIMIT && 8000 * 3 > HANDOFF_TOTAL_LIMIT);
  const plan = planFor([
    section('1', 'a.txt'), section('2', 'b.txt'), section('3', 'c.txt'),
    section('4', 'd.txt', 'Depends on: 1, 2, 3'),
  ]);
  const s = sandbox(t, plan);
  let result = finishChange(s, s.init().ticket, 'a.txt', big(1));
  result = finishChange(s, result.ticket, 'b.txt', big(2));
  result = finishChange(s, result.ticket, 'c.txt', big(3));
  assert.equal(result.phaseId, '4');
  assert.deepEqual(result.handoffs.map((h: any) => h.phaseId), ['1', '2']);
  assert.deepEqual(result.handoffs.map((h: any) => h.handoff), [big(1), big(2)]);
  assert.deepEqual(result.handoffOmitted, ['3']);
  assert.equal(result.previous.phaseId, '3');
});

test('unknown and later dependencies are refused at init', t => {
  const unknown = sandbox(t, planFor([section('1', 'a.txt'), section('2', 'b.txt', 'Depends on: 9')]));
  unknown.call(['init', 'plan.md', 'spec.md'], '', /Depends on unknown phase 9/);
  const later = sandbox(t, planFor([section('1', 'a.txt', 'Depends on: 2'), section('2', 'b.txt')]));
  later.call(['init', 'plan.md', 'spec.md'], '', /Depends on later phase 2/);
});

test('amend can turn a pending change phase into an evidence phase; preview shows the kind', t => {
  const plan = planFor([section('1', 'a.txt'), section('2', 'b.txt')]);
  const s = sandbox(t, plan);
  const afterFirst = finishChange(s, s.init().ticket, 'a.txt');
  s.write('plan.md', plan.replace('## Phase 2 \u2014 Work 2\n', '## Phase 2 \u2014 Work 2\nKind: evidence\n'));
  const preview = s.call(['amend-preview']);
  assert.deepEqual(preview.changedPhaseIds, ['2']);
  assert.equal(preview.phases.find((p: any) => p.id === '2').kind, 'evidence');
  const amended = s.call(['amend', afterFirst.ticket],
    JSON.stringify({ reason: 'probe instead of edit', approvedBy: 'user', digest: preview.digest }));
  assert.equal(amended.kind, 'evidence');
  assert.equal(amended.action, 'claim');
  const done = finishEvidence(s, amended.ticket, 'amended probe');
  assert.equal(done.action, 'complete');
  assert.equal(s.call(['status']).commits[1].kind, 'evidence');
});

test('adaptive init refuses evidence and gate phases instead of silently falling back', t => {
  const manifest = (files: string[], checks: [string, string][]) => ({
    version: 1, files,
    objectives: [{ id: 'O1', requirement: 'FR1', accept: 'Holds.', checks: checks.map(c => c[0]) }],
    checks: checks.map(([id, kind], i) => ({ id, kind, expect: i === 0 ? 'Unused.' : 'Passes.' })),
    limits: { tasks: 6, starts: 8, adaptations: 2 },
  });
  const plan = '# Adaptive\n'
    + `## Phase 1 \u2014 Probe\nKind: evidence\n\`\`\`looper-phase\n${JSON.stringify(manifest(['a.txt'], [['C1', 'test']]))}\n\`\`\`\nVerification: probe\n`
    + `## Phase 2 \u2014 Integrate\n\`\`\`looper-phase\n${JSON.stringify(manifest(['b.txt'], [['C2', 'suite'], ['C3', 'integrated-review']]))}\n\`\`\`\nVerification: suite\n`;
  const s = sandbox(t, plan);
  s.call(['init', '--adaptive', 'plan.md', 'spec.md'], '', /not adaptive/);
});

const entry = (ticket: string, data: unknown): Entry => ({ ticket, date: '2026-01-01', data: data as Entry['data'] });
const passReport = { verdict: 'pass', checks: [{ name: 'x', result: 'pass' }], summary: 'ok' };

test('pure replay: old ledgers without kinds/dependencies replay as change phases', () => {
  const head = 'a'.repeat(40);
  let run = apply(undefined, entry('t0', { type: 'init', root: '/tmp/x', branch: 'main', head,
    plan: '/tmp/x/plan.md', spec: null, digest: hex('c'), count: 2 }));
  assert.deepEqual(phaseKindsOf(run), ['change', 'change']);
  assert.deepEqual(dependsOnOf(run), [[], []]);
  assert.equal(currentKind(run), 'change');
  run = apply(run, entry('t1', { type: 'claim', scope: ['a.txt'] }));
  // A legacy change phase never submits an empty file list.
  assert.throws(() => apply(run, entry('bad', { type: 'submit', worker: 'w', handoff: 'x', files: [], tree })), /at least one changed file/);
  run = apply(run, entry('t2', { type: 'submit', worker: 'w', handoff: 'done', files: ['a.txt'], tree }));
  run = apply(run, entry('t3', { type: 'review', verifier: 'v', report: passReport }));
  run = apply(run, entry('t4', { type: 'seal' }));
  run = apply(run, entry('t5', { type: 'record', head: 'd'.repeat(40) }));
  assert.equal(run.commits[0].kind, undefined);
  assert.equal(currentKind(run), 'change');
  // The event decoder itself supplies the defaults for pre-kinds payloads.
  const decodedInit = event({ type: 'init', root: '/tmp/x', branch: 'main', head, plan: '/tmp/x/plan.md', spec: null, digest: hex('c'), count: 2 });
  assert.deepEqual(decodedInit.type === 'init' ? decodedInit.kinds : undefined, ['change', 'change']);
  const decodedAmend = event({ type: 'amend', reason: 'r', approvedBy: 'user', oldDigest: hex('c'), newDigest: hex('e'),
    plan: '/tmp/x/plan.md', spec: null, count: 2, phaseIds: ['1', '2'], sectionDigests: [hex('1'), hex('2')],
    previousSectionDigests: [hex('1'), hex('2')], changed: [] });
  assert.deepEqual(decodedAmend.type === 'amend' ? decodedAmend.kinds : undefined, ['change', 'change']);
});

test('pure replay: evidence seal/record guards and gate approval guards', () => {
  const head = 'a'.repeat(40);
  let run = apply(undefined, entry('e0', { type: 'init', root: '/tmp/x', branch: 'main', head,
    plan: '/tmp/x/plan.md', spec: null, digest: hex('c'), count: 3,
    phaseIds: ['1', '2', '3'], sectionDigests: [hex('1'), hex('2'), hex('3')],
    kinds: ['evidence', 'gate', 'change'], dependsOn: [[], ['1'], []] }));
  assert.equal(currentKind(run), 'evidence');
  assert.throws(() => apply(run, entry('g0', { type: 'claim', scope: ['a.txt'] })), /no files/);
  run = apply(run, entry('e1', { type: 'claim', scope: [] }));
  assert.throws(() => apply(run, entry('e2', { type: 'submit', worker: 'w', handoff: 'x', files: ['a.txt'], tree })), /no files/);
  run = apply(run, entry('e3', { type: 'submit', worker: 'w', handoff: 'probe done', files: [], tree }));
  run = apply(run, entry('e4', { type: 'review', verifier: 'v', report: passReport }));
  assert.equal(run.stage, 'approved');
  assert.throws(() => apply(run, entry('e5', { type: 'seal' })), /do not seal/);
  assert.throws(() => apply(run, entry('e6', { type: 'record', head: 'd'.repeat(40), kind: 'evidence' })), /HEAD/);
  assert.throws(() => apply(run, entry('e7', { type: 'record', head })), /evidence receipt/);
  run = apply(run, entry('e8', { type: 'record', head, kind: 'evidence' }));
  assert.equal(run.commits[0].kind, 'evidence');
  assert.equal(run.commits[0].handoff, 'probe done');
  assert.equal(run.head, head);
  // Gate: no claim, no approval-less record, denial never advances.
  assert.equal(currentKind(run), 'gate');
  assert.throws(() => apply(run, entry('g1', { type: 'claim', scope: [] })), /cannot be claimed/);
  assert.throws(() => apply({ ...run }, entry('g2', { type: 'record', head })), /explicit user approval/);
  assert.throws(() => apply(run, entry('g3', { type: 'record', head, kind: 'gate', decision: 'No', approved: false, approvedBy: 'user' })), /explicit user approval/);
  assert.throws(() => event({ type: 'record', head, kind: 'gate', decision: 'No', approved: false, approvedBy: 'user' }), /explicit user approval/);
  run = apply(run, entry('g4', { type: 'record', head, kind: 'gate', decision: 'Ship it', approved: true, approvedBy: 'user' }));
  assert.equal(run.commits[1].kind, 'gate');
  assert.equal(run.commits[1].decision, 'Ship it');
  assert.equal(run.commits[1].handoff, 'Ship it');
  assert.equal(currentKind(run), 'change');
  // A gate as the final phase completes the run on approval.
  let last = apply(undefined, entry('z0', { type: 'init', root: '/tmp/x', branch: 'main', head,
    plan: '/tmp/x/plan.md', spec: null, digest: hex('c'), count: 1,
    phaseIds: ['1'], sectionDigests: [hex('1')], kinds: ['gate'], dependsOn: [[]] }));
  last = apply(last, entry('z1', { type: 'record', head, kind: 'gate', decision: 'Go', approved: true, approvedBy: 'user' }));
  assert.equal(last.stage, 'complete');
  assert.equal(last.commits[0].decision, 'Go');
  // Pure replay also refuses an adaptive run carrying a non-change kind.
  assert.throws(() => apply(undefined, entry('z2', { type: 'init', root: '/tmp/x', branch: 'main', head,
    plan: '/tmp/x/plan.md', spec: null, digest: hex('c'), count: 1, mode: 'adaptive', protocol: 1, contract: hex('d'),
    manifests: [{}], phaseIds: ['1'], sectionDigests: [hex('1')], kinds: ['evidence'], dependsOn: [[]] })), /Adaptive phases must be change/);
});

test('pure replay: amend kind flip clears scope and completed phases stay immutable', () => {
  const head = 'a'.repeat(40);
  let run = apply(undefined, entry('a0', { type: 'init', root: '/tmp/x', branch: 'main', head,
    plan: '/tmp/x/plan.md', spec: null, digest: hex('c'), count: 2,
    phaseIds: ['1', '2'], sectionDigests: [hex('1'), hex('3')],
    kinds: ['change', 'change'], dependsOn: [[], []] }));
  run = apply(run, entry('a1', { type: 'claim', scope: ['a.txt'] }));
  const flipped = apply(run, entry('a2', { type: 'amend', reason: 'now a probe', approvedBy: 'user',
    oldDigest: hex('c'), newDigest: hex('e'), plan: '/tmp/x/plan.md', spec: null, count: 2,
    phaseIds: ['1', '2'], sectionDigests: [hex('9'), hex('3')], previousSectionDigests: [hex('1'), hex('3')],
    changed: ['1'], kinds: ['evidence', 'change'], dependsOn: [[], []] }));
  assert.equal(flipped.stage, 'ready');
  assert.equal(flipped.attempt, 1);
  assert.equal(flipped.scope, undefined);
  assert.equal(currentKind(flipped), 'evidence');
  assert.throws(() => apply(flipped, entry('a3', { type: 'claim', scope: ['a.txt'] })), /no files/);
  const claimed = apply(flipped, entry('a4', { type: 'claim', scope: [] }));
  assert.equal(claimed.stage, 'working');
  // Completing phase 1 as evidence, then trying to flip its kind by amend.
  let done = apply(claimed, entry('a5', { type: 'submit', worker: 'w', handoff: 'probe', files: [], tree }));
  done = apply(done, entry('a6', { type: 'review', verifier: 'v', report: passReport }));
  done = apply(done, entry('a7', { type: 'record', head, kind: 'evidence' }));
  assert.equal(currentKind(done), 'change');
  assert.throws(() => apply(done, entry('a8', { type: 'amend', reason: 'rewrite', approvedBy: 'user',
    oldDigest: hex('e'), newDigest: hex('f'), plan: '/tmp/x/plan.md', spec: null, count: 2,
    phaseIds: ['1', '2'], sectionDigests: [hex('8'), hex('3')], previousSectionDigests: [hex('9'), hex('3')],
    changed: ['1'], kinds: ['change', 'change'], dependsOn: [[], []] })), /Completed phase 1.*immutable/);
});

test('pure handoffsFor: declared order sets priority, omitted phases are named, output is chronological', () => {
  const head = 'a'.repeat(40);
  let run = apply(undefined, entry('h0', { type: 'init', root: '/tmp/x', branch: 'main', head,
    plan: '/tmp/x/plan.md', spec: null, digest: hex('c'), count: 4,
    phaseIds: ['1', '2', '3', '4'], sectionDigests: [hex('1'), hex('2'), hex('3'), hex('4')],
    kinds: ['change', 'change', 'change', 'change'], dependsOn: [[], [], [], ['1', '3', '2']] }));
  const big = 'x'.repeat(8000);
  const fake = { ...run, phase: 4, commits: [
    { phase: 1, phaseId: '1', head, date: '2026-01-01', handoff: `H1${big}` },
    { phase: 2, phaseId: '2', head, date: '2026-01-01', handoff: `H2${big}` },
    { phase: 3, phaseId: '3', head, date: '2026-01-01', handoff: `H3${big}` },
  ] } as any;
  const selected = handoffsFor(fake);
  // Declared priority 1, 3, (last=3) fills the total; 2 is named as omitted.
  assert.deepEqual(selected.handoffs.map(h => h.phaseId), ['1', '3']);
  assert.deepEqual(selected.omitted, ['2']);
  assert.equal(selected.handoffs[0].handoff.length, 8002);
  assert.ok(selected.totalBytes <= HANDOFF_TOTAL_LIMIT);
});
