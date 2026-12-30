import { gh, latestReview, severityPrefix, verdictAt } from './review.ts';
import type { LatestReview } from './review.ts';
import { POSTER, rowsOf, threadsOf } from './staleThreads.ts';
import type { Thread } from './staleThreads.ts';
import { stopOf } from './turn.ts';
import { passesAt, READY_VERDICTS, VERDICT_CHECK, VERDICT_STATUS } from './verdict.ts';

export interface PullState {
  readonly open: boolean;
  readonly draft: boolean;
  readonly title: string;
  readonly body: string;
  readonly head: string;
  readonly base: string;
}

export interface Check {
  readonly name: string;
  readonly id: number;
  readonly result: string;
}

export interface ReadinessInput {
  readonly head: string;
  readonly base: string;
  readonly pull: PullState;
  readonly holdMarker: string;
  readonly verdict: string | undefined;
  readonly threads: readonly Pick<Thread, 'resolved' | 'opening' | 'authors'>[];
  readonly requiredChecks: readonly string[];
  readonly checks: readonly Check[];
}

export interface Readiness {
  readonly action: 'flip' | 'wait' | 'leave';
  readonly reasons: readonly string[];
}

const STATUS_ID = 0;
const REVIEW_CHECKS = ['Decide', 'Claude review'];
const PASSED = ['SUCCESS', 'NEUTRAL', 'SKIPPED'];
const FAILED = ['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STALE', 'STARTUP_FAILURE'];

function isFinished(result: string): boolean {
  return [...PASSED, ...FAILED].includes(result);
}

function isUnansweredNit({ opening, authors }: ReadinessInput['threads'][number]): boolean {
  return opening.startsWith(severityPrefix('NIT')) && authors.every((author) => author === POSTER);
}

function namesOf(checks: readonly Check[], job: string): readonly string[] {
  const names = checks.map(({ name }) => name).filter((name) => name === job || name.endsWith(` / ${job}`));
  return [...new Set(names)];
}

function resultsOf(checks: readonly Check[]): (name: string) => string {
  const ordered = [...checks].sort((a, b) => a.id - b.id);
  const latest = [...new Map(ordered.map((check) => [`${check.id === STATUS_ID} ${check.name}`, check])).values()];
  return (name) => {
    const results = latest.filter((check) => check.name === name).map(({ result }) => result);
    const failed = results.find((result) => FAILED.includes(result));
    return failed ?? results.find((result) => !PASSED.includes(result)) ?? results[0] ?? 'not reported';
  };
}

export interface DraftInput extends Pick<ReadinessInput, 'head' | 'pull' | 'checks'> {
  readonly latest: LatestReview;
}

export function isReviewing(checks: readonly Check[]): boolean {
  const reviews = REVIEW_CHECKS.flatMap((job) => namesOf(checks, job));
  return checks.some(({ name, result }) => reviews.includes(name) && !isFinished(result));
}

export function failsVerdict(checks: readonly Check[]): boolean {
  const resultOf = resultsOf(checks);
  return namesOf(checks, VERDICT_CHECK).some((name) => FAILED.includes(resultOf(name)));
}

export function returnsToDraft({ head, pull, checks, latest }: DraftInput): boolean {
  const current = pull.open && !pull.draft && pull.head === head;
  const stopped = latest.last !== undefined && stopOf(latest.last) !== undefined;
  return current && failsVerdict(checks) && !isReviewing(checks) && stopped && !passesAt(latest, head);
}

export function judgeReadiness(input: ReadinessInput): Readiness {
  const { head, base, pull, holdMarker, verdict, threads, requiredChecks, checks } = input;
  if (!pull.open || !pull.draft) {
    return { action: 'leave', reasons: ['It is not an open draft.'] };
  }
  if (pull.head !== head) {
    return { action: 'leave', reasons: [`The head is now ${pull.head}, not ${head}.`] };
  }
  if (pull.base !== base) {
    return { action: 'leave', reasons: [`The base branch is now ${pull.base}, not ${base}.`] };
  }
  const marker = holdMarker.toLowerCase();
  const held = marker !== '' && [pull.title, pull.body].some((text) => text.toLowerCase().includes(marker));
  const unresolved = threads.filter((thread) => !thread.resolved && !isUnansweredNit(thread)).length;
  const resultOf = resultsOf(checks);
  const verdicts = [VERDICT_CHECK, VERDICT_STATUS].flatMap((name) => namesOf(checks, name));
  const gates = [...new Set([...requiredChecks, ...verdicts])];
  const unfinished = gates.filter((name) => !isFinished(resultOf(name)));
  const blockers = [
    ...(held ? [`Its title or description contains ${holdMarker}.`] : []),
    ...(verdict === undefined ? [`No completed review has a verdict at ${head}.`] : []),
    ...(verdict !== undefined && !READY_VERDICTS.includes(verdict) ? [`The review verdict is ${verdict}.`] : []),
    ...(unresolved > 0 ? [`Unresolved review threads: ${unresolved}.`] : []),
    ...(requiredChecks.length === 0 ? ['The base branch requires no checks. Set required-checks.'] : []),
    ...gates
      .filter((name) => FAILED.includes(resultOf(name)))
      .map((name) => `The check "${name}" did not pass: ${resultOf(name)}.`),
  ];
  const waits = unfinished.map((name) => `The check "${name}" has not finished: ${resultOf(name)}.`);
  if (blockers.length > 0) {
    return { action: 'leave', reasons: [...blockers, ...waits] };
  }
  return { action: waits.length > 0 ? 'wait' : 'flip', reasons: waits };
}

const PULL = `{open: (.state == "open"), draft, title, body: (.body // ""), head: .head.sha, base: .base.ref} | tojson`;

export function pullState(pull: string): PullState {
  return JSON.parse(gh(`pulls/${pull}`, ['--jq', PULL]));
}

function linesOf(text: string): readonly string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

export function requiredChecksOf(listed: string, base: string): readonly string[] {
  const names = linesOf(listed);
  if (names.length > 0) {
    return names;
  }
  const each = '.[] | select(.type == "required_status_checks") | .parameters.required_status_checks[].context';
  return linesOf(gh(`rules/branches/${encodeURIComponent(base)}?per_page=100`, ['--paginate', '--jq', each]));
}

const CHECKS = `query($owner: String!, $name: String!, $head: GitObjectID!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    object(oid: $head) {
      ... on Commit {
        statusCheckRollup {
          contexts(first: 100, after: $endCursor) {
            pageInfo { hasNextPage endCursor }
            nodes {
              ... on CheckRun { databaseId name status conclusion }
              ... on StatusContext { context state }
            }
          }
        }
      }
    }
  }
}`;
const EACH_CHECK = `.data.repository.object.statusCheckRollup.contexts.nodes[]? | {
  name: (.name // .context), id: (.databaseId // ${STATUS_ID}), result: (.conclusion // .state // .status)
} | tojson`;

export function checksAt(head: string): readonly Check[] {
  return rowsOf<Check>(CHECKS, EACH_CHECK, '-f', `head=${head}`);
}

export function isDraftDue(pull: string, head: string): boolean {
  const checks = checksAt(head);
  const latest = latestReview(pull);
  return returnsToDraft({ head, checks, latest, pull: pullState(pull) });
}

export function readinessOf(
  pull: string,
  settings: Pick<ReadinessInput, 'head' | 'base' | 'holdMarker' | 'requiredChecks'>,
): Readiness {
  const checks = checksAt(settings.head);
  const verdict = verdictAt(latestReview(pull), settings.head);
  const threads = threadsOf(pull);
  return judgeReadiness({ ...settings, checks, threads, verdict, pull: pullState(pull) });
}
