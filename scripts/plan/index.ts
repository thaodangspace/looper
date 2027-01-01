import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { text } from '../evidence/index.ts';
import { comparePhaseIds, manifestJson, parsePhaseId, PHASE_KINDS, type Manifest, type PhaseKind } from '../protocol/index.ts';

// `id` is the stable heading ID (`0`, `2R`, `11b`); document order is the
// execution order. `position` (and its legacy alias `number`) is the 1-based
// internal index only.
export type Phase = { id: string; position: number; number: number; title: string; start: number; end: number; verification: number; kind: PhaseKind; dependsOn: string[]; manifest?: Manifest };

// Identity of each phase section's exact lines, used to pin completed phases
// against plan amendments (`amend`).
export function sectionDigests(source: string, list: Phase[]): string[] {
  const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/);
  return list.map(p => createHash('sha256').update(lines.slice(p.start - 1, p.end).join('\n')).digest('hex'));
}

type FieldName = 'locked at' | 'verification' | 'status' | 'kind' | 'depends on';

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
  const named = /^(locked\s+at|verification|depends\s+on|status|kind)(?![a-z])/i.exec(rest);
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
  let kindSeen = false;
  let dependsSeen = false;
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
    const where = current ? ` in Phase ${current.id} \u2014 ${current.title}` : ' before the first phase';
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
      const match = /^ {0,3}##\s+Phase\s+(\S+)\s*[-—–:.]\s*(.*)$/i.exec(line);
      const parsed = match ? parsePhaseId(match[1]) : undefined;
      if (!match || !parsed || result.length >= 100) {
        throw new Error(`Expected a titled Phase with a valid id (digits plus at most one short letter suffix, e.g. 0, 2 or 2R) at line ${i + 1} (maximum 100 phases)`);
      }
      if (!match[2].trim()) throw new Error(`Expected a titled Phase at line ${i + 1}`);
      const title = text(match[2], 180);
      if (result.some(p => comparePhaseIds(p.id, parsed.id) === 0)) {
        throw new Error(`Duplicate phase id ${parsed.id} at line ${i + 1}: phase ids must be unique without regard to case`);
      }
      const previous = result.at(-1);
      if (previous && comparePhaseIds(previous.id, parsed.id) > 0) {
        throw new Error(`Phase order goes backward at line ${i + 1}: Phase ${parsed.id} may not follow Phase ${previous.id}; document order is execution order`);
      }
      const position = result.length + 1;
      current = { id: parsed.id, position, number: position, title, start: i + 1, end: lines.length, verification: 0, kind: 'change', dependsOn: [] };
      kindSeen = false;
      dependsSeen = false;
      result.push(current);
    } else if (current && field?.name === 'kind') {
      const where2 = `Phase ${current.id} \u2014 ${current.title}`;
      if (kindSeen) throw new Error(`${where2} has more than one Kind field (second at line ${i + 1}); expected at most one`);
      kindSeen = true;
      const value = field.value.replace(/[. ,;]+$/, '').trim();
      const token = value.split(/\s+/)[0]?.toLowerCase() ?? '';
      if (!(PHASE_KINDS as readonly string[]).includes(token)) {
        throw new Error(`Invalid Kind ${JSON.stringify(value.slice(0, 60))} in ${where2} at line ${i + 1}; expected change, evidence or gate`);
      }
      current.kind = token as PhaseKind;
    } else if (current && field?.name === 'depends on') {
      const where2 = `Phase ${current.id} \u2014 ${current.title}`;
      const raw = field.value.trim().replace(/[. ;]+$/, '');
      // Prose lines such as "Depends on: Phase 1 interface defaults" stay prose
      // for older plans; a value starting with a phase id is a formal
      // declaration and is validated strictly below.
      if (/^\d/.test(raw)) {
        if (dependsSeen) throw new Error(`${where2} has more than one Depends on field (second at line ${i + 1}); expected at most one`);
        dependsSeen = true;
        if (!/^\d+[A-Za-z]{0,2}(?:[\s,;]+\d+[A-Za-z]{0,2})*$/.test(raw)) {
          throw new Error(`Malformed Depends on value ${JSON.stringify(raw.slice(0, 80))} in ${where2} at line ${i + 1}; expected comma-separated earlier phase ids, e.g. Depends on: 1, 3`);
        }
        const deps = raw.split(/[\s,;]+/).filter(Boolean).map(token => parsePhaseId(token)!.id);
        if (new Set(deps.map(d => d.toLowerCase())).size !== deps.length) {
          throw new Error(`Duplicate dependency in ${where2} at line ${i + 1}: Depends on lists each phase once`);
        }
        current.dependsOn = deps;
      }
    } else if (current && (field?.name === 'verification' || /^ {0,3}#{3,6}\s+(?:\*\*|__|`)?\s*Verification\b/i.test(line))) {
      if (current.verification) {
        throw new Error(`Phase ${current.id} \u2014 ${current.title} has more than one Verification field (second at line ${i + 1}); expected exactly one per phase`);
      }
      current.verification = i + 1;
    }
  }
  if (fence || !result.length) {
    throw new Error('Expected numbered phases with Verification: or ### Verification and closed fences');
  }
  const missing = result.find(p => !p.verification);
  if (missing) {
    throw new Error(`Phase ${missing.id} \u2014 ${missing.title} is missing a Verification field (expected exactly one Verification:, ### Verification, or list/bold/code form per phase)`);
  }
  for (const [index, phase] of result.entries()) {
    for (const dep of phase.dependsOn) {
      const at = result.findIndex(p => p.id.toLowerCase() === dep.toLowerCase());
      if (at < 0) {
        throw new Error(`Phase ${phase.id} \u2014 ${phase.title} Depends on unknown phase ${dep}; dependencies must name earlier phases in this plan`);
      }
      if (at >= index) {
        throw new Error(`Phase ${phase.id} \u2014 ${phase.title} Depends on later phase ${dep}; a phase may depend only on earlier phases`);
      }
    }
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
  const list = phases(source);
  return { plan, spec: companion, digest, phases: list, sectionDigests: sectionDigests(source, list) };
}
