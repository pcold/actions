import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { historyLine, recordLine, runWithoutPackages } from './fixtures.ts';
import { composeSummary } from './review.ts';
import type { Finding } from './review.ts';

const head = 'b'.repeat(40);
const earlier = 'a'.repeat(40);
const RUN = 'https://github.com/o/r/actions/runs/42';

const GH = `case "$*" in
  *statusCheckRollup*) [[ $* == *"head=${head}"* ]] || exit 1; jq -r "\${@: -1}" checks ;;
  'api repos/o/r/pulls/7 '*) jq -r "\${@: -1}" pull ;;
  'api repos/o/r/issues/7/comments'*) jq -r "\${@: -1}" comments ;;
  'api repos/o/r/statuses/${head} --method POST --silent --input -')
    jq -c . >> log
    [ ! -e nextPull ] || mv nextPull pull ;;
  *) exit 1 ;;
esac
`;

const defect: Finding = { path: 'a.ts', line: 1, severity: 'DEFECT', body: 'Wrong.', posted: false };

function reviewOf(at: string, findings: readonly Finding[] = [], text?: string): object {
  const blocks = findings.length > 0;
  const record = `${recordLine(at, earlier, [], blocks)}\n${historyLine(1, blocks, '')}`;
  const body = `<!-- claude-review -->\n${record}\n${text ?? composeSummary({ findings, notes: '' }, at)}`;
  return { comments: [{ id: 1, user: { login: 'github-actions[bot]' }, body }] };
}

function pullWith(...labels: readonly string[]): object {
  return { base: { sha: earlier }, head: { sha: head }, labels: labels.map((name) => ({ name })) };
}

function checksWith(...nodes: readonly object[]): object {
  return { checks: { data: { repository: { object: { statusCheckRollup: { contexts: { nodes } } } } } } };
}

const reviewCheck = { databaseId: 1, name: 'review / Claude review', status: 'COMPLETED', conclusion: 'SUCCESS' };
const runningCheck = { ...reviewCheck, status: 'IN_PROGRESS', conclusion: null };

function statuses(context: TestContext, files: object, starting = false): readonly (readonly string[])[] {
  const { status, output, log } = runWithoutPackages(context, 'mirror.ts', {
    gh: GH,
    files: { pull: pullWith(), ...checksWith(reviewCheck), ...files },
    environment: {
      HEAD_SHA: head,
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_RUN_ID: '42',
      INPUTS: JSON.stringify({ starting }),
    },
  });
  assert.equal(status, 0, output);
  return log
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const { state, description, context: name, target_url } = JSON.parse(line);
      assert.deepEqual([name, target_url], ['review/verdict', RUN]);
      return [state, description];
    });
}

const WAITING = ['pending', 'Waiting for the review of bbbbbbb'];
const CLEAN = ['success', 'CLEAN at bbbbbbb'];

test('an earlier pass at the same head turns pending when a re-review starts, until it ends', (context) => {
  const passed = reviewOf(head);
  const requested = { pull: pullWith('re-review') };
  assert.deepEqual(statuses(context, passed), [CLEAN]);
  assert.deepEqual(statuses(context, passed, true), [WAITING]);
  assert.deepEqual(statuses(context, { ...passed, ...requested }), [WAITING]);
  assert.deepEqual(statuses(context, { ...passed, ...checksWith(runningCheck) }), [WAITING]);
  const skipped = { ...reviewCheck, databaseId: 2, conclusion: 'SKIPPED' };
  assert.deepEqual(statuses(context, { ...passed, ...checksWith(runningCheck, skipped) }), [WAITING]);
  assert.deepEqual(statuses(context, reviewOf(head, [defect])), [['failure', 'BLOCK at bbbbbbb']]);
});

test('a re-review requested while a pass is being posted turns the status pending again', (context) => {
  assert.deepEqual(statuses(context, { ...reviewOf(head), nextPull: pullWith('re-review') }), [CLEAN, WAITING]);
});

test('a new push flips the status to failure, and a re-review at the head restores it', (context) => {
  assert.deepEqual(statuses(context, reviewOf(earlier)), [['failure', 'No review verdict at bbbbbbb']]);
  assert.deepEqual(statuses(context, reviewOf(head)), [CLEAN]);
});

test('a head without a verdict fails', (context) => {
  const incomplete = reviewOf(head, [], '**Review incomplete** at `bbbbbbb`: it failed');
  for (const files of [{ comments: [] }, incomplete]) {
    assert.deepEqual(statuses(context, files), [['failure', 'No review verdict at bbbbbbb']]);
  }
});
