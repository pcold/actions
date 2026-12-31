import type { MergeCheck } from './mergeOnly.ts';
import { severityPrefix, verdictAt } from './review.ts';
import type { CompletedReview, LatestReview } from './review.ts';
import { reportsDefect, staleThreads } from './staleThreads.ts';
import type { Thread } from './staleThreads.ts';
import { mayReviewConflict, stopOf } from './turn.ts';

export const VERDICT_CHECK = 'Review verdict';
export const VERDICT_STATUS = 'review/verdict';
export const READY_VERDICTS = ['CLEAN', 'PROCEED WITH JUSTIFICATIONS'];

export interface VerdictInput {
  readonly head: string;
  readonly currentHead: string;
  readonly requested: boolean;
  readonly latest: LatestReview;
  readonly refusal?: string;
  readonly readThreads: () => readonly Thread[];
}

export interface VerdictResult {
  readonly passes: boolean;
  readonly message: string;
}

export function passesAt(latest: LatestReview, head: string): boolean {
  return READY_VERDICTS.includes(verdictAt(latest, head) ?? '');
}

export interface Carry {
  readonly latest: LatestReview;
  readonly refusal?: string;
}

export function carryVerdict(
  { last, verdict, uncategorized }: LatestReview,
  head: string,
  readMerges: (last: CompletedReview) => MergeCheck,
  readThreads: VerdictInput['readThreads'],
): Carry {
  const latest = { last, verdict, uncategorized };
  if (!last || last.head === head || !READY_VERDICTS.includes(verdict ?? '')) {
    return { latest };
  }
  const { parent, refusal } = readMerges(last);
  if (refusal) {
    return { latest, refusal };
  }
  if (verdict !== 'CLEAN' && readThreads().some(({ resolved }) => !resolved)) {
    return { latest, refusal: `The verdict is ${verdict}, and a review thread is unresolved.` };
  }
  return { latest: { ...latest, carried: { from: parent, to: head } } };
}

function stopNote({ last }: LatestReview): readonly string[] {
  const stop = last && stopOf(last);
  if (!stop) {
    return [];
  }
  const exception = mayReviewConflict(last) ? ', except a merge that settles a conflict' : '';
  return [`Stopped by ${stop}. No push starts another review${exception}.`];
}

function openDefects(threads: readonly Thread[], { last }: LatestReview, head: string): readonly string[] {
  const prefix = severityPrefix('DEFECT');
  const fixed = last?.head === head ? staleThreads(threads, head, last.standingPaths) : [];
  return threads
    .filter((thread) => !thread.resolved && reportsDefect(thread))
    .filter((thread) => !fixed.includes(thread))
    .map(({ path, opening }) => `${path}: ${opening.slice(prefix.length).split('\n')[0]}`);
}

function stateOf({ last, verdict, carried }: LatestReview, head: string): string {
  if (!last) {
    return 'No completed review is recorded.';
  }
  if (carried?.to === head) {
    return `The review verdict is ${verdict}, carried from ${carried.from} across merge-only ${head}.`;
  }
  if (last.head !== head) {
    const given = verdict === undefined ? '' : ` with the verdict ${verdict}`;
    return `The last completed review covers ${last.head}${given}, not the head ${head}.`;
  }
  return verdict === undefined
    ? `The review of ${head} has no verdict now: a later review is running or did not finish.`
    : `The review verdict is ${verdict} at ${head}.`;
}

export function judgeVerdict(input: VerdictInput): VerdictResult {
  const { head, currentHead, requested, latest, refusal, readThreads } = input;
  if (currentHead !== head) {
    const message = `The head is now ${currentHead}, not ${head}. The run for ${currentHead} judges it.`;
    return { passes: false, message };
  }
  if (requested) {
    return { passes: false, message: `The re-review label is on, so the verdict at ${head} waits for a new review.` };
  }
  const state = stateOf(latest, head);
  if (passesAt(latest, head)) {
    return { passes: true, message: state };
  }
  const defects = openDefects(readThreads(), latest, head);
  const message = [
    state,
    ...(refusal ? [`The verdict does not carry to the head. ${refusal}`] : []),
    ...(latest.uncategorized && verdictAt(latest, head)
      ? [`DEFECT findings without a category from claude-review/src/defectCategories.ts: ${latest.uncategorized}.`]
      : []),
    ...stopNote(latest),
    'Fix the findings that block it, if any. Then add the re-review label, unless a push already started a review.',
    'Open DEFECT threads, besides any comment on a line outside the diff:',
    ...(defects.length > 0 ? defects : ['none']).map((defect) => `- ${defect}`),
  ].join('\n');
  return { passes: false, message };
}
