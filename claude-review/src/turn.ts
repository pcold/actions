import { execFileSync, spawnSync } from 'node:child_process';

import { historyOf } from './review.ts';
import type { CompletedReview } from './review.ts';

const REVIEW_CAP = 2;

export interface TurnInput {
  readonly action: string;
  readonly checkedOut: string;
  readonly readCurrentHead: () => string;
  readonly readLastReview: () => CompletedReview | undefined;
  readonly changedSince: (last: CompletedReview) => boolean;
}

export interface Turn {
  readonly review: boolean;
  readonly reason: string;
}

export function decideTurn({
  action,
  checkedOut,
  readCurrentHead,
  readLastReview,
  changedSince,
}: TurnInput): Turn {
  if (action === 'labeled') {
    return { review: true, reason: 'the re-review label forces it' };
  }
  const currentHead = action === 'synchronize' ? readCurrentHead() : checkedOut;
  if (currentHead !== checkedOut) {
    return { review: false, reason: `the head is now ${currentHead}, whose own run decides` };
  }
  const last = readLastReview();
  if (!last) {
    return { review: true, reason: 'no completed review is recorded' };
  }
  const { reviews, defect } = historyOf(last);
  if (reviews >= REVIEW_CAP) {
    return { review: false, reason: `${reviews} reviews are done, and the limit is ${REVIEW_CAP}` };
  }
  if (!defect) {
    return { review: false, reason: `the review of ${last.head} found no DEFECT` };
  }
  return changedSince(last)
    ? { review: true, reason: `the review of ${last.head} found a DEFECT, and the diff changed since` }
    : { review: false, reason: `the diff is the one reviewed at ${last.head}, apart from merges of the base` };
}

function git(cwd: string, ...args: readonly string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: Infinity });
}

export function patchOf(base: string, head: string, cwd: string): string {
  const input = execFileSync('git', ['diff', '--no-renames', '--full-index', `${base}...${head}`], {
    cwd,
    maxBuffer: Infinity,
  });
  const [id = ''] = execFileSync('git', ['patch-id', '--verbatim'], { cwd, input, encoding: 'utf8' }).split(' ');
  return id;
}

function takesOneSide(merge: string, parents: readonly string[], cwd: string): boolean {
  const [ours = [], theirs = []] = ['ours', 'theirs'].map((side) => {
    const args = ['merge-tree', '--write-tree', '--no-messages', '-X', side, ...parents];
    const { status, stdout, stderr } = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: Infinity });
    const [tree] = stdout?.split('\n') ?? [];
    if (!tree || (status !== 0 && status !== 1)) {
      throw new Error(`git merge-tree failed for ${merge}: ${stderr}`);
    }
    return git(cwd, 'diff-tree', '-r', '--name-only', '--no-renames', '-z', tree, merge).split('\0').filter(Boolean);
  });
  return !ours.some((path) => theirs.includes(path));
}

export function onlyMerges(earlier: string, base: string, head: string, cwd: string): boolean {
  if (spawnSync('git', ['merge-base', '--is-ancestor', earlier, head], { cwd }).status !== 0) {
    return false;
  }
  return git(cwd, 'rev-list', '--parents', `${earlier}..${head}`, `^${base}`)
    .split('\n')
    .filter(Boolean)
    .every((line) => {
      const [commit = '', ...parents] = line.split(' ');
      return parents.length === 2 && takesOneSide(commit, parents, cwd);
    });
}

export function changedSince(last: CompletedReview, base: string, head: string, cwd: string): boolean {
  return patchOf(base, head, cwd) !== historyOf(last).patch && !onlyMerges(last.head, base, head, cwd);
}
