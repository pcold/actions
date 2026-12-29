import { git, isAncestor, patchOf, takesOneSide } from './mergeOnly.ts';
import { historyOf } from './review.ts';
import type { CompletedReview } from './review.ts';

export const REVIEW_CAP = 2;

export interface TurnInput {
  readonly forced: boolean;
  readonly reopened: boolean;
  readonly head: string;
  readonly readLastReview: () => CompletedReview | undefined;
  readonly changedSince: (last: CompletedReview) => boolean;
}

export interface Turn {
  readonly decision: 'review' | 'skip' | 'hold';
  readonly reason: string;
}

export function decideTurn({ forced, reopened, head, readLastReview, changedSince }: TurnInput): Turn {
  if (forced) {
    return { decision: 'review', reason: 'the re-review label forces it' };
  }
  const last = readLastReview();
  if (!last) {
    return { decision: 'review', reason: 'no completed review is recorded' };
  }
  const decision = reopened && last.head !== head ? 'hold' : 'skip';
  const { reviews, defect } = historyOf(last);
  if (reviews >= REVIEW_CAP) {
    return { decision, reason: `${reviews} reviews are done, and the limit is ${REVIEW_CAP}` };
  }
  if (!defect) {
    return { decision, reason: `the review of ${last.head} found no DEFECT` };
  }
  return changedSince(last)
    ? { decision: 'review', reason: `the review of ${last.head} found a DEFECT, and the diff changed since` }
    : { decision, reason: `the diff is the one reviewed at ${last.head}, apart from merges of the base` };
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
