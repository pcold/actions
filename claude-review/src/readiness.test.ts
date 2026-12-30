import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { historyLine, recordLine, runWithoutPackages } from './fixtures.ts';
import type { EntryRun } from './fixtures.ts';
import { judgeReadiness } from './readiness.ts';
import type { Check, ReadinessInput } from './readiness.ts';

const head = 'b'.repeat(40);
const earlier = 'a'.repeat(40);
const BOT = 'github-actions';
const pull = { open: true, draft: true, title: 'Add a thing', body: 'It adds it.', head, base: 'main' };
const green: Check = { name: 'gradle check', id: 2, result: 'SUCCESS' };
const nit = { resolved: false, opening: '**NIT** [style] Rename.', authors: [BOT] };
const verdictCheck: Check = { name: 'review / Review verdict', id: 5, result: 'SUCCESS' };
const defect = { ...nit, opening: '**DEFECT** Wrong.' };
const passing: ReadinessInput = {
  head,
  base: 'main',
  pull,
  holdMarker: '[hold]',
  verdict: 'CLEAN',
  threads: [],
  requiredChecks: ['gradle check'],
  checks: [green],
};

const FLIPS: Record<string, Partial<ReadinessInput>> = {
  'a clean review, a green check and no thread': {},
  'justifications without a DEFECT': { verdict: 'PROCEED WITH JUSTIFICATIONS' },
  'a review with nothing but NITs, whose threads are open': { threads: [nit, { ...nit, authors: [BOT, BOT] }] },
  'a resolved DEFECT': { threads: [{ ...defect, resolved: true }] },
  'a skipped required check': { checks: [{ ...green, result: 'SKIPPED' }] },
  'a neutral required check': { checks: [{ ...green, result: 'NEUTRAL' }] },
  'a red check that is not required': { checks: [green, { name: 'other', id: 3, result: 'FAILURE' }] },
  'a required check that passed on its second run': { checks: [green, { ...green, id: 1, result: 'FAILURE' }] },
  'a marker that is turned off': { holdMarker: '' },
  'a verdict check that passed on its second run': {
    checks: [green, verdictCheck, { ...verdictCheck, id: 4, result: 'FAILURE' }],
  },
  'a red check whose name only ends like the verdict check': {
    checks: [green, { ...verdictCheck, name: 'My Review verdict', result: 'FAILURE' }],
  },
};

for (const [state, change] of Object.entries(FLIPS)) {
  test(`${state} flips the draft`, () => {
    assert.deepEqual(judgeReadiness({ ...passing, ...change }), { action: 'flip', reasons: [] });
  });
}

const STAYS: Record<string, readonly [change: Partial<ReadinessInput>, reason: RegExp]> = {
  'a DEFECT': [{ verdict: 'BLOCK' }, /verdict is BLOCK/],
  'a verdict it does not know': [{ verdict: 'MAYBE' }, /verdict is MAYBE/],
  'no verdict at the head': [{ verdict: undefined }, /No completed review/],
  'a red check': [{ checks: [{ ...green, result: 'FAILURE' }] }, /"gradle check" did not pass: FAILURE/],
  'a red verdict check that is not required': [
    { checks: [green, { ...verdictCheck, result: 'FAILURE' }] },
    /"review \/ Review verdict" did not pass: FAILURE/,
  ],
  'a red verdict status': [
    { checks: [green, { name: 'review/verdict', id: 0, result: 'FAILURE' }] },
    /"review\/verdict" did not pass: FAILURE/,
  ],
  'a red verdict check without a caller': [
    { checks: [green, { ...verdictCheck, name: 'Review verdict', result: 'FAILURE' }] },
    /"Review verdict" did not pass: FAILURE/,
  ],
  'a cancelled check': [{ checks: [{ ...green, result: 'CANCELLED' }] }, /did not pass: CANCELLED/],
  'a check that failed on its second run': [
    { checks: [{ ...green, id: 3, result: 'FAILURE' }, green] },
    /did not pass: FAILURE/,
  ],
  'a red status beside a green check of the same name': [
    { checks: [green, { ...green, id: 0, result: 'FAILURE' }] },
    /did not pass: FAILURE/,
  ],
  'no known required check': [{ requiredChecks: [] }, /requires no checks/],
  'an unresolved finding': [{ threads: [nit, defect] }, /threads: 1\./],
  'an unresolved thread of a person': [{ threads: [{ ...nit, authors: ['someone'] }] }, /threads: 1\./],
  'a NIT that a person answered': [{ threads: [{ ...nit, authors: [BOT, 'someone'] }] }, /threads: 1\./],
  'a NIT that a deleted account answered': [{ threads: [{ ...nit, authors: [BOT, null] }] }, /threads: 1\./],
  'a moved head': [{ pull: { ...pull, head: earlier } }, /head is now a{40}/],
  'another base branch': [{ pull: { ...pull, base: 'next' } }, /base branch is now next, not main/],
  'a marker in the title': [{ pull: { ...pull, title: '[HOLD] Add a thing' } }, /contains \[hold\]/],
  'a marker in the description': [{ pull: { ...pull, body: 'Wait.\n[hold]' } }, /contains \[hold\]/],
  'a marker of its own': [{ holdMarker: 'WIP', pull: { ...pull, title: 'wip: thing' } }, /contains WIP/],
  'a pull request that is ready': [{ pull: { ...pull, draft: false } }, /not an open draft/],
  'a closed pull request': [{ pull: { ...pull, open: false } }, /not an open draft/],
  'a DEFECT beside an unfinished check': [{ verdict: 'BLOCK', checks: [] }, /verdict is BLOCK/],
};

for (const [state, [change, reason]] of Object.entries(STAYS)) {
  test(`${state} leaves the draft`, () => {
    const { action, reasons } = judgeReadiness({ ...passing, ...change });
    assert.equal(action, 'leave');
    assert.match(reasons.join('\n'), reason);
  });
}

test('it waits only for a required check or a verdict check that has not finished', () => {
  const unfinished = [
    [],
    [{ ...green, result: 'IN_PROGRESS' }],
    [green, { ...green, id: 3, result: 'QUEUED' }],
    [green, { ...green, id: 0, result: 'PENDING' }],
    [green, { ...verdictCheck, result: 'IN_PROGRESS' }],
    [green, verdictCheck, { name: 'review/verdict', id: 0, result: 'PENDING' }],
  ];
  for (const checks of unfinished) {
    assert.equal(judgeReadiness({ ...passing, checks }).action, 'wait');
  }
});

const GH = `case "$*" in
  *statusCheckRollup*)
    [[ $* == *"head=${head}"* ]] || exit 1
    jq -r "\${@: -1}" checks
    if [ -e nextChecks ]; then mv nextChecks checks; elif [ -e pushed ]; then mv pushed pull; fi ;;
  *reviewThreads*)
    [ ! -e finished ] || cp finished comments
    jq -r "\${@: -1}" threads ;;
  'api repos/o/r/pulls/7 '*) jq -r "\${@: -1}" pull ;;
  'api repos/o/r/issues/7/comments'*) jq -r "\${@: -1}" comments ;;
  'api repos/o/r/rules/branches/release%2F1?'*) jq -r "\${@: -1}" rules ;;
  'pr ready 7 --repo o/r' | 'pr ready 7 --repo o/r --undo') echo "$*" >> log ;;
  *) exit 1 ;;
esac
`;

function pullAt(sha: string, ref = 'release/1'): object {
  return { state: 'open', draft: true, title: 'A', body: null, head: { sha }, base: { ref } };
}

function checksOf(...nodes: readonly object[]): object {
  return { data: { repository: { object: { statusCheckRollup: { contexts: { nodes } } } } } };
}

function commentsOf(text: string, reviewed = head, reviews = 1): readonly object[] {
  const history = historyLine(reviews, 1, '', reviews > 1 ? 'no-progress' : 'progress');
  const record = `${recordLine(reviewed, earlier, [], false)}\n${history}`;
  const body = `<!-- claude-review -->\n${record}\n${text}`;
  return [{ id: 1, user: { login: 'github-actions[bot]' }, body }];
}

const verdictLine = (verdict: string, at = head): string => `**Verdict: ${verdict}** at \`${at.slice(0, 7)}\``;
const run = { databaseId: 1, name: 'gradle check', status: 'COMPLETED', conclusion: 'SUCCESS' };
const running = { ...run, status: 'IN_PROGRESS', conclusion: null };
const lint = { context: 'lint', state: 'SUCCESS' };

const failedVerdict = { ...run, databaseId: 3, name: 'review / Review verdict', conclusion: 'FAILURE' };
const reviewing = { ...running, databaseId: 4, name: 'review / Claude review' };
const cancelled = { ...reviewing, status: 'COMPLETED', conclusion: 'CANCELLED' };

function runReady(context: TestContext, files: Record<string, unknown> = {}, inputs: object = {}): EntryRun {
  const contexts = [{ context: 'gradle check' }, { context: 'lint' }];
  return runWithoutPackages(context, 'ready.ts', {
    gh: GH,
    files: {
      checks: checksOf(run, lint),
      threads: { data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } },
      pull: pullAt(head),
      comments: commentsOf(`${verdictLine('CLEAN')}\n\n- NIT: 0`),
      rules: [
        { type: 'deletion' },
        { type: 'required_status_checks', parameters: { required_status_checks: contexts } },
      ],
      ...files,
    },
    environment: {
      HEAD_SHA: head,
      POLL_SECONDS: '0.01',
      INPUTS: JSON.stringify({
        enabled: true,
        'hold-marker': '[hold]',
        'required-checks': '',
        'wait-minutes': '1',
        ...inputs,
      }),
    },
  });
}

const FLIPPED = 'pr ready 7 --repo o/r\n';

test('the job flips a draft whose gates pass', (context) => {
  const { status, output, log } = runReady(context);
  assert.deepEqual([status, log], [0, FLIPPED], output);
});

const carried = `### CLEAN (carried from ${earlier} across merge-only ${head})\n${verdictLine('CLEAN', earlier)}`;

test('the job flips a draft whose verdict was carried to the head, but to no other commit', (context) => {
  const { status, output, log } = runReady(context, { comments: commentsOf(carried, earlier) });
  assert.deepEqual([status, log], [0, FLIPPED], output);
  const elsewhere = carried.replace(head, 'c'.repeat(40));
  assert.equal(runReady(context, { comments: commentsOf(elsewhere, earlier) }).log, '');
});

test('the job waits for a check that is still running, then flips', (context) => {
  const { status, output, log } = runReady(context, {
    checks: checksOf(running, lint),
    nextChecks: checksOf(run, lint),
  });
  assert.deepEqual([status, log], [0, FLIPPED], output);
  assert.match(output, /"gradle check" has not finished: IN_PROGRESS/);
});

test('the names that a caller lists replace the rules of the base branch', (context) => {
  const files = { checks: checksOf(run) };
  assert.equal(runReady(context, files, { 'required-checks': 'gradle check\n' }).log, FLIPPED);
  assert.equal(runReady(context, files, { 'wait-minutes': '0' }).log, '');
});

const LEFT: Record<string, readonly [files: Record<string, unknown>, reason: RegExp]> = {
  'a push lands while it runs': [{ pushed: pullAt(earlier) }, /head is now a{40}/],
  'a push lands while it waits': [
    { checks: checksOf(running, lint), nextChecks: checksOf(run, lint), pushed: pullAt(earlier) },
    /head is now a{40}/,
  ],
  'the base branch changes while it waits': [
    { checks: checksOf(running, lint), nextChecks: checksOf(run, lint), pushed: pullAt(head, 'main') },
    /base branch is now main/,
  ],
  'the last review covers an earlier head': [
    { comments: commentsOf(verdictLine('CLEAN', earlier), earlier) },
    /No completed review/,
  ],
  'a new review is running': [{ comments: commentsOf('**Review running** at `bbbbbbb`') }, /No completed review/],
  'the review finishes while it lists the threads': [
    { comments: commentsOf('**Review running** at `bbbbbbb`'), finished: commentsOf(verdictLine('CLEAN')) },
    /No completed review/,
  ],
  'only the notes call it clean': [
    { comments: commentsOf(`${verdictLine('CLEAN')}\n\n${verdictLine('BLOCK')}`) },
    /verdict is BLOCK/,
  ],
  'there is no summary': [{ comments: [] }, /No completed review/],
  'the base branch has no rules': [{ rules: [] }, /requires no checks/],
};

for (const [state, [files, reason]] of Object.entries(LEFT)) {
  test(`the job leaves the draft, passes and says why when ${state}`, (context) => {
    const { status, output, log } = runReady(context, files);
    assert.deepEqual([status, log], [0, ''], output);
    assert.match(output, /^::notice title=Not marked ready::/m);
    assert.match(output, reason);
    assert.equal(/^The check "gradle check" has not finished: IN_PROGRESS\.$/m.test(output), 'nextChecks' in files);
  });
}

test('the job stops waiting after wait-minutes', (context) => {
  const { status, output, log } = runReady(context, { checks: { data: {} } }, { 'wait-minutes': '0' });
  assert.deepEqual([status, log], [0, ''], output);
  assert.match(output, /has not finished: not reported/);
});

test('a wait-minutes that is no number in range fails the job', (context) => {
  for (const minutes of ['soon', '-1', '51']) {
    const { status, output, log } = runReady(context, {}, { 'wait-minutes': minutes });
    assert.deepEqual([status, log], [1, '']);
    assert.match(output, /wait-minutes must be/);
  }
});

const UNDONE = 'pr ready 7 --repo o/r --undo\n';
const published = { ...pullAt(head), draft: false };

const DRAFTED: Record<string, readonly object[]> = {
  'a BLOCK at the head': commentsOf(verdictLine('BLOCK'), head, 2),
  'a BLOCK at an older head': commentsOf(verdictLine('BLOCK', earlier), earlier, 2),
  'a CLEAN at an older head': commentsOf(verdictLine('CLEAN', earlier), earlier, 5),
  'a cancelled review, whose summary still says that it runs,': commentsOf(
    '**Review running** at `bbbbbbb`',
    earlier,
    2,
  ),
  'a review that did not finish': commentsOf('**Review incomplete** at `bbbbbbb`: it failed', earlier, 2),
};

for (const [state, comments] of Object.entries(DRAFTED)) {
  test(`${state} returns the pull request to draft once a rule stops the reviews`, (context) => {
    const checks = checksOf(cancelled, failedVerdict);
    const { status, output, log } = runReady(context, { pull: published, checks, comments });
    assert.deepEqual([status, log], [0, UNDONE], output);
    assert.match(output, /^::warning title=Returned to draft::/m);
  });
}

const blocked = commentsOf(verdictLine('BLOCK'), head, 2);

const KEPT: Record<string, Record<string, unknown>> = {
  'a passing verdict at the head': { comments: commentsOf(verdictLine('CLEAN'), head, 2) },
  'a verdict that was carried to the head': { comments: commentsOf(carried, earlier, 2) },
  'a BLOCK that no rule stops': { comments: commentsOf(verdictLine('BLOCK'), head, 1) },
  'a review that is running': { checks: checksOf(failedVerdict, reviewing) },
  'a review that is running while an edit skips another': {
    checks: checksOf(failedVerdict, reviewing, { ...cancelled, databaseId: 5, conclusion: 'SKIPPED' }),
  },
  'a decision to review that is running': {
    checks: checksOf(failedVerdict, { ...reviewing, name: 'review / Decide' }),
  },
  'a verdict check that has not finished': {
    checks: checksOf(failedVerdict, { ...reviewing, name: 'review / Review verdict' }),
  },
  'a caller of the action alone, which has no verdict check,': { checks: checksOf(run) },
  'no review': { comments: [] },
  'a newer head': { pull: { ...published, head: { sha: earlier } } },
  'a closed pull request': { pull: { ...published, state: 'closed' } },
};

for (const [state, files] of Object.entries(KEPT)) {
  test(`${state} leaves a pull request that is no draft as it is`, (context) => {
    const { status, output, log } = runReady(context, {
      pull: published,
      checks: checksOf(failedVerdict),
      comments: blocked,
      ...files,
    });
    assert.deepEqual([status, output, log], [0, 'It is not a draft, and nothing returns it to one.\n', '']);
  });
}

test('a draft stays one after a rule stops the reviews', (context) => {
  const { status, output, log } = runReady(context, { comments: blocked });
  assert.deepEqual([status, log], [0, ''], output);
  assert.match(output, /verdict is BLOCK/);
});
