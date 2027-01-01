import { execute } from '../workflow/index.ts';

const usage = `Run from the target Git worktree root:
  init [--adaptive] PLAN [SPEC]   start a clean, ordered plan (adaptive: one looper-phase manifest per phase)
  next | status                   inspect the next action or ledger
  claim TICKET [FILE...]          reserve one writer and literal paths (adaptive: manifest files, exact; evidence: no files)
  submit TICKET WORKER_ID         stdin: handoff text (up to 8 KiB; evidence: unchanged-tree report)
  review TICKET VERIFIER_ID       stdin: review JSON (adaptive v1: objective/check coverage)
  seal TICKET                     claim the staged, approved commit once (change phases only)
  record TICKET                   reconcile the parent's local commit; evidence: receipt the checked HEAD;
                                  gate: stdin JSON {approved:true,decision,approvedBy} from the user (await-user)
  retry TICKET                    stdin: reason (legacy) or JSON {op,claim,writer,reason,carry,invalidate} (adaptive; in ready, carry "none" with the previous claim after inspecting drift)
  abandon TICKET                  stdin: user-approved reason; preserves files
  extend TICKET FILE...           stdin: JSON {reason, approvedBy}; add files to the phase scope (legacy only)
  amend-preview [PLAN [SPEC]]     read-only: digest and changed phases of the pinned (or given) documents
  amend TICKET [PLAN [SPEC]]      stdin: JSON {reason, approvedBy, digest}; replace the pin (digest from amend-preview)
Adaptive writer tasks (bounded stdin, active claim only):
  task-add TICKET CLAIM OP        stdin: JSON {finding, tasks[]}
  task-start TICKET CLAIM OP      stdin: JSON {task}
  task-checkpoint TICKET CLAIM OP stdin: JSON {task, outcome, result}
  task-replace TICKET CLAIM OP    stdin: JSON {finding, supersede[], tasks[]}
  finding TICKET CLAIM OP         stdin: JSON finding object
  tasks CLAIM                     current task view and ticket for the active claim
Parent decisions:
  decision TICKET OP              stdin: JSON {id, findings, disposition, justification, tasks, evidence}`;

async function input(forgiving = false) {
  if (process.stdin.isTTY) {
    if (forgiving) return '';
    throw new Error('Supply a bounded report on stdin');
  }
  const parts: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 16384) throw new Error('Input exceeds 16 KiB');
    parts.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
}

process.umask(0o077);
const args = process.argv.slice(2);
try {
  if (!args.length || args[0] === '--help') console.log(usage);
  else {
    const needsStdin = ['submit', 'review', 'retry', 'abandon', 'extend', 'amend', 'task-add', 'task-start', 'task-checkpoint', 'task-replace', 'finding', 'decision', 'record'].includes(args[0]);
    // `record` reads stdin only for a gate decision; a terminal invocation
    // for a change/evidence receipt supplies nothing and proceeds.
    const stdin = needsStdin ? await input(args[0] === 'record') : '';
    console.log(JSON.stringify(execute(args, stdin)));
  }
} catch (error) {
  console.error(JSON.stringify({ error: error instanceof Error ? error.message : 'Command failed' }));
  process.exitCode = 1;
}
