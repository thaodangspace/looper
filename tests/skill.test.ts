import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { phases } from '../scripts/plan/index.ts';
import { text } from '../scripts/evidence/index.ts';
import { openLedger } from '../scripts/ledger/index.ts';
import { apply, type Entry, type Run } from '../scripts/core/index.ts';

const cli = fileURLToPath(new URL('../scripts/cli/looper.ts', import.meta.url));
const plan = `# Sample
## Phase order
1 → 2
## Phase 1 — Add the greeting
Files: hello world.txt
Verification: \`touch must-not-run\`
## Phase 2: Remove the draft
### Verification
Check the result.
`;
const check = (verdict = 'pass', result = verdict) => JSON.stringify({
  verdict, checks: [{ name: 'fixture', result }], summary: verdict === 'pass' ? 'Verified' : 'Fix the greeting',
});
const twoPhase = (first: string, second = '### Verification\nCheck the result.') =>
  ['# Sample', '## Phase 1 \u2014 Add the greeting', first, '## Phase 2: Remove the draft', second].join('\n');

function sandbox(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'looper-skill-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { HOME: cwd, TMPDIR: tmpdir(), PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const write = (path: string, data: string) => writeFileSync(join(cwd, path), data);
  const call = (args: string[], input = '', failure?: RegExp) => {
    const p = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8', input, timeout: 10000 });
    if (failure) {
      assert.equal(p.status, 1, p.stdout + p.stderr);
      assert.match(p.stderr, failure);
      return;
    }
    assert.equal(p.status, 0, p.stderr);
    return JSON.parse(p.stdout);
  };
  git('init', '-q', '-b', 'main');
  write('01_impl_sample.md', plan);
  write('01_spec_sample.md', 'Approved');
  write('draft', 'draft');
  git('add', 'draft', '01_impl_sample.md', '01_spec_sample.md');
  git('commit', '-qm', 'start');
  return { cwd, git, write, call, init: () => call(['init', '01_impl_sample.md']) };
}

test('indexes headings and verification, not fenced examples, unordered or stale plans', () => {
  assert.equal(phases('```md\n## Phase 99: fake\n```\n' + plan).length, 2);
  for (const invalid of ['# nothing', plan.replace('Phase 1', 'Phase 3'), plan.replace('### Verification', 'No gates'),
    plan + 'Locked at: abc', plan + '```', 'status: blocked-pending-review\n' + plan]) {
    assert.throws(() => phases(invalid));
  }
});

test('accepts list, bold and code Verification fields with their line number', () => {
  for (const form of ['Verification: run x', '### Verification', '- **Verification**: run x',
    '- **Verification:** run x', '* Verification: run x', '  - **Verification**: run x', '`Verification:` run x']) {
    assert.equal(phases(twoPhase(form))[0].verification, 3, form);
  }
});

test('refuses phases without exactly one Verification field, naming the phase', () => {
  assert.throws(() => phases(twoPhase('No gates')), /Phase 1 \u2014 Add the greeting.*Verification/);
  assert.throws(() => phases(twoPhase('Verification: run x', 'No gates')), /Phase 2 \u2014 Remove the draft.*Verification/);
  assert.throws(() => phases(twoPhase('Verification: run x\n### Verification\nCheck')), /Phase 1 \u2014 Add the greeting.*more than one Verification/);
});

test('refuses filled Locked at and inactive status forms, naming line and phase', () => {
  const filled = [
    'Locked at: abc1234 \u2014 2026-12-01',
    '- Locked at: abc1234',
    '* Locked at: abc1234',
    '- **Locked at**: `abc1234` \u2014 2026-12-01',
    '- **Locked at:** abc1234',
    '**Locked at**: abc1234',
    '**Locked at:** abc1234',
    '  - **Locked at**: abc1234',
    '    Locked at: abc1234',
    '`Locked at: abc1234`',
    '- **Locked at**: (abc1234 \u2014 2026-12-01)',
  ];
  for (const form of filled) {
    assert.throws(() => phases(twoPhase(`${form}\nVerification: run x`)), /line 3 in Phase 1 \u2014 Add the greeting.*filled Locked at/, form);
  }
  for (const form of ['- **status**: draft', '**Status:** blocked', '* status: superseded']) {
    assert.throws(() => phases(form + '\n' + twoPhase('Verification: run x')), /line 1 before the first phase.*inactive status/, form);
  }
});

test('accepts Locked at placeholders, fenced examples, and mid-sentence mentions', () => {
  for (const form of ['Locked at:', '- **Locked at**: (filled in at lock time)',
    '- **Locked at:** ()', '* Locked at: (to be filled in)', '- **Locked at**: (filled in at lock time).']) {
    assert.equal(phases(twoPhase(`${form}\nVerification: run x`)).length, 2, form);
  }
  assert.equal(phases(twoPhase('```md\n- **Locked at**: abc1234\n```\nVerification: run x')).length, 2);
  assert.equal(phases(twoPhase('This phase was locked at: abc1234 by the parent.\nVerification: run x')).length, 2);
  assert.equal(phases(twoPhase('Locked at noon, the work began.\nVerification: run x')).length, 2);
  assert.equal(phases('status: ready\n' + twoPhase('Verification: run x')).length, 2);
});

test('evidence filter accepts benign name:value prose and refuses secret-like values by named rule', () => {
  for (const accepted of [
    'Exports parseToken(token: string)',
    'Design token: --color-warning',
    'password: field is masked',
    'token: authentication',
    'api_key: none',
  ]) assert.equal(text(accepted), accepted);

  const random32 = 'Ab3d'.repeat(8); // 32-character mixed-class value
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const refused: [string, string, RegExp][] = [
    [`token=${random32}`, random32, /rule: credential-pair/],
    [`token: ${random32}`, random32, /rule: credential-pair/],
    [`api_key: \"${random32}\"`, random32, /rule: credential-pair/],
    ['password=canary', 'canary', /rule: credential-pair/],
    [`session ${jwt}`, jwt, /rule: jwt/],
    ['key sk-abcdefghijklmnop1', 'sk-abcdefghijklmnop1', /rule: known-key-prefix/],
    ['-----BEGIN RSA PRIVATE KEY-----', 'BEGIN RSA', /rule: private-key/],
    ['Authorization: Bearer abcdefghijklmnop', 'abcdefghijklmnop', /rule: bearer-token/],
    ['<thinking>hidden</thinking>', 'hidden', /rule: private-reasoning/],
  ];
  for (const [input, secret, rule] of refused) {
    assert.throws(() => text(input), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, rule);
      assert.ok(!error.message.includes(secret), error.message);
      return true;
    });
  }
});

test('two phases across processes: failed review, bounded repair, commit recovery, deletion and completion', t => {
  const { cwd, git, write, call, init } = sandbox(t);
  const first = init();
  assert.equal(first.section.start, 4);
  assert.equal(first.action, 'claim');
  const file = 'hello world.txt';
  const writer = call(['claim', first.ticket, file]);
  assert.equal(writer.action, 'implement');
  assert.equal(call(['next']).action, 'await-worker');
  call(['claim', first.ticket, file], '', /stale ticket/);
  write(file, 'wrong');
  const verify = call(['submit', writer.ticket, 'child-1'], 'Created a greeting');
  assert.equal(verify.action, 'verify');
  assert.equal(git('diff', '--cached', '--name-only'), '');
  call(['review', verify.ticket, 'child-1'], check(), /independent/);
  call(['review', verify.ticket, 'verifier'], check('pass', 'missing'), /cannot pass/);
  call(['review', verify.ticket, 'verifier'], '{"verdict":"pass","checks":[],"summary":"ok"}', /independent check/);
  const fix = call(['review', verify.ticket, 'verifier'], check('fail'));
  assert.equal(fix.feedback, 'Fix the greeting');
  call(['claim', fix.ticket, 'draft'], '', /change scope/);
  const narrow = call(['claim', fix.ticket, file]);
  write(file, 'hello');
  const review = call(['submit', narrow.ticket, 'child-2'], 'API: hello');
  const approved = call(['review', review.ticket, 'verifier-2'], check());
  assert.equal(approved.action, 'seal');
  call(['seal', approved.ticket], '', /Stage exactly/);
  git('add', '--', file);
  const commit = call(['seal', approved.ticket]);
  assert.equal(commit.action, 'commit');
  assert.equal(call(['next']).action, 'await-commit');
  call(['seal', approved.ticket], '', /stale ticket/);
  call(['retry', approved.ticket], 'racing controller', /stale ticket/);
  call(['retry', commit.ticket], 'racing controller', /Cannot retry/);
  git('commit', '-qm', 'add greeting');
  assert.equal(call(['next']).action, 'record');
  const second = call(['record', commit.ticket]);
  assert.equal(second.previous.handoff, 'API: hello');
  assert.equal(second.phase, 2);
  call(['record', commit.ticket], '', /stale ticket/);
  const worker = call(['claim', second.ticket, 'draft']);
  rmSync(join(cwd, 'draft'));
  const v = call(['submit', worker.ticket, 'child-3'], 'Removed draft');
  const seal = call(['review', v.ticket, 'verifier-3'], check());
  git('add', '--', 'draft');
  const last = call(['seal', seal.ticket]);
  git('commit', '-qm', 'remove draft');
  assert.equal(call(['record', last.ticket]).action, 'complete');
  assert.equal(call(['status']).commits.length, 2);
  assert.equal(existsSync(join(cwd, 'must-not-run')), false);
  assert.equal(readFileSync(join(cwd, '01_impl_sample.md'), 'utf8'), plan);
  assert.equal(git('status', '--porcelain'), '');
});

test('blocks dirty starts, scope escapes, secrets, stale review, plan and branch drift', t => {
  const { cwd, git, write, call, init } = sandbox(t);
  write('unrelated', 'user work');
  call(['init', '01_impl_sample.md'], '', /clean Git/);
  rmSync(join(cwd, 'unrelated'));
  const start = init();
  call(['init', '01_impl_sample.md'], '', /Active run/);
  call(['claim', start.ticket, '../escape'], '', /literal/);
  const w = call(['claim', start.ticket, 'draft']);
  write('unrelated', 'user work');
  call(['submit', w.ticket, 'worker'], 'done', /outside/);
  assert.equal(readFileSync(join(cwd, 'unrelated'), 'utf8'), 'user work');
  rmSync(join(cwd, 'unrelated'));
  write('draft', 'changed');
  call(['submit', w.ticket, 'worker'], 'password=canary', /credentials/);
  const v = call(['submit', w.ticket, 'worker'], 'updated');
  write('draft', 'different');
  call(['review', v.ticket, 'verifier'], check(), /Candidate changed/);
  write('draft', 'changed');
  const approved = call(['review', v.ticket, 'verifier'], check());
  write('draft', 'different');
  call(['next'], '', /Candidate changed/);
  write('01_spec_sample.md', 'changed');
  call(['next'], '', /Plan or spec changed/);
  write('01_spec_sample.md', 'Approved');
  git('switch', '-qc', 'other');
  call(['next'], '', /branch/);
  git('switch', '-q', 'main');
  write('draft', 'changed');
  git('add', 'draft');
  const sealed = call(['seal', approved.ticket]);
  write('draft', 'different');
  git('add', 'draft');
  git('commit', '-qm', 'wrong tree');
  call(['record', sealed.ticket], '', /direct commit/);
  assert.equal(call(['status']).commits.length, 0);
  assert.equal(call(['abandon', sealed.ticket], 'User stopped').stage, 'abandoned');
  assert.equal(init().phase, 1);
});

test('rejects ignored claims and changes to ignore rules before submission', t => {
  const { git, write, init, call } = sandbox(t);
  write('.gitignore', 'hidden\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'ignore hidden');
  const run = init();
  call(['claim', run.ticket, 'hidden', 'draft'], '', /Ignored paths/);
  const worker = call(['claim', run.ticket, 'other', 'draft']);
  write('.git/info/exclude', 'other\n');
  write('other', 'not deliverable');
  write('draft', 'visible');
  call(['submit', worker.ticket, 'writer'], 'done', /Ignored paths/);
});

test('two clients cannot claim the same revision; replay and retry exhaustion agree', t => {
  const { cwd, init } = sandbox(t);
  init();
  const dir = join(cwd, '.git');
  const db = openLedger(dir, false);
  const other = openLedger(dir, false);
  t.after(() => { db.close(); other.close(); });
  const initial = db.load()!;
  const stale = other.load()!;
  const events: Entry[] = [];
  let run: Run = initial;
  for (let i = 0; i < 4; i++) {
    for (const data of [{ type: 'claim', scope: ['draft'] }, { type: 'retry', reason: 'Worker stopped' }] as const) {
      const entry: Entry = { ticket: `ticket-${events.length}`, date: '2026-01-01', data: data.type === 'claim' ? { type: 'claim', scope: [...data.scope] } : data };
      events.push(entry);
      run = db.append(run, entry);
    }
  }
  assert.equal(run.stage, 'blocked');
  assert.throws(() => other.append(stale, events[0]), /advanced/);
  assert.throws(() => apply(run, events[0]), /Cannot claim/);
  assert.deepEqual(events.reduce(apply, initial), db.load());
});
