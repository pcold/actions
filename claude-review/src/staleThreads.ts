import { execFileSync } from 'node:child_process';

import { gh, lastCompletedReview, pullTips, SEVERITIES, severityPrefix } from './review.ts';
import type { EarlierDefect } from './review.ts';

export interface Thread {
  readonly id: string;
  readonly resolved: boolean;
  readonly path: string;
  /** The commit of its first comment, or null once GitHub no longer has it. */
  readonly openedOn: string | null;
  readonly opening: string;
  /** Each comment's, where null is a deleted account. */
  readonly authors: readonly (string | null)[];
}

// GraphQL's name for the poster REST calls github-actions[bot].
export const POSTER = 'github-actions';

export function staleThreads(
  threads: readonly Thread[],
  head: string,
  standingPaths: readonly string[],
): readonly Thread[] {
  return threads.filter(
    ({ resolved, path, openedOn, opening, authors }) =>
      !resolved &&
      openedOn !== head &&
      authors.every((author) => author === POSTER) &&
      SEVERITIES.some((severity) => opening.startsWith(severityPrefix(severity))) &&
      !standingPaths.includes(path),
  );
}

function graphql(query: string, ...flags: readonly string[]): string {
  const args = ['api', 'graphql', '-f', `query=${query}`, ...flags];
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: Infinity });
}

// `gh --paginate` sets $endCursor and reads pageInfo.
const THREADS = `query($owner: String!, $name: String!, $pull: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pull) {
      reviewThreads(first: 100, after: $endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved path
          comments(first: 100) { nodes { author { login } body originalCommit { oid } } }
        }
      }
    }
  }
}`;
const EACH_THREAD = `.data.repository.pullRequest.reviewThreads.nodes[] | .comments.nodes as $comments | {
  id, path, resolved: .isResolved, openedOn: $comments[0].originalCommit.oid, opening: $comments[0].body,
  authors: [$comments[].author.login]
} | tojson`;

export function rowsOf<T>(query: string, each: string, ...flags: readonly string[]): readonly T[] {
  const [owner, name] = (process.env.GITHUB_REPOSITORY ?? '').split('/');
  const repository = ['-f', `owner=${owner}`, '-f', `name=${name}`];
  return graphql(query, ...repository, ...flags, '--paginate', '--jq', each)
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function threadsOf(pull: string): readonly Thread[] {
  return rowsOf(THREADS, EACH_THREAD, '-F', `pull=${pull}`);
}

export function reportsDefect({ authors, opening }: Thread): boolean {
  return authors[0] === POSTER && opening.startsWith(severityPrefix('DEFECT'));
}

const OUTSIDE_DIFF =
  '.[] | select(.user.login == "github-actions[bot]" and (.body | test("^`[^`]+` [*]{2}DEFECT[*]{2} ")))';

export function earlierDefects(pull: string): readonly EarlierDefect[] {
  const flags = ['--paginate', '--jq', `${OUTSIDE_DIFF} | {resolved: false, text: .body} | tojson`];
  const outside = gh(`issues/${pull}/comments?per_page=100`, flags).split('\n').filter(Boolean);
  const threads = threadsOf(pull).filter(reportsDefect);
  return [
    ...threads.map(({ path, resolved, opening }) => ({ resolved, text: `\`${path}\` ${opening}` })),
    ...outside.map((line) => JSON.parse(line)),
  ];
}

const RESOLVE = 'mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }';

/** Returns how many it resolved, or why none. */
export function resolveStaleThreads(pull: string, head: string): string {
  const last = lastCompletedReview(pull);
  if (last?.head !== head) {
    return last
      ? `none, as the last completed review covers ${last.head}, not ${head}`
      : 'none, as no completed review is recorded';
  }
  const stale = staleThreads(threadsOf(pull), head, last.standingPaths);
  const { head: currentHead } = pullTips(pull);
  if (currentHead !== head) {
    return `none, as the head is now ${currentHead}, not ${head}`;
  }
  stale.forEach(({ id }) => graphql(RESOLVE, '-f', `id=${id}`));
  return String(stale.length);
}
