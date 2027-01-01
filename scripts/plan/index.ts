import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { text } from '../evidence/index.ts';
import { manifestJson, type Manifest } from '../protocol/index.ts';

export type Phase = { number: number; title: string; start: number; end: number; verification: number; manifest?: Manifest };

type FieldName = 'locked at' | 'verification' | 'status';

// Strip optional indentation, a list mark, and bold/code marks around a field
// name; the colon may sit inside or outside those marks. A field name that
// does not start the (mark-stripped) line, or has no colon directly after the
// name and its marks, is ordinary prose and returns undefined.
function fieldLine(line: string): { name: FieldName; value: string } | undefined {
  let rest = line.replace(/^\s+/, '').replace(/^(?:[-*+]\s+)/, '');
  for (;;) {
    const open = /^(?:\*\*|__|`+)\s*/.exec(rest);
    if (!open) break;
    rest = rest.slice(open[0].length);
  }
  const named = /^(locked\s+at|verification|status)(?![a-z])/i.exec(rest);
  if (!named) return undefined;
  const name = named[1].toLowerCase().replace(/\s+/g, ' ') as FieldName;
  let value = rest.slice(named[0].length);
  let colon = false;
  for (;;) {
    value = value.trimStart();
    if (value.startsWith(':')) { colon = true; value = value.slice(1); continue; }
    const mark = /^(?:\*\*|__|`+)\s*/.exec(value);
    if (!mark) break;
    value = value.slice(mark[0].length);
  }
  if (!colon) return undefined;
  return { name, value: value.trim().replace(/[\s*_`]+$/, '') };
}

// An empty Locked at field, or one holding only parenthesized prose such as
// `(filled in at lock time)`, is a placeholder and no evidence. A code value,
// SHA-like token, or date inside the parentheses is a filled marker instead.
function lockedPlaceholder(raw: string): boolean {
  const value = raw.replace(/[.,]$/, '');
  if (!raw) return true;
  const paren = /^\((.*)\)$/.exec(value);
  if (!paren) return false;
  const inner = paren[1].trim();
  if (!inner) return true;
  return !inner.includes('`') && !/\b[0-9a-f]{7,40}\b/i.test(inner) && !/\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b/.test(inner);
}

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
    const field = fieldLine(line);
    const where = current ? ` in Phase ${current.number} \u2014 ${current.title}` : ' before Phase 1';
    if (field?.name === 'locked at' && !lockedPlaceholder(field.value)) {
      throw new Error(`Locked or inactive plan at line ${i + 1}${where}: filled Locked at marker; use an explicitly approved remaining-phase plan`);
    }
    if (field?.name === 'status') {
      const status = field.value.split(/\s+/)[0]?.replace(/^[`*_]+|[`*_]+$/g, '') ?? '';
      const inactive = /^(blocked|draft|historical|superseded)(?![a-z])/i.exec(status);
      if (inactive) {
        throw new Error(`Locked or inactive plan at line ${i + 1}${where}: inactive status \"${inactive[1].toLowerCase()}\"; use an explicitly approved remaining-phase plan`);
      }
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
    } else if (current && (field?.name === 'verification' || /^ {0,3}#{3,6}\s+(?:\*\*|__|`)?\s*Verification\b/i.test(line))) {
      if (current.verification) {
        throw new Error(`Phase ${current.number} \u2014 ${current.title} has more than one Verification field (second at line ${i + 1}); expected exactly one per phase`);
      }
      current.verification = i + 1;
    }
  }
  if (fence || !result.length) {
    throw new Error('Expected numbered phases with Verification: or ### Verification and closed fences');
  }
  const missing = result.find(p => !p.verification);
  if (missing) {
    throw new Error(`Phase ${missing.number} \u2014 ${missing.title} is missing a Verification field (expected exactly one Verification:, ### Verification, or list/bold/code form per phase)`);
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
