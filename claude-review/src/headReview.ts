import type { ReviewedHead } from './review.ts';

export interface HeadReviewInput {
  /** The head this run checked out, which the pull request may have moved past. */
  readonly checkedOut: string;
  /** The pull request's head now. */
  readonly head: string;
  readonly forkPoint: string;
  /** Why the pull request is high-risk; none when it is not. */
  readonly reasons: readonly string[];
  /** Read only for a high-risk pull request, so no other can fail on the call. */
  readonly reviewed: () => ReviewedHead | undefined;
}

export interface HeadReview {
  readonly passes: boolean;
  readonly message: string;
}

export function judgeHead({ checkedOut, head, forkPoint, reasons, reviewed }: HeadReviewInput): HeadReview {
  if (checkedOut !== head) {
    return { passes: false, message: `The head is now ${head}, not ${checkedOut}. The run for ${head} judges it.` };
  }
  if (reasons.length === 0) {
    return { passes: true, message: 'Not high-risk, so it needs no review at its head.' };
  }
  const last = reviewed();
  if (last?.head === head && last.forkPoint === forkPoint) {
    return { passes: true, message: `A completed review covers the head ${head}, forked from ${forkPoint}.` };
  }
  const recorded = last
    ? `The last completed review covers ${last.head}, forked from ${last.forkPoint}`
    : 'No completed review is recorded';
  return {
    passes: false,
    message: [
      `${recorded}. The head is ${head}, forked from ${forkPoint}. Add the re-review label to review it.`,
      'It needs a review because it is high-risk:',
      ...reasons.map((reason) => `- ${reason}`),
    ].join('\n'),
  };
}
