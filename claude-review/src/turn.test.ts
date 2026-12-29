import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { historyLine, recordLine, repository, runWithoutPackages } from './fixtures.ts';
import type { Repository } from './fixtures.ts';
import { patchOf } from './mergeOnly.ts';
import type { CompletedReview } from './review.ts';
import { changedSince, decideTurn } from './turn.ts';
import type { Turn, TurnInput } from './turn.ts';

const head = 'b'.repeat(40);
const earlier = 'a'.repeat(40);

function reviewed(reviews: number, defect: boolean): CompletedReview {
  const history = { reviews, defect, patch: '' };
  return { head: earlier, forkPoint: earlier, standingPaths: [], blocking: defect, history };
}

function decide(input: Partial<TurnInput>): Turn['decision'] {
  return decideTurn({
    forced: false,
    reopened: false,
    head,
    currentHead: input.head ?? head,
    readLastReview: () => undefined,
    changedSince: () => true,
    settlesConflict: () => false,
    ...input,
  }).decision;
}

test('the first push is reviewed, and so is any head while no review has completed', () => {
  assert.equal(decide({}), 'review');
  assert.equal(decide({ reopened: true }), 'review');
});

test('a fix push after a DEFECT is reviewed', () => {
  assert.equal(decide({ readLastReview: () => reviewed(1, true) }), 'review');
});

test('a push after a CLEAN review is not', () => {
  assert.equal(decide({ readLastReview: () => reviewed(1, false) }), 'skip');
});

test('a push after a DEFECT that leaves the diff as it was is not', () => {
  assert.equal(decide({ readLastReview: () => reviewed(1, true), changedSince: () => false }), 'skip');
});

test('a third review does not start after an ordinary push', () => {
  for (const reviews of [2, 3]) {
    assert.equal(decide({ readLastReview: () => reviewed(reviews, true) }), 'skip');
    assert.equal(decide({ reopened: true, readLastReview: () => reviewed(reviews, true) }), 'hold');
  }
});

test('a merge that settles a conflict is reviewed at the cap, after a CLEAN review, and at a reopened head', () => {
  const settlesConflict = () => true;
  for (const last of [reviewed(1, false), reviewed(2, false), reviewed(2, true), reviewed(3, true)]) {
    assert.equal(decide({ readLastReview: () => last, settlesConflict }), 'review');
    assert.equal(decide({ reopened: true, readLastReview: () => last, settlesConflict }), 'review');
  }
});

test('a merge that settles a conflict with one side leaves the second review for the fix of a DEFECT', () => {
  const input = { changedSince: () => false, settlesConflict: () => true };
  assert.equal(decide({ readLastReview: () => reviewed(1, true), ...input }), 'skip');
});

test('the label forces a review, and nothing else is read', () => {
  const unread = (): never => assert.fail('something was read');
  assert.equal(decide({ forced: true, readLastReview: unread, changedSince: unread }), 'review');
});

test('a run that the pull request has moved past is held, even with the label, and nothing else is read', () => {
  const unread = (): never => assert.fail('something was read');
  for (const forced of [false, true]) {
    assert.equal(decide({ forced, currentHead: earlier, readLastReview: unread, changedSince: unread }), 'hold');
  }
});

test('a pull request reopened at a head without a review is held, and one reopened at a reviewed head is not', () => {
  const readLastReview = () => reviewed(1, false);
  assert.equal(decide({ reopened: true, readLastReview }), 'hold');
  assert.equal(decide({ reopened: true, head: earlier, readLastReview }), 'skip');
});

test('a record from before histories counts as one review with a DEFECT, unless it says that nothing blocks', () => {
  const { history: _history, blocking: _blocking, ...last } = reviewed(1, true);
  assert.equal(decide({ readLastReview: () => last }), 'review');
  assert.equal(decide({ readLastReview: () => ({ ...last, blocking: true }) }), 'review');
  assert.equal(decide({ readLastReview: () => ({ ...last, blocking: false }) }), 'skip');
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

function conflict(pull: Pull, clean: Record<number, string> = {}): void {
  advanceBase(pull, text({ 15: 'theirs', ...clean }));
  assert.throws(() => pull.mergeBase());
}

function settle(pull: Pull, line: string): void {
  conflict(pull);
  pull.commit({ 'a.txt': text({ 15: line }) });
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

test('a merge that settles the conflicting lines with one side keeps the clean changes of the other', (context) => {
  const pull = pullRequest(context);
  for (const [clean, changed] of [['theirs', false], ['line 25', true]] as const) {
    pull.git('switch', '--quiet', '--detach', pull.last.head);
    pull.git('branch', '--force', 'topic');
    pull.git('branch', '--force', 'main', pull.last.forkPoint);
    conflict(pull, { 25: 'theirs' });
    writeFileSync(join(pull.directory, 'a.txt'), text({ 15: 'ours', 25: clean }));
    pull.git('commit', '--quiet', '--all', '--no-edit');
    assert.equal(pull.changed(), changed, clean);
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
  repos/o/r/issues/7/comments*) jq -r "\${@: -1}" comments.json ;;
  repos/o/r/pulls/7) jq -r "\${@: -1}" pull.json ;;
  *) exit 1 ;;
esac
`;

function runDecide(context: TestContext, { directory, git, last }: Pull, reviews: number, environment: object = {}, moved?: string) {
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
      'comments.json': [{ id: 1, user: { login: 'github-actions[bot]' }, body }],
      'pull.json': { base: { sha: last.forkPoint, ref: 'main' }, head: { sha: moved ?? HEAD_SHA }, labels: [] },
    },
    environment: {
      HEAD_SHA,
      BASE: 'main',
      EVENT_ACTION: 'synchronize',
      FORCED: 'false',
      GITHUB_OUTPUT,
      ...environment,
    },
    cwd: directory,
  });
  return { status, output, decision: readFileSync(GITHUB_OUTPUT, 'utf8') };
}

test("the entry decides from the pull request's own record, and says why", (context) => {
  const pull = pullRequest(context);
  assert.equal(runDecide(context, pull, 1).decision, 'decision=skip\n');
  assert.equal(runDecide(context, pull, 2, { FORCED: 'true' }).decision, 'decision=review\n');
  pull.commit({ 'a.txt': text({ 15: 'fixed' }) });
  const fixed = runDecide(context, pull, 1);
  assert.deepEqual([fixed.status, fixed.decision], [0, 'decision=review\n'], fixed.output);
  assert.match(fixed.output, /^Decision: review, because .* found a DEFECT/);
  const third = runDecide(context, pull, 2);
  assert.deepEqual([third.status, third.decision], [0, 'decision=skip\n'], third.output);
  assert.match(third.output, /^Decision: skip, because 2 reviews are done/);
  assert.equal(runDecide(context, pull, 2, { EVENT_ACTION: 'reopened' }).decision, 'decision=hold\n');
  const late = runDecide(context, pull, 1, { FORCED: 'true' }, earlier);
  assert.deepEqual([late.status, late.decision], [0, 'decision=hold\n'], late.output);
  assert.match(late.output, /^Decision: hold, because the head is now a{40}/);
});

const AT_THE_CAP: Record<string, readonly [push: (pull: Pull) => void, decision: string]> = {
  'a merge that blends a conflict': [(pull) => settle(pull, 'ours and theirs'), 'review'],
  'a merge that settles a conflict with the side of the pull request': [(pull) => settle(pull, 'ours'), 'review'],
  'a merge that settles a conflict with the side of the base': [(pull) => settle(pull, 'theirs'), 'review'],
  'a merge that settles a conflict after one that resolves nothing': [
    (pull) => {
      advanceBase(pull, text({ 2: 'theirs' }));
      pull.mergeBase();
      settle(pull, 'ours and theirs');
    },
    'review',
  ],
  'a merge that resolves nothing after one that settles a conflict': [
    (pull) => {
      settle(pull, 'ours and theirs');
      advanceBase(pull, text({ 2: 'theirs', 15: 'theirs' }));
      pull.mergeBase();
    },
    'review',
  ],
  'a merge that resolves nothing': [
    (pull) => {
      advanceBase(pull, text({ 2: 'theirs' }));
      pull.mergeBase();
    },
    'skip',
  ],
  'an ordinary commit': [(pull) => void pull.commit({ 'a.txt': text({ 15: 'fixed' }) }), 'skip'],
  'an ordinary commit before a merge that settles a conflict': [
    (pull) => {
      pull.commit({ 'b.txt': text({ 3: 'edited' }) });
      settle(pull, 'ours and theirs');
    },
    'skip',
  ],
  'an ordinary commit after a merge that settles a conflict': [
    (pull) => {
      settle(pull, 'ours and theirs');
      pull.commit({ 'b.txt': text({ 3: 'edited' }) });
    },
    'skip',
  ],
  'a merge of another branch that settles a conflict': [
    (pull) => {
      pull.git('switch', '--quiet', '--create', 'other', 'main');
      pull.commit({ 'a.txt': text({ 15: 'other' }) });
      pull.git('switch', '--quiet', 'topic');
      assert.throws(() => pull.git('merge', '--quiet', '--no-edit', 'other'));
      pull.commit({ 'a.txt': text({ 15: 'ours and other' }) });
    },
    'skip',
  ],
};

for (const [push, [run, decision]] of Object.entries(AT_THE_CAP)) {
  test(`at the cap, ${push} gets the decision ${decision}`, (context) => {
    const pull = pullRequest(context);
    run(pull);
    const decided = runDecide(context, pull, 2);
    assert.deepEqual([decided.status, decided.decision], [0, `decision=${decision}\n`], decided.output);
  });
}

test('the review of a merge that settles a conflict is the only one for that head', (context) => {
  const pull = pullRequest(context);
  settle(pull, 'ours and theirs');
  const first = runDecide(context, pull, 2);
  assert.match(first.output, /^Decision: review, because only merges of the base follow .* settles a conflict/);
  const last = { ...pull.last, head: pull.git('rev-parse', 'HEAD') };
  assert.equal(runDecide(context, { ...pull, last }, 3).decision, 'decision=skip\n');
});
