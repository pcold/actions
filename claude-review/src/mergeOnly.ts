import { execFileSync, spawnSync } from 'node:child_process';

export interface MergeCheck {
  readonly parent: string;
  readonly refusal?: string;
}

export function git(cwd: string, ...args: readonly string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: Infinity });
}

export function isAncestor(earlier: string, later: string, cwd: string): boolean {
  return spawnSync('git', ['merge-base', '--is-ancestor', earlier, later], { cwd }).status === 0;
}

export function patchOf(base: string, head: string, cwd: string, ...flags: readonly string[]): string {
  const plain = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--full-index'];
  const args = ['diff', ...plain, '--ignore-submodules=none', ...flags, `${base}...${head}`];
  const input = execFileSync('git', args, { cwd, maxBuffer: Infinity });
  const [id = ''] = execFileSync('git', ['patch-id', '--verbatim'], { cwd, input, encoding: 'utf8' }).split(' ');
  return id;
}

export function takesOneSide(merge: string, parents: readonly string[], cwd: string): boolean {
  const [ours = [], theirs = []] = ['ours', 'theirs'].map((side) => {
    const args = ['merge-tree', '--write-tree', '--no-messages', '-X', side, ...parents];
    const { status, stdout, stderr } = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: Infinity });
    const [tree] = stdout?.split('\n') ?? [];
    if (!tree || (status !== 0 && status !== 1)) {
      throw new Error(`git merge-tree failed for ${merge}: ${stderr}`);
    }
    const flags = ['-r', '--name-only', '--no-renames', '--ignore-submodules=none', '-z'];
    return git(cwd, 'diff-tree', ...flags, tree, merge).split('\0').filter(Boolean);
  });
  return !ours.some((path) => theirs.includes(path));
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
  if (!takesOneSide(commit, [parent, merged], cwd)) {
    return { parent, refusal: `${commit} blends a conflict, or has an edit that the merge does not make.` };
  }
  const [before, after] = [parent, commit].map((tip) => patchOf(base, tip, cwd, '--unified=0'));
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
