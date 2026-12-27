import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { runWithoutPackages } from './fixtures.ts';
import type { EntryRun } from './fixtures.ts';
import { staleThreads } from './staleThreads.ts';
import type { Thread } from './staleThreads.ts';

const head = 'b'.repeat(40);
const earlier = 'a'.repeat(40);
const BOT = 'github-actions';
const stale: Thread = {
  id: 'T',
  resolved: false,
  path: 'src/a.ts',
  openedOn: earlier,
  opening: '**DEFECT** Wrong.',
  authors: [BOT],
};

test('an unanswered finding of any severity from an earlier head is stale, even if its commit is gone', () => {
  const threads = [
    stale,
    { ...stale, opening: '**NEEDS JUSTIFICATION** Why?' },
    { ...stale, opening: '**NIT** Rename.' },
    { ...stale, authors: [BOT, BOT] },
    { ...stale, openedOn: null },
  ];
  assert.deepEqual(staleThreads(threads, head, ['src/b.ts']), threads);
});

const LEFT: Record<string, Partial<Thread>> = {
  'is already resolved': { resolved: true },
  'was opened on this head': { openedOn: head },
  'was answered by a person': { authors: [BOT, 'someone'] },
  'was answered by a deleted account': { authors: [BOT, null] },
  'was opened by a person': { authors: ['someone'] },
  'was opened by another workflow': { opening: 'Lint: **NIT** unused import.' },
  'is in a file where a finding still stands': { path: 'src/standing.ts' },
};

for (const [reason, change] of Object.entries(LEFT)) {
  test(`a thread that ${reason} is left`, () => {
    assert.deepEqual(staleThreads([{ ...stale, ...change }], head, ['src/standing.ts']), []);
  });
}

function node(id: string, { path = 'src/a.ts', logins = [BOT] as (string | null)[], openedOn = earlier } = {}): object {
  const comments = logins.map((login) => ({
    author: login && { login },
    body: '**NIT** Rename.\nPlease.',
    originalCommit: { oid: openedOn },
  }));
  return { id, isResolved: false, path, comments: { nodes: comments } };
}

function page(...nodes: readonly object[]): object {
  return { data: { repository: { pullRequest: { reviewThreads: { nodes } } } } };
}

const GH = `case "$*" in *reviewThreads*) [ ! -e pushed ] || cp pushed pull ;; esac
case "$*" in
  *resolveReviewThread*) [ ! -e refused ] || { cat refused >&2; exit 1; }; echo "\${@: -1}" >> log ;;
  *--paginate*'after: $endCursor'* | *'after: $endCursor'*--paginate*) jq -r "\${@: -1}" page1 page2 ;;
  *graphql*) jq -r "\${@: -1}" page1 ;;
  'api repos/o/r/pulls/7 '*) jq -r "\${@: -1}" pull ;;
  *) exit 1 ;;
esac
`;

function runResolve(context: TestContext, environment: object, files: Record<string, unknown> = {}): EntryRun {
  return runWithoutPackages(context, 'resolve.ts', {
    gh: GH,
    files: {
      page1: page(node('T1'), node('T2', { logins: [BOT, 'someone'] }), node('T3', { path: 'src/standing.ts' })),
      page2: page(node('T4', { openedOn: head }), node('T5'), node('T6', { logins: [BOT, null] })),
      pull: { base: { sha: earlier }, head: { sha: head } },
      ...files,
    },
    environment: { HEAD_SHA: head, STANDING_PATHS: '["src/standing.ts"]', ...environment },
  });
}

test('the resolver resolves every stale thread, on any page, and counts them', (context) => {
  assert.deepEqual(runResolve(context, {}), {
    status: 0,
    output: 'Stale review threads resolved: 2\n',
    log: 'id=T1\nid=T5\n',
  });
});

test('the resolver resolves nothing once the pull request has moved past its head', (context) => {
  const { status, output, log } = runResolve(context, {}, { pull: { base: { sha: earlier }, head: { sha: earlier } } });
  assert.deepEqual([status, output, log], [0, 'Stale review threads resolved: 0\n', '']);
});

test('a push while the resolver lists the threads leaves them all open', (context) => {
  const pushed = { base: { sha: earlier }, head: { sha: earlier } };
  const { status, output, log } = runResolve(context, {}, { pushed });
  assert.deepEqual([status, output, log], [0, 'Stale review threads resolved: 0\n', '']);
});

const WARNING = /^::warning title=Review threads left open::.+\n$/;

test('without a readable list of standing paths the resolver resolves nothing, and warns', (context) => {
  for (const STANDING_PATHS of [undefined, '', '***', '{}', 'null', '"src/a.ts"', '[1]']) {
    const { status, output, log } = runResolve(context, { STANDING_PATHS });
    assert.deepEqual([status, log], [0, ''], String(STANDING_PATHS));
    assert.match(output, WARNING);
  }
});

test('a call GitHub refuses is a one-line warning, never a failed job', (context) => {
  const { status, output, log } = runResolve(context, {}, { refused: 'gh: 100% refused' });
  assert.deepEqual([status, log], [0, '']);
  const annotation = output.split('\n').find((line) => line.startsWith('::'));
  assert.match(`${annotation}\n`, WARNING);
  assert.match(annotation ?? '', /%0A.*100%25 refused/);
});
