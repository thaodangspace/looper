import { execute } from '../workflow/index.ts';

const usage = `Run from the target Git worktree root:
  init PLAN [SPEC]                 start a clean, ordered plan
  next | status                   inspect the next action or ledger
  claim TICKET FILE...            reserve one writer and literal paths
  submit TICKET WORKER_ID         stdin: handoff text
  review TICKET VERIFIER_ID       stdin: review JSON
  seal TICKET                     claim the staged, approved commit once
  record TICKET                   reconcile the parent's local commit
  retry TICKET                    stdin: reason; only after the child stops
  abandon TICKET                  stdin: user-approved reason; preserves files`;

async function input() {
  if (process.stdin.isTTY) throw new Error('Supply a bounded report on stdin');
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
    const stdin = ['submit', 'review', 'retry', 'abandon'].includes(args[0]) ? await input() : '';
    console.log(JSON.stringify(execute(args, stdin)));
  }
} catch (error) {
  console.error(JSON.stringify({ error: error instanceof Error ? error.message : 'Command failed' }));
  process.exitCode = 1;
}
