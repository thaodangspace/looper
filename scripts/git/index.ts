import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

function git(args: string[], index?: string): Buffer {
  try {
    return execFileSync('git', ['--no-replace-objects', '--literal-pathspecs', ...args], {
      env: index ? { ...process.env, GIT_INDEX_FILE: index } : process.env,
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000, maxBuffer: 4 * 1024 * 1024,
    });
  } catch {
    throw new Error(`Git ${args[0]} failed; check repository state and branch`);
  }
}

const line = (...args: string[]) => git(args).toString('utf8').trimEnd();
const paths = (...args: string[]) => new TextDecoder('utf8', { fatal: true }).decode(git(args)).split('\0').filter(Boolean);

export function repository() {
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY']) {
    if (process.env[key] !== undefined) throw new Error(`Unset ${key} before running Looper`);
  }
  const root = realpathSync(line('rev-parse', '--show-toplevel'));
  if (realpathSync(process.cwd()) !== root) throw new Error('Run from the target Git worktree root');
  const dir = line('rev-parse', '--absolute-git-dir');
  const branch = line('symbolic-ref', '--short', 'HEAD');
  const head = line('rev-parse', '--verify', 'HEAD');
  return { root, dir, branch, head };
}

export function checkWorkspace(dir: string) {
  for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'BISECT_LOG', 'index.lock']) {
    if (existsSync(join(dir, marker))) throw new Error('Finish the pending Git operation first');
  }
  if (paths('ls-files', '--unmerged', '-z').length) throw new Error('Unmerged index');
}

// Pinned plan/spec paths are controlled by their digest pin (and `amend`),
// not by phase scope: callers pass them as exclusions so an amended pin is
// not mistaken for worker drift. Staged pinned edits still surface elsewhere
// through the unstaged-index checks.
export function changes(excluded: string[] = []): string[] {
  const skip = new Set(excluded);
  return [...new Set([
    ...paths('diff', '--no-ext-diff', '--ignore-submodules=none', '--name-only', '--no-renames', '-z', 'HEAD', '--'),
    ...paths('ls-files', '--others', '--exclude-standard', '-z', '--'),
  ])].filter(p => !skip.has(p)).sort();
}

export function requireClean(excluded: string[] = []) {
  if (changes(excluded).length || paths('diff', '--cached', '--name-only', '-z', 'HEAD', '--').filter(p => !excluded.includes(p)).length) {
    throw new Error('A clean Git worktree and index are required; preserve unrelated work');
  }
}

export function fileAt(rev: string, path: string): string {
  return new TextDecoder('utf8', { fatal: true }).decode(git(['show', `${rev}:${path}`]));
}

export function validateScope(scope: string[]) {
  // check-ignore does not accept --literal-pathspecs. Use NUL-separated names on stdin.
  const result = spawnSync('git', ['check-ignore', '-z', '--stdin'], {
    input: scope.join('\0') + '\0', timeout: 10000,
  });
  if (result.status === 0) throw new Error('Ignored paths cannot be claimed or verified');
  if (result.status !== 1) throw new Error('Cannot establish Git ignore policy for scope');
  for (const path of scope) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error('Claim files, not directories');
  }
}

export function candidate(scope: string[], allowStaged = false, excluded: string[] = []) {
  const files = changes(excluded);
  if (!files.length) throw new Error('No changes to verify');
  if (files.some(f => !scope.includes(f))) throw new Error('Changes outside the claimed scope; inspect git status');
  const staged = paths('diff', '--cached', '--no-renames', '--name-only', '-z', 'HEAD', '--').filter(p => !excluded.includes(p));
  if (staged.length && !allowStaged) throw new Error('Unexpected staged changes; the parent alone stages after review');
  // Build a content identity without modifying the real index or user files.
  const temp = mkdtempSync(join(tmpdir(), 'looper-index-'));
  try {
    const index = join(temp, 'index');
    git(['read-tree', 'HEAD'], index);
    git(['add', '--', ...files], index);
    const tree = git(['write-tree'], index).toString().trim();
    if (tree === line('rev-parse', 'HEAD^{tree}')) throw new Error('No committable changes');
    if (staged.length && tree !== line('write-tree')) throw new Error('Staged tree differs from the candidate');
    return { files, tree };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function stagedFiles(): string[] {
  return paths('diff', '--cached', '--no-renames', '--name-only', '-z', 'HEAD', '--');
}

export function headTree(): string {
  return line('rev-parse', 'HEAD^{tree}');
}

// Full visible worktree tree through a temporary index; the real index is untouched.
// `add -A` captures modifications, additions, and deletions while respecting ignore rules.
export function snapshotTree(excluded: string[] = []): string {
  const temp = mkdtempSync(join(tmpdir(), 'looper-index-'));
  try {
    const index = join(temp, 'index');
    git(['read-tree', 'HEAD'], index);
    git(['add', '-A', '--', '.'], index);
    // Restore excluded (pinned) paths to their HEAD entries in the temporary
    // index only, leaving the real index and worktree untouched; a pinned
    // path absent from HEAD is dropped from the snapshot instead.
    for (const p of excluded) {
      try { git(['restore', '--staged', '--source=HEAD', '--', p], index); }
      catch { git(['rm', '--cached', '--ignore-unmatch', '-q', '--', p], index); }
    }
    return git(['write-tree'], index).toString().trim();
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function treeChanges(from: string, to: string): string[] {
  if (from === to) return [];
  return paths('diff', '--no-ext-diff', '--ignore-submodules=none', '--no-renames', '--name-only', '-z', from, to, '--');
}

export function treeExists(tree: string): boolean {
  const result = spawnSync('git', ['--no-replace-objects', 'cat-file', '-e', `${tree}^{tree}`], { stdio: 'ignore', timeout: 10000 });
  return result.status === 0;
}

export function requireStaged(tree: string) {
  if (line('write-tree') !== tree) throw new Error('Stage exactly the reviewed candidate before sealing');
}

export function confirmCommit(head: string, base: string, tree: string, excluded: string[] = []) {
  requireClean(excluded);
  if (line('show', '-s', '--format=%P:%T', head) !== `${base}:${tree}` || line('rev-parse', 'HEAD') !== head) {
    throw new Error('Expected one direct commit of the approved tree');
  }
}
