import { randomUUID } from 'node:crypto';
import { coverage, object, type AdaptiveReview } from '../evidence/index.ts';
import { blockedTasks, dependentsOf, finished, isHeld, taskSummary, type OpRecord, type Run } from '../core/index.ts';
import * as git from '../git/index.ts';
import { openLedger } from '../ledger/index.ts';
import { contractDigest, loadPlan } from '../plan/index.ts';
import { event, fileList, fingerprint, type Event as ProtocolEvent } from '../protocol/index.ts';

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

function requireUnstaged() {
  if (git.stagedFiles().length) throw new Error('Unexpected staged changes; the parent alone stages after review');
}

function snapshotDelta(run: Run): { tree: string; changed: string[] } {
  requireUnstaged();
  const tree = git.snapshotTree();
  const changed = run.tree ? git.treeChanges(run.tree, tree) : git.changes();
  return { tree, changed };
}

function retrySnapshot(run: Run, carry: unknown): { tree: string; changed: string[] } {
  requireUnstaged();
  const tree = git.snapshotTree();
  if (!run.tree) return { tree, changed: git.changes() };
  if (git.treeExists(run.tree)) return { tree, changed: git.treeChanges(run.tree, tree) };
  if (carry !== 'none') throw new Error('Previous checkpoint tree is unavailable; inspect and use carry none to establish a new baseline');
  return { tree, changed: git.changes() };
}

const ZERO_TREE = '0'.repeat(40);

function inspect(run: Run, transition?: string) {
  const { stage, ticket, head, phase, attempt, input, candidate, feedback, scope } = run;
  const mode = run.mode;
  const common = { ticket, stage, phase, total: input.count, attempt, head, branch: input.branch, mode,
    ...(mode === 'adaptive' ? { protocol: 1, contract: (input as { contract?: string }).contract } : {}) };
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
    if (mode === 'adaptive' && ['working', 'ready', 'verify', 'approved'].includes(stage) && isHeld(run)) action = 'hold';
  }
  const adaptive = mode === 'adaptive' ? {
    summary: taskSummary(run),
    manifest: section.manifest ? {
      files: section.manifest.files, objectives: section.manifest.objectives, checks: section.manifest.checks, limits: section.manifest.limits,
    } : undefined,
  } : undefined;
  return { ...common, action, plan: input.plan, spec: input.spec, section, scope, feedback,
    previous: run.commits.at(-1), candidate, review: run.review, ...(adaptive ? { adaptive } : {}) };
}

function taskView(run: Run) {
  const base = inspect(run);
  return { ...base, action: 'tasks', adaptive: { summary: taskSummary(run) } };
}

function statusView(run: Run, repo: ReturnType<typeof git.repository>) {
  const { ops: _ops, input, ...rest } = run;
  const cleanInput = { ...(input as Record<string, unknown>) };
  delete cleanInput.manifests;
  return { ...rest, input: cleanInput, adaptive: { summary: taskSummary(run) }, observed: { root: repo.root, branch: repo.branch, head: repo.head } };
}

function report(raw: string): unknown {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error('Expected one review JSON object on stdin'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected one review JSON object on stdin');
  return parsed;
}

function jsonBody(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error('Expected one JSON object on stdin'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected one JSON object on stdin');
  return parsed as Record<string, unknown>;
}

function duplicateAck(run: Run, claim: string, op: string, existing: OpRecord, data: ProtocolEvent): Record<string, unknown> {
  const ack: Record<string, unknown> = {
    ticket: run.ticket, action: 'duplicate', duplicate: true,
    operation: { op, type: existing.type, claim, ticket: existing.ticket },
    adaptive: { summary: taskSummary(run) },
  };
  if (data.type === 'task-checkpoint') {
    // The operation's own committed outcome (captured on replay), never the
    // task's latest result: the same task may have been restarted since.
    ack.checkpoint = existing.checkpoint
      ? { ...existing.checkpoint, changed: [...existing.checkpoint.changed] }
      : { task: data.task, outcome: data.outcome, result: data.result, tree: run.tree ?? null, changed: [...data.changed] };
  }
  if (data.type === 'task-started' && existing.task) ack.task = existing.task;
  if (data.type === 'finding-reported') ack.finding = existing.finding ?? data.finding.id;
  if (data.type === 'decision') ack.decision = existing.decision ?? data.decision.id;
  return ack;
}

const WRITER_COMMANDS = new Set(['task-add', 'task-start', 'task-checkpoint', 'task-replace', 'finding']);
const OP_COMMANDS = new Set([...WRITER_COMMANDS, 'decision', 'retry']);

export function execute(argsIn: string[], stdin: string) {
  let adaptiveInit = false;
  let args = argsIn;
  if (args[0] === 'init') {
    adaptiveInit = args.includes('--adaptive');
    args = args.filter(a => a !== '--adaptive');
    if (args.length < 2 || args.length > 3) throw new Error('Expected init [--adaptive] PLAN [SPEC]');
  }
  const [command, token, ...rest] = args;
  const repo = git.repository();
  const ledger = openLedger(repo.dir, command === 'init');
  try {
    const run = ledger.load();
    function save(data: unknown, taskReply = false) {
      const current = git.repository();
      if (current.head !== repo.head || current.branch !== repo.branch || current.dir !== repo.dir) throw new Error('Git identity changed during transition');
      const updated = ledger.append(run, { ticket: randomUUID(), date: new Date().toISOString(), data: event(data) });
      return taskReply ? taskView(updated) : inspect(updated, command);
    }
    if (command === 'init' && token && rest.length <= 1) {
      if (run && !finished(run)) throw new Error('Active run: use next or status');
      git.checkWorkspace(repo.dir);
      git.requireClean();
      const { plan, spec, digest, phases } = loadPlan(token, rest[0]);
      const present = phases.map(p => p.manifest);
      if (adaptiveInit) {
        if (present.some(m => !m)) throw new Error('Adaptive mode requires exactly one looper-phase manifest per phase; no silent fallback');
        const manifests = present as NonNullable<typeof present[number]>[];
        const last = manifests[manifests.length - 1];
        if (!last.checks.some(c => c.kind === 'suite') || !last.checks.some(c => c.kind === 'integrated-review')) {
          throw new Error('Last phase manifest must include suite and integrated-review checks');
        }
        return save({ type: 'init', root: repo.root, branch: repo.branch, head: repo.head, plan, spec, digest, count: phases.length,
          mode: 'adaptive', protocol: 1, contract: contractDigest(manifests), manifests });
      }
      if (present.some(m => m)) throw new Error('Adaptive manifest present; select init --adaptive or remove the blocks — refusing silent fallback');
      return save({ type: 'init', root: repo.root, branch: repo.branch, head: repo.head, plan, spec, digest, count: phases.length });
    }
    if (!run) throw new Error('Expected init PLAN [SPEC]');
    if (command === 'status' && args.length === 1) return statusView(run, repo);
    if (command === 'next' && args.length === 1) return inspect(run);
    if (command === 'tasks' && args.length === 2) {
      if (run.mode !== 'adaptive' || run.stage !== 'working' || token !== run.claimId) throw new Error('Task view requires the active writer claim in working stage');
      checkPlan(run);
      return taskView(run);
    }

    if (OP_COMMANDS.has(command) && (run.mode === 'adaptive' || WRITER_COMMANDS.has(command) || command === 'decision')) {
      if (run.mode !== 'adaptive') throw new Error('Adaptive mode required for task commands');
      if (repo.root !== run.input.root || repo.branch !== run.input.branch) throw new Error('Wrong worktree or branch');
      git.checkWorkspace(repo.dir);
      checkPlan(run);
      // Resolve claim/op binding and lost-ack idempotence before the ticket check.
      let claimKey = '';
      let opKey = '';
      let build: () => unknown;
      let skeleton: () => unknown = () => build();
      let taskReply = WRITER_COMMANDS.has(command);
      const phase = run.phase;
      if (command === 'decision') {
        const body = jsonBody(stdin);
        object(body, ['id', 'findings', 'disposition', 'justification', 'tasks', 'evidence']);
        claimKey = run.claimId ?? run.lastClaim ?? '';
        // op travels as CLI argument; body carries only the decision record.
        opKey = String(rest[0] ?? '');
        if (rest.length !== 1 || !opKey) throw new Error('decision requires TICKET OP');
        skeleton = () => ({ type: 'decision', v: 1, phase, claim: claimKey, op: opKey, decision: body, tree: ZERO_TREE });
        build = () => {
          const { tree } = snapshotDelta(run);
          if (run.tree && tree !== run.tree) throw new Error('Checkpoint before recording a decision');
          return { type: 'decision', v: 1, phase, claim: claimKey, op: opKey, decision: body, tree };
        };
      } else if (command === 'retry') {
        if (rest.length) throw new Error('retry requires only TICKET');
        const body = jsonBody(stdin);
        object(body, ['op', 'claim', 'reason', 'carry', 'invalidate', 'writer']);
        if (typeof body.claim !== 'string' || typeof body.op !== 'string' || !body.claim || !body.op) throw new Error('Adaptive retry requires claim and op');
        claimKey = body.claim;
        opKey = body.op;
        skeleton = () => ({ type: 'retry', v: 1, phase, claim: claimKey, op: opKey, reason: body.reason, carry: body.carry, writer: body.writer, invalidate: body.invalidate, tree: ZERO_TREE });
        build = () => {
          const { tree, changed } = retrySnapshot(run, body.carry);
          const scope = run.scope ?? [];
          for (const p of [...changed, ...git.changes()]) {
            if (!scope.includes(p)) throw new Error('Retry tree differs outside the claimed scope; inspect before retrying');
          }
          if (run.stage === 'ready') {
            // Ready recovery: only an inspected, real in-scope drift under the
            // previous claim; the fresh baseline is established by carry none.
            if (body.carry !== 'none') throw new Error('Ready recovery retry requires carry none after inspecting the drift');
            if (!run.tree || tree === run.tree) throw new Error('Ready recovery retry requires drift from the last accepted snapshot; use claim');
          }
          if (body.carry === 'valid') {
            const seeds = body.invalidate as string[];
            const invalidated = new Set([...seeds, ...dependentsOf(run.tasks, seeds)]);
            const coveredPaths = new Set(run.tasks.filter(t => invalidated.has(t.id) && t.status !== 'superseded').flatMap(t => t.paths));
            for (const p of changed) {
              if (!coveredPaths.has(p)) throw new Error(`Retry tree change ${p} is not covered by the invalidation list; inspect or use carry none`);
            }
          }
          return { type: 'retry', v: 1, phase, claim: claimKey, op: opKey, reason: body.reason, carry: body.carry, writer: body.writer, invalidate: body.invalidate, tree };
        };
        taskReply = false;
      } else {
        // Writer form: COMMAND TICKET CLAIM OP — ticket is `token`, claim/op follow.
        claimKey = String(rest[0] ?? '');
        opKey = String(rest[1] ?? '');
        if (rest.length !== 2 || !claimKey || !opKey) throw new Error(`${command} requires TICKET CLAIM OP`);
        if (command === 'task-add') {
          const body = jsonBody(stdin);
          object(body, ['finding', 'tasks']);
          build = () => ({ type: 'tasks-added', v: 1, phase, claim: claimKey, op: opKey, finding: body.finding, tasks: body.tasks });
        } else if (command === 'task-start') {
          const body = jsonBody(stdin);
          object(body, ['task']);
          skeleton = () => ({ type: 'task-started', v: 1, phase, claim: claimKey, op: opKey, task: body.task, tree: ZERO_TREE });
          build = () => {
            const { tree } = snapshotDelta(run);
            if (run.tree && tree !== run.tree) throw new Error('Workspace changed since the last checkpoint; checkpoint or inspect before starting');
            return { type: 'task-started', v: 1, phase, claim: claimKey, op: opKey, task: body.task, tree };
          };
        } else if (command === 'task-checkpoint') {
          const body = jsonBody(stdin);
          object(body, ['task', 'outcome', 'result']);
          skeleton = () => ({ type: 'task-checkpoint', v: 1, phase, claim: claimKey, op: opKey, task: body.task, outcome: body.outcome, result: body.result, tree: ZERO_TREE, changed: [] });
          build = () => {
            const { tree, changed } = snapshotDelta(run);
            const task = run.tasks.find(t => t.id === body.task);
            if (task) {
              if (task.kind === 'edit') {
                for (const p of changed) if (!task.paths.includes(p)) throw new Error(`Checkpoint change ${p} outside task paths`);
              } else if (changed.length) {
                throw new Error('Read-only task must checkpoint an empty delta; inspect the drift');
              }
            }
            return { type: 'task-checkpoint', v: 1, phase, claim: claimKey, op: opKey, task: body.task, outcome: body.outcome, result: body.result, tree, changed };
          };
        } else if (command === 'task-replace') {
          const body = jsonBody(stdin);
          object(body, ['finding', 'supersede', 'tasks']);
          build = () => ({ type: 'tasks-replaced', v: 1, phase, claim: claimKey, op: opKey, finding: body.finding, supersede: body.supersede, tasks: body.tasks });
        } else {
          build = () => {
            const body = jsonBody(stdin);
            return { type: 'finding-reported', v: 1, phase, claim: claimKey, op: opKey, finding: body };
          };
        }
      }
      const key = `${claimKey}\u0000${opKey}`;
      const existing = run.ops[key];
      const skeletonData = event(skeleton());
      const isWriterCommand = WRITER_COMMANDS.has(command);
      const expectedClaim = run.stage === 'ready' ? run.lastClaim : run.claimId;
      if (existing) {
        if (fingerprint(skeletonData) !== existing.hash) throw new Error('Operation id was already used with a different payload');
        if (isWriterCommand) {
          if (run.stage !== 'working' || claimKey !== run.claimId) throw new Error('Operation claim does not match the active writer claim');
        } else if (command === 'decision') {
          if (!['working', 'verify', 'ready'].includes(run.stage) || claimKey !== expectedClaim) throw new Error('Decision claim does not fence the active attempt');
        } else if (claimKey !== run.claimId && claimKey !== run.lastClaim) {
          throw new Error('Retry claim does not match the active writer claim');
        }
        if (token !== run.ticket && token !== existing.prev && token !== existing.ticket) {
          throw new Error('Missing or stale ticket; use next or the task view');
        }
        return duplicateAck(run, claimKey, opKey, existing, skeletonData);
      }
      if (token !== run.ticket) throw new Error('Missing or stale ticket; use next or the task view');
      if (isWriterCommand) {
        if (run.stage !== 'working' || claimKey !== run.claimId) throw new Error('Operation claim does not match the active writer claim');
      } else if (command === 'decision') {
        if (!['working', 'verify', 'ready'].includes(run.stage) || claimKey !== expectedClaim) throw new Error('Decision claim does not fence the active attempt');
      } else if (claimKey !== run.claimId && !(run.stage === 'ready' && claimKey === run.lastClaim)) {
        throw new Error('Retry claim does not match the active writer claim');
      }
      if (repo.head !== run.head) throw new Error('Unexpected HEAD; inspect history before continuing');
      checkPlan(run);
      checkScope(run);
      requireUnstaged();
      const data = event(build());
      return save(data, taskReply);
    }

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
      if (run.mode === 'adaptive') {
        const manifest = (run.input as { manifests: { files: string[] }[] }).manifests[run.phase - 1];
        const files = rest.length ? fileList(rest) : manifest.files;
        if (JSON.stringify(files) !== JSON.stringify(manifest.files)) throw new Error('Adaptive claim scope must match the manifest files exactly');
        git.validateScope(files);
        requireUnstaged();
        const { tree } = snapshotDelta(run);
        if (run.tree && tree !== run.tree) throw new Error('Workspace tree changed since the last accepted snapshot; use retry to establish a new baseline');
        return save({ type: 'claim', v: 1, scope: files, claim: randomUUID(), baseTree: tree });
      }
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
      const candidate = git.candidate(run.scope!);
      if (run.mode === 'adaptive') {
        const { tree } = snapshotDelta(run);
        if (tree !== run.tree) throw new Error('Candidate tree differs from the final checkpoint; checkpoint before submitting');
      }
      return save({ type: command, ...candidate, worker: rest[0], handoff: stdin });
    }
    if (command === 'review' && rest.length === 1 && run.stage === 'verify') {
      checkTree(run);
      const parsed = report(stdin);
      if (run.mode === 'adaptive') {
        const manifest = (run.input as { manifests: import('../protocol/index.ts').Manifest[] }).manifests[run.phase - 1];
        const normalized = event({ type: 'review', verifier: rest[0], report: parsed }) as { report: AdaptiveReview };
        if (!('v' in normalized.report)) throw new Error('Adaptive review report must be version 1');
        coverage(normalized.report, manifest);
      }
      return save({ type: command, verifier: rest[0], report: parsed });
    }
    throw new Error(`Invalid command or arguments for ${run.stage}; use next`);
  } finally {
    ledger.close();
  }
}
