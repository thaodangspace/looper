import { randomUUID } from 'node:crypto';
import { finished, type Run } from '../core/index.ts';
import * as git from '../git/index.ts';
import { openLedger } from '../ledger/index.ts';
import { loadPlan } from '../plan/index.ts';
import { event, fileList } from '../protocol/index.ts';

function checkPlan(run: Run) {
  const source = loadPlan(run.input.plan, run.input.spec);
  if (source.digest !== run.input.digest) throw new Error('Plan or spec changed; restore the approved documents or stop');
  return source.phases[run.phase - 1];
}

function checkScope(run: Run) {
  if (!run.scope) return git.requireClean();
  git.validateScope(run.scope);
  if (git.changes().some(path => !run.scope!.includes(path))) throw new Error('Changes outside the claimed scope');
}

function checkTree(run: Run) {
  if (!run.candidate || git.candidate(run.scope!, run.stage !== 'verify').tree !== run.candidate.tree) {
    throw new Error('Candidate changed; invalidate the review with retry');
  }
}

function inspect(run: Run, transition?: string) {
  const { stage, ticket, head, phase, attempt, input, candidate, feedback, scope } = run;
  const common = { ticket, stage, phase, total: input.count, attempt, head, branch: input.branch };
  if (stage === 'complete' || stage === 'abandoned' || stage === 'blocked') return { ...common, action: stage, feedback };
  const repo = git.repository();
  if (repo.root !== input.root || repo.branch !== input.branch) throw new Error('Wrong worktree or branch');
  git.checkWorkspace(repo.dir);
  const section = checkPlan(run);
  let action: string;
  if (stage === 'committing' && repo.head !== head) {
    git.confirmCommit(repo.head, head, candidate!.tree);
    action = 'record';
  } else {
    if (repo.head !== head) throw new Error('Unexpected HEAD; inspect history before continuing');
    checkScope(run);
    if (candidate) checkTree(run);
    switch (stage) {
      case 'committing': action = transition === 'seal' ? 'commit' : 'await-commit'; break;
      case 'approved': action = 'seal'; break;
      case 'verify': action = 'verify'; break;
      case 'working': action = transition === 'claim' ? 'implement' : 'await-worker'; break;
      case 'ready': action = 'claim'; break;
    }
  }
  return { ...common, action, plan: input.plan, spec: input.spec, section, scope, feedback,
    previous: run.commits.at(-1), candidate, review: run.review };
}

function report(raw: string): unknown {
  try { return JSON.parse(raw); } catch { throw new Error('Expected one review JSON object on stdin'); }
}

export function execute(args: string[], stdin: string) {
  const [command, token, ...rest] = args;
  const repo = git.repository();
  const ledger = openLedger(repo.dir, command === 'init');
  try {
    const run = ledger.load();
    function save(data: unknown) {
      const current = git.repository();
      if (current.head !== repo.head || current.branch !== repo.branch || current.dir !== repo.dir) throw new Error('Git identity changed during transition');
      const updated = ledger.append(run, { ticket: randomUUID(), date: new Date().toISOString(), data: event(data) });
      return inspect(updated, command);
    }
    if (command === 'init' && token && rest.length <= 1) {
      if (run && !finished(run)) throw new Error('Active run: use next or status');
      git.checkWorkspace(repo.dir);
      git.requireClean();
      const { plan, spec, digest, phases } = loadPlan(token, rest[0]);
      return save({ type: 'init', root: repo.root, branch: repo.branch, head: repo.head, plan, spec, digest, count: phases.length });
    }
    if (!run) throw new Error('Expected init PLAN [SPEC]');
    if (command === 'status' && args.length === 1) {
      return { ...run, observed: { root: repo.root, branch: repo.branch, head: repo.head } };
    }
    if (command === 'next' && args.length === 1) return inspect(run);
    if (token !== run.ticket) throw new Error('Missing or stale ticket; use next');
    if (repo.root !== run.input.root || repo.branch !== run.input.branch) throw new Error('Wrong worktree or branch');
    git.checkWorkspace(repo.dir);
    if (command === 'abandon' && !rest.length) return save({ type: command, reason: stdin });
    checkPlan(run);
    if (command === 'record' && !rest.length && run.stage === 'committing') {
      git.confirmCommit(repo.head, run.head, run.candidate!.tree);
      return save({ type: command, head: repo.head });
    }
    if (repo.head !== run.head) throw new Error('Unexpected HEAD; use next to reconcile a completed commit');
    checkScope(run);
    if (command === 'claim') {
      git.validateScope(fileList(rest));
      return save({ type: command, scope: rest });
    }
    if (command === 'seal' && !rest.length && run.stage === 'approved') {
      checkTree(run);
      git.requireStaged(run.candidate!.tree);
      return save({ type: command });
    }
    if (command === 'retry' && !rest.length) return save({ type: command, reason: stdin });
    if (command === 'submit' && rest.length === 1 && run.stage === 'working') {
      return save({ type: command, ...git.candidate(run.scope!), worker: rest[0], handoff: stdin });
    }
    if (command === 'review' && rest.length === 1 && run.stage === 'verify') {
      checkTree(run);
      return save({ type: command, verifier: rest[0], report: report(stdin) });
    }
    throw new Error(`Invalid command or arguments for ${run.stage}; use next`);
  } finally {
    ledger.close();
  }
}
