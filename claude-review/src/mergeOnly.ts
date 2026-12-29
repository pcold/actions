import { execFileSync, spawnSync } from 'node:child_process';

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export interface MergeCheck {
  readonly parent: string;
  readonly refusal?: string;
  readonly conflict?: boolean;
}

export function git(cwd: string, ...args: readonly string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: Infinity });
}

export function isAncestor(earlier: string, later: string, cwd: string): boolean {
  return spawnSync('git', ['merge-base', '--is-ancestor', earlier, later], { cwd }).status === 0;
}

export function patchOf(base: string, head: string, cwd: string, options: readonly string[] = [], context = 3): string {
  const plain = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--full-index'];
  const flags = [...plain, '--ignore-submodules=none', `--unified=${context}`];
  const args = [...options, 'diff', ...flags, `${base}...${head}`];
  const input = execFileSync('git', args, { cwd, maxBuffer: Infinity });
  const [id = ''] = execFileSync('git', ['patch-id', '--verbatim'], { cwd, input, encoding: 'utf8' }).split(' ');
  return id;
}

function mergedTree(attributes: string, parents: readonly string[], cwd: string): string | undefined {
  const args = [`--attr-source=${attributes}`, 'merge-tree', '--write-tree', '--no-messages', ...parents];
  const { status, stdout, stderr } = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: Infinity });
  if (status !== 0 && status !== 1) {
    throw new Error(`git merge-tree failed for ${parents.join(' and ')}: ${stderr}`);
  }
  return status === 0 ? stdout.trim() : undefined;
}

export function checkMerge(base: string, head: string, cwd: string): MergeCheck {
  git(cwd, 'rev-parse', '--verify', `${base}^{commit}`);
  if (git(cwd, 'rev-parse', '--is-shallow-repository').trim() === 'true') {
    throw new Error('the checkout is shallow, and the check needs the full history');
  }
  const [commit = '', parent = '', merged, ...more] = git(cwd, 'rev-list', '--parents', '--max-count=1', head)
    .trim()
    .split(' ');
  if (isAncestor(commit, base, cwd)) {
    return { parent, refusal: `${commit} is already on ${base}.` };
  }
  if (!merged || more.length > 0) {
    return { parent, refusal: `${commit} is not a merge of two commits.` };
  }
  if (!isAncestor(merged, base, cwd)) {
    return { parent, refusal: `${commit} merges ${merged}, which is not on ${base}.` };
  }
  const trees = [EMPTY_TREE, parent, merged].map((attributes) => mergedTree(attributes, [parent, merged], cwd));
  if (trees.includes(undefined)) {
    return { parent, refusal: `${commit} settles a conflict, and no review covers how.`, conflict: true };
  }
  const committed = git(cwd, 'rev-parse', `${commit}^{tree}`).trim();
  if (trees.some((tree) => tree !== committed)) {
    return { parent, refusal: `${commit} has an edit that the merge does not make.` };
  }
  const [before, after] = [parent, commit].map((tip) => patchOf(base, tip, cwd, [`--attr-source=${EMPTY_TREE}`], 0));
  return before === after
    ? { parent }
    : { parent, refusal: `The lines that differ from ${base} are not the same at ${commit} as at ${parent}.` };
}

export function checkMerges(reviewed: string, base: string, head: string, cwd: string): MergeCheck {
  const check = checkMerge(base, head, cwd);
  return check.refusal || check.parent === reviewed
    ? check
    : { ...checkMerges(reviewed, base, check.parent, cwd), parent: check.parent };
}

export function settlesConflict(reviewed: string, base: string, head: string, cwd: string): boolean {
  let settled = false;
  let tip = head;
  while (tip !== reviewed) {
    const { parent, refusal, conflict = false } = checkMerge(base, tip, cwd);
    if (refusal && !conflict) {
      return false;
    }
    settled ||= conflict;
    tip = parent;
  }
  return settled;
}
