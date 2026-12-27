import { execFileSync } from 'node:child_process';

import { pullTips, SEVERITIES, severityPrefix } from './review.ts';

export interface Thread {
  readonly id: string;
  readonly resolved: boolean;
  readonly path: string;
  /** The commit of its first comment, or null once GitHub no longer has it. */
  readonly openedOn: string | null;
  /** The body of its first comment. */
  readonly opening: string;
  /** Each comment's, where null is a deleted account. */
  readonly authors: readonly (string | null)[];
}

// GraphQL's name for the poster REST calls github-actions[bot].
const POSTER = 'github-actions';

/**
 * The earlier findings a review at `head` left behind. It does not repost one that still stands, so a thread in a
 * file of `standingPaths` may be the only place that finding lives.
 */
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

function threadsOf(pull: string): readonly Thread[] {
  const [owner, name] = (process.env.GITHUB_REPOSITORY ?? '').split('/');
  const variables = ['-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `pull=${pull}`];
  return graphql(THREADS, ...variables, '--paginate', '--jq', EACH_THREAD)
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const RESOLVE = 'mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }';

/** Returns how many it resolved: none once the head has moved, when a newer review's threads would look stale. */
export function resolveStaleThreads(pull: string, head: string, standingPaths: readonly string[]): number {
  const stale = staleThreads(threadsOf(pull), head, standingPaths);
  // Read after the threads, so none of them can be from a later head's review.
  if (pullTips(pull).head !== head) {
    return 0;
  }
  stale.forEach(({ id }) => graphql(RESOLVE, '-f', `id=${id}`));
  return stale.length;
}
