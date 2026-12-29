import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { historyLine, recordLine, repository, runWithoutPackages } from './fixtures.ts';
import type { Repository } from './fixtures.ts';
import type { CompletedReview } from './review.ts';
import { changedSince, decideTurn, patchOf } from './turn.ts';
import type { Turn, TurnInput } from './turn.ts';

const head = 'b'.repeat(40);
const earlier = 'a'.repeat(40);

function reviewed(reviews: number, defect: boolean): CompletedReview {
  return { head: earlier, forkPoint: earlier, standingPaths: [], blocking: defect, history: { reviews, defect, patch: '' } };
}

function decide(input: Partial<TurnInput>): Turn {
  return decideTurn({
    action: 'synchronize',
    checkedOut: head,
    readCurrentHead: () => head,
    readLastReview: () => undefined,
    changedSince: () => true,
    ...input,
  });
}

test('the first push is reviewed, and so is any head while no review has completed', () => {
  for (const action of ['opened', 'reopened', 'synchronize']) {
    assert.equal(decide({ action }).review, true, action);
  }
});

test('a fix push after a DEFECT is reviewed', () => {
  assert.equal(decide({ readLastReview: () => reviewed(1, true) }).review, true);
});

test('a push after a review without a DEFECT is not', () => {
  const { review, reason } = decide({ readLastReview: () => reviewed(1, false) });
  assert.equal(review, false);
  assert.match(reason, /no DEFECT/);
});

test('a push after a DEFECT that leaves the diff as it was is not', () => {
  assert.equal(decide({ readLastReview: () => reviewed(1, true), changedSince: () => false }).review, false);
});

test('a third review never starts, whatever the event but the label', () => {
  for (const action of ['opened', 'reopened', 'synchronize']) {
    assert.equal(decide({ action, readLastReview: () => reviewed(2, true) }).review, false, action);
    assert.equal(decide({ action, readLastReview: () => reviewed(3, true) }).review, false, action);
  }
});

test('the label forces a review, and nothing else is read', () => {
  const unread = (): never => assert.fail('something was read');
  const forced = decide({ action: 'labeled', readCurrentHead: unread, readLastReview: unread, changedSince: unread });
  assert.equal(forced.review, true);
});

test('a record from before histories counts as one review, whose blocking findings stand for a DEFECT', () => {
  for (const blocking of [true, false]) {
    const { history: _history, ...last } = reviewed(1, blocking);
    assert.equal(decide({ readLastReview: () => last }).review, blocking);
  }
});

test('a push that a newer one overtook leaves the review to it, but an opened pull request does not', () => {
  const readCurrentHead = () => earlier;
  assert.equal(decide({ readCurrentHead }).review, false);
  assert.equal(decide({ action: 'opened', readCurrentHead }).review, true);
});

const LINES = Array.from({ length: 30 }, (_, index) => `line ${index}`);

function text(changes: Record<number, string> = {}): string {
  return `${LINES.map((line, index) => changes[index] ?? line).join('\n')}\n`;
}

interface Pull extends Repository {
  readonly last: CompletedReview;
  readonly changed: () => boolean;
  readonly mergeBase: (...flags: readonly string[]) => void;
}

function pullRequest(context: TestContext): Pull {
  const repo = repository(context);
  const { directory, git, commit } = repo;
  const fork = commit({ 'a.txt': text(), 'b.txt': text() });
  git('switch', '--quiet', '--create', 'topic');
  const reviewedHead = commit({ 'a.txt': text({ 15: 'ours' }) });
  const history = { reviews: 1, defect: true, patch: patchOf('main', reviewedHead, directory) };
  const last = { head: reviewedHead, forkPoint: fork, standingPaths: [], history };
  return {
    ...repo,
    last,
    changed: () => changedSince(last, 'main', git('rev-parse', 'HEAD'), directory),
    mergeBase: (...flags) => git('merge', '--quiet', '--no-edit', '--no-ff', ...flags, 'main'),
  };
}

function advanceBase({ git, commit }: Pull, content: string): void {
  git('switch', '--quiet', 'main');
  commit({ 'a.txt': content, 'c.txt': 'new\n' });
  git('switch', '--quiet', 'topic');
}

function conflict(pull: Pull): void {
  advanceBase(pull, text({ 15: 'theirs' }));
  assert.throws(() => pull.mergeBase());
}

test('a commit that edits the diff changes it, even in whitespace alone', (context) => {
  const pull = pullRequest(context);
  assert.equal(pull.changed(), false);
  pull.commit({ 'a.txt': text({ 15: '  ours' }) });
  assert.equal(pull.changed(), true);
});

test('an empty commit, an amended message or a rebase leaves the diff as it was', (context) => {
  const pull = pullRequest(context);
  pull.commit({});
  assert.equal(pull.changed(), false);
  pull.git('reset', '--quiet', '--hard', pull.last.head);
  pull.git('commit', '--quiet', '--amend', '--message', 'Reworded');
  assert.equal(pull.changed(), false);
  advanceBase(pull, text({ 2: 'theirs' }));
  pull.git('rebase', '--quiet', 'main');
  assert.equal(pull.changed(), false);
});

test('a merge of the base alone does not change the diff, even right beside its lines', (context) => {
  const pull = pullRequest(context);
  advanceBase(pull, text({ 2: 'theirs', 13: 'theirs' }));
  pull.mergeBase();
  assert.notEqual(patchOf('main', 'HEAD', pull.directory), pull.last.history?.patch);
  assert.equal(pull.changed(), false);
});

test('a merge that settles its conflict with either side does not change the diff', (context) => {
  for (const side of ['--ours', '--theirs']) {
    const pull = pullRequest(context);
    conflict(pull);
    pull.git('checkout', side, 'a.txt');
    pull.git('commit', '--quiet', '--all', '--no-edit');
    assert.equal(pull.changed(), false, side);
  }
});

test('a merge that blends a conflict, or edits a file beside it, changes the diff', (context) => {
  const edits: readonly Record<string, string>[] = [
    { 'a.txt': text({ 15: 'ours and theirs' }) },
    { 'a.txt': text({ 15: 'ours' }), 'b.txt': text({ 3: 'edited' }) },
  ];
  for (const files of edits) {
    const pull = pullRequest(context);
    conflict(pull);
    for (const [path, content] of Object.entries(files)) {
      writeFileSync(join(pull.directory, path), content);
    }
    pull.git('commit', '--quiet', '--all', '--no-edit');
    assert.equal(pull.changed(), true, JSON.stringify(Object.keys(files)));
  }
});

test('a fix pushed together with a merge of the base changes the diff', (context) => {
  const pull = pullRequest(context);
  advanceBase(pull, text({ 2: 'theirs' }));
  pull.mergeBase();
  pull.commit({ 'a.txt': text({ 2: 'theirs', 15: 'fixed' }) });
  assert.equal(pull.changed(), true);
});

test('a merge of another branch changes the diff', (context) => {
  const pull = pullRequest(context);
  pull.git('switch', '--quiet', '--create', 'other', 'main');
  pull.commit({ 'b.txt': text({ 3: 'other' }) });
  pull.git('switch', '--quiet', 'topic');
  pull.git('merge', '--quiet', '--no-edit', 'other');
  assert.equal(pull.changed(), true);
});

test('a push that drops the reviewed commit, or a changed binary file, changes the diff', (context) => {
  const pull = pullRequest(context);
  pull.git('reset', '--quiet', '--hard', 'main');
  assert.equal(pull.changed(), true);
  const { git, commit, directory } = repository(context);
  commit({});
  git('switch', '--quiet', '--create', 'topic');
  const patches = ['a\0b', 'a\0c'].map((content) => patchOf('main', commit({ 'a.bin': content }), directory));
  assert.notEqual(patches[0], patches[1]);
});

const GH = `case "$2" in
  repos/o/r/pulls/7) jq -r "\${@: -1}" pull.json ;;
  repos/o/r/issues/7/comments*) jq -r "\${@: -1}" comments.json ;;
  *) exit 1 ;;
esac
`;

function runDecide(context: TestContext, { directory, git, last }: Pull, reviews: number, EVENT_ACTION = 'synchronize') {
  const outputs = mkdtempSync(join(tmpdir(), 'decide-output-'));
  context.after(() => rmSync(outputs, { recursive: true, force: true }));
  const HEAD_SHA = git('rev-parse', 'HEAD');
  const history = historyLine(reviews, true, last.history?.patch ?? '');
  const body = `<!-- claude-review -->\n${recordLine(last.head, last.forkPoint, [], true)}\n${history}\nDone.`;
  const GITHUB_OUTPUT = join(outputs, 'output');
  writeFileSync(GITHUB_OUTPUT, '');
  const { status, output } = runWithoutPackages(context, 'decide.ts', {
    gh: GH,
    files: {
      'pull.json': { base: { sha: last.forkPoint }, head: { sha: HEAD_SHA } },
      'comments.json': [{ id: 1, user: { login: 'github-actions[bot]' }, body }],
    },
    environment: { HEAD_SHA, BASE: 'main', EVENT_ACTION, GITHUB_OUTPUT },
    cwd: directory,
  });
  return { status, output, decision: readFileSync(GITHUB_OUTPUT, 'utf8') };
}

test("the entry decides from the pull request's own record, and says why", (context) => {
  const pull = pullRequest(context);
  assert.equal(runDecide(context, pull, 1).decision, 'review=false\n');
  assert.equal(runDecide(context, pull, 2, 'labeled').decision, 'review=true\n');
  pull.commit({ 'a.txt': text({ 15: 'fixed' }) });
  const fixed = runDecide(context, pull, 1);
  assert.deepEqual([fixed.status, fixed.decision], [0, 'review=true\n'], fixed.output);
  assert.match(fixed.output, /^Review: .* found a DEFECT/);
  const third = runDecide(context, pull, 2);
  assert.deepEqual([third.status, third.decision], [0, 'review=false\n'], third.output);
  assert.match(third.output, /^No review: 2 reviews are done/);
});
