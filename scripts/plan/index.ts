import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { text } from '../evidence/index.ts';
import { manifestJson, type Manifest } from '../protocol/index.ts';

export type Phase = { number: number; title: string; start: number; end: number; verification: number; manifest?: Manifest };

// Index Markdown, never interpret the plan as executable input.
export function phases(source: string): Phase[] {
  const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/);
  const result: Phase[] = [];
  let fence = '';
  let manifestLines: string[] | undefined;
  let current: Phase | undefined;
  for (const [i, line] of lines.entries()) {
    if (fence) {
      if (line.trim().startsWith(fence) && [...line.trim()].every(c => c === fence[0])) {
        if (manifestLines) {
          if (!current) throw new Error('looper-phase manifest outside a phase');
          if (current.manifest) throw new Error('Exactly one looper-phase manifest per phase');
          current.manifest = manifestJson(manifestLines.join('\n'));
          manifestLines = undefined;
        }
        fence = '';
      } else if (manifestLines) {
        manifestLines.push(line);
      }
      continue;
    }
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (opening) {
      fence = opening[1];
      if (opening[2].trim() === 'looper-phase') {
        if (!current) throw new Error('looper-phase manifest outside a phase');
        manifestLines = [];
      }
      continue;
    }
    if (/^\s*(?:Locked at:|status:\s*(?:blocked|draft|historical|superseded))/i.test(line)) {
      throw new Error('Locked or inactive plan: use an explicitly approved remaining-phase plan');
    }
    if (/^ {0,3}##\s/.test(line)) {
      if (current) current.end = i;
      current = undefined;
      if (!/^ {0,3}##\s+Phase\b/i.test(line) || /^ {0,3}##\s+Phase order\s*$/i.test(line)) continue;
      const match = /^ {0,3}##\s+Phase\s+(\d+)\s*[-—–:.]\s*(.+)$/i.exec(line);
      if (!match || Number(match[1]) !== result.length + 1 || result.length >= 100) {
        throw new Error(`Expected a titled Phase ${result.length + 1} in order (maximum 100 phases)`);
      }
      current = { number: result.length + 1, title: text(match[2], 180), start: i + 1, end: lines.length, verification: 0 };
      result.push(current);
    } else if (current && /^(?:#{3,6}\s+Verification\b|(?:\*\*)?Verification(?:\*\*)?:)/i.test(line)) {
      current.verification = i + 1;
    }
  }
  if (fence || !result.length || result.some(p => !p.verification)) {
    throw new Error('Expected numbered phases with Verification: or ### Verification and closed fences');
  }
  return result;
}

// Canonical identity of the ordered manifest set, echoed by the controller.
export function contractDigest(manifests: Manifest[]): string {
  return createHash('sha256').update(JSON.stringify(manifests)).digest('hex');
}

function document(path: string) {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Expected a regular plan/spec file up to 1 MiB');
  return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
}

export function loadPlan(file: string, spec?: string | null) {
  const plan = realpathSync(file);
  if (spec === undefined && basename(plan).includes('_impl_')) {
    const pair = join(dirname(plan), basename(plan).replace('_impl_', '_spec_'));
    if (!existsSync(pair)) throw new Error('Missing matching specification; supply its path explicitly');
    spec = pair;
  }
  const companion = spec ? realpathSync(spec) : null;
  const source = document(plan);
  const digest = createHash('sha256').update(JSON.stringify([plan, source, companion, companion && document(companion)])).digest('hex');
  return { plan, spec: companion, digest, phases: phases(source) };
}
