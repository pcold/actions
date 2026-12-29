import type { CompletedReview } from './review.ts';

export interface HeadReviewInput {
  readonly checkedOut: string;
  readonly currentHead: string;
  readonly forkPoint: string;
  readonly reasons: readonly string[];
  readonly readLastReview: () => Omit<CompletedReview, 'standingPaths'> | undefined;
}

export interface HeadReview {
  readonly passes: boolean;
  readonly message: string;
}

export function judgeHead({
  checkedOut,
  currentHead,
  forkPoint,
  reasons,
  readLastReview,
}: HeadReviewInput): HeadReview {
  if (checkedOut !== currentHead) {
    const message = `The head is now ${currentHead}, not ${checkedOut}. The run for ${currentHead} judges it.`;
    return { passes: false, message };
  }
  if (reasons.length === 0) {
    return { passes: true, message: 'Not high-risk, so it needs no review at its head.' };
  }
  const last = readLastReview();
  if (last?.head === currentHead && last.forkPoint === forkPoint) {
    if (last.blocking) {
      return {
        passes: false,
        message: [
          `The completed review of ${currentHead} has blocking findings.`,
          'Fix a DEFECT. For NEEDS JUSTIFICATION, put the justification in the pull request description.',
          'Then add the re-review label, unless the push already started a review.',
        ].join(' '),
      };
    }
    return { passes: true, message: `A completed review covers the head ${currentHead}, forked from ${forkPoint}.` };
  }
  const recorded = last
    ? `The last completed review covers ${last.head}, forked from ${last.forkPoint}`
    : 'No completed review is recorded';
  return {
    passes: false,
    message: [
      `${recorded}. The head is ${currentHead}, forked from ${forkPoint}. Add the re-review label to review it.`,
      'It needs a review because it is high-risk:',
      ...reasons.map((reason) => `- ${reason}`),
    ].join('\n'),
  };
}
