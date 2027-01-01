import type { Event } from '../protocol/index.ts';

type Of<T> = Extract<Event, { type: T }>;
export type Entry = { ticket: string; date: string; data: Event };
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
  commits: { phase: number; head: string; date: string; handoff: string }[];
};

export function finished(run: Run) {
  return run.stage === 'complete' || run.stage === 'abandoned';
}

function repair(run: Run, feedback: string): Run {
  return { ...run, stage: run.attempt >= 4 ? 'blocked' : 'ready', feedback, candidate: undefined, review: undefined };
}

// Pure replay: time, identity, Git facts and harness reports come from the caller.
export function apply(prior: Run | undefined, entry: Entry): Run {
  const { ticket, date, data } = entry;
  if (data.type === 'init') {
    if (prior && !finished(prior)) throw new Error('Active run: use next or status');
    return { ticket, input: data, head: data.head, phase: 1, attempt: 0, stage: 'ready', commits: [] };
  }
  if (!prior || finished(prior)) throw new Error('No active run');
  const run = { ...prior, ticket };
  switch (data.type) {
    case 'claim':
      if (run.stage !== 'ready') break;
      if (run.scope && JSON.stringify(run.scope) !== JSON.stringify(data.scope)) throw new Error('Repair may not change scope');
      return { ...run, stage: 'working', attempt: run.attempt + 1, scope: data.scope };
    case 'submit':
      if (run.stage !== 'working') break;
      if (data.files.some(file => !run.scope?.includes(file))) throw new Error('File outside scope');
      return { ...run, stage: 'verify', candidate: data };
    case 'review':
      if (run.stage !== 'verify') break;
      if (run.candidate?.worker === data.verifier) throw new Error('Use an independent verifier');
      if (data.report.verdict === 'fail') return repair(run, data.report.summary);
      return { ...run, stage: 'approved', review: data };
    case 'retry':
      if (!['working', 'verify', 'approved'].includes(run.stage)) break;
      return repair(run, data.reason);
    case 'seal':
      if (run.stage !== 'approved') break;
      return { ...run, stage: 'committing' };
    case 'record': {
      if (run.stage !== 'committing' || !run.candidate) break;
      const done = run.phase === run.input.count;
      const receipt = { phase: run.phase, head: data.head, date, handoff: run.candidate.handoff };
      return { input: run.input, ticket, stage: done ? 'complete' : 'ready', head: data.head,
        phase: done ? run.phase : run.phase + 1, attempt: 0, commits: [...run.commits, receipt] };
    }
    case 'abandon': return { ...run, stage: 'abandoned', feedback: data.reason };
  }
  throw new Error(`Cannot ${data.type} while ${run.stage}`);
}
