import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { recordLine, runWithoutPackages } from './fixtures.ts';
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
  'api repos/o/r/issues/7/comments'*) jq -r "\${@: -1}" comments ;;
  *) exit 1 ;;
esac
`;

function summaryWith(record: string): readonly object[] {
  return [{ id: 1, user: { login: 'github-actions[bot]' }, body: `<!-- claude-review -->\n${record}\nDone.` }];
}

function runResolve(context: TestContext, files: Record<string, unknown> = {}, environment: object = {}): EntryRun {
  return runWithoutPackages(context, 'resolve.ts', {
    gh: GH,
    files: {
      page1: page(node('T1'), node('T2', { logins: [BOT, 'someone'] }), node('T3', { path: 'src/standing.ts' })),
      page2: page(node('T4', { openedOn: head }), node('T5'), node('T6', { logins: [BOT, null] })),
      pull: { base: { sha: earlier }, head: { sha: head } },
      comments: summaryWith(recordLine(head, earlier, ['src/standing.ts'])),
      ...files,
    },
    environment: { HEAD_SHA: head, ...environment },
  });
}

test('the resolver resolves every stale thread, on any page, and counts them', (context) => {
  assert.deepEqual(runResolve(context), {
    status: 0,
    output: 'Stale review threads resolved: 2\n',
    log: 'id=T1\nid=T5\n',
  });
});

const PAST = { base: { sha: earlier }, head: { sha: earlier } };
const NO_RECORD = 'no completed review is recorded';
const MOVED_ON = `the head is now ${earlier}, not ${head}`;
const UNRESOLVED: Record<string, { readonly files: Record<string, unknown>; readonly reason: string }> = {
  'the pull request has moved past its head': { files: { pull: PAST }, reason: MOVED_ON },
  'a push lands while it lists the threads': { files: { pushed: PAST }, reason: MOVED_ON },
  'the last completed review covers an earlier head': {
    files: { comments: summaryWith(recordLine(earlier, earlier)) },
    reason: `the last completed review covers ${earlier}, not ${head}`,
  },
  'there is no summary': { files: { comments: [] }, reason: NO_RECORD },
  'no review has completed': { files: { comments: summaryWith('**Review running**') }, reason: NO_RECORD },
  'the record has no readable list of standing paths': {
    files: { comments: summaryWith(recordLine(head, earlier, 'src/standing.ts')) },
    reason: NO_RECORD,
  },
};

for (const [state, { files, reason }] of Object.entries(UNRESOLVED)) {
  test(`the resolver resolves nothing and says why when ${state}`, (context) => {
    const output = `Stale review threads resolved: none, as ${reason}\n`;
    assert.deepEqual(runResolve(context, files), { status: 0, output, log: '' });
  });
}

const WARNING = /^::warning title=Review threads left open::.+\n$/;

test('a missing variable is a one-line warning, never a failed job', (context) => {
  for (const environment of [{ HEAD_SHA: '' }, { PR_NUMBER: '' }]) {
    const { status, output, log } = runResolve(context, {}, environment);
    assert.deepEqual([status, log], [0, '']);
    assert.match(output, WARNING);
  }
});

test('a call GitHub refuses is a one-line warning, never a failed job', (context) => {
  const { status, output, log } = runResolve(context, { refused: 'gh: 100% refused' });
  assert.deepEqual([status, log], [0, '']);
  const annotation = output.split('\n').find((line) => line.startsWith('::'));
  assert.match(`${annotation}\n`, WARNING);
  assert.match(annotation ?? '', /%0A.*100%25 refused/);
});
