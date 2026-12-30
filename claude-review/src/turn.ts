import { spawnSync } from 'node:child_process';

import { git, isAncestor, patchOf } from './mergeOnly.ts';
import { historyOf } from './review.ts';
import type { CompletedReview } from './review.ts';

export const REVIEW_CEILING = 5;

export function stopOf(last: CompletedReview): string | undefined {
  const { reviews, progress } = historyOf(last);
  if (reviews >= REVIEW_CEILING) {
    return `ceiling: ${reviews} reviews are done, and the ceiling is ${REVIEW_CEILING}`;
  }
  if (progress === 'repeated-defect') {
    return `repeated-defect: the review of ${last.head} found a DEFECT that an earlier review had reported`;
  }
  return progress === 'no-progress'
    ? `no-progress: the review of ${last.head} did not find fewer DEFECTs than the one before it`
    : undefined;
}

export function mayReviewConflict(last: CompletedReview): boolean {
  const { reviews, defects } = historyOf(last);
  return reviews < REVIEW_CEILING && defects === 0;
}

export interface TurnInput {
  readonly forced: boolean;
  readonly reopened: boolean;
  readonly head: string;
  readonly currentHead: string;
  readonly readLastReview: () => CompletedReview | undefined;
  readonly changedSince: (last: CompletedReview) => boolean;
  readonly settlesConflict: (last: CompletedReview) => boolean;
}

export interface Turn {
  readonly decision: 'review' | 'skip' | 'hold';
  readonly reason: string;
}

export function decideTurn(input: TurnInput): Turn {
  const { forced, reopened, head, currentHead, readLastReview, changedSince, settlesConflict } = input;
  if (currentHead !== head) {
    return { decision: 'hold', reason: `the head is now ${currentHead}, not ${head}` };
  }
  if (forced) {
    return { decision: 'review', reason: 'the re-review label forces it' };
  }
  const last = readLastReview();
  if (!last) {
    return { decision: 'review', reason: 'no completed review is recorded' };
  }
  const decision = reopened && last.head !== head ? 'hold' : 'skip';
  if (mayReviewConflict(last) && settlesConflict(last)) {
    const reason = `only merges of the base follow the review of ${last.head}, and one settles a conflict`;
    return { decision: 'review', reason };
  }
  const stop = stopOf(last);
  if (stop) {
    return { decision, reason: stop };
  }
  return changedSince(last)
    ? { decision: 'review', reason: `the diff changed since the review of ${last.head}, and no rule stops a review` }
    : { decision, reason: `the diff is the one reviewed at ${last.head}, apart from merges of the base` };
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
  if (!isAncestor(earlier, head, cwd)) {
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
