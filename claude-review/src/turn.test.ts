import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { historyLine, recordLine, repository, runWithoutPackages } from './fixtures.ts';
import type { Repository } from './fixtures.ts';
import { patchOf } from './mergeOnly.ts';
import { nextHistory } from './review.ts';
import type { CompletedReview, Finding, Progress } from './review.ts';
import { changedSince, decideTurn } from './turn.ts';
import type { Turn, TurnInput } from './turn.ts';

const head = 'b'.repeat(40);
const earlier = 'a'.repeat(40);

function reviewed(reviews: number, defects: number, progress?: Progress): CompletedReview {
  const history = { reviews, defects, patch: '', ...(progress && { progress }) };
  return { head: earlier, forkPoint: earlier, standingPaths: [], blocking: defects > 0, history };
}

function defectsOf(count: number, marks: Partial<Finding> = {}): readonly Finding[] {
  return Array.from({ length: count }, (_, index) => {
    const finding = { path: 'a.ts', line: index + 1, severity: 'DEFECT', body: 'Wrong.', posted: false } as const;
    return index === 0 ? { ...finding, ...marks } : finding;
  });
}

function reviewsOf(...rounds: readonly (readonly Finding[])[]): CompletedReview {
  const [last] = rounds.reduce<readonly CompletedReview[]>(([before], findings) => {
    return [{ ...reviewed(1, 0), history: nextHistory(before, findings, '') }];
  }, []);
  assert.ok(last);
  return last;
}

function turnOf(input: Partial<TurnInput>): Turn {
  return decideTurn({
    forced: false,
    reopened: false,
    head,
    currentHead: input.head ?? head,
    readLastReview: () => undefined,
    changedSince: () => true,
    settlesConflict: () => false,
    ...input,
  });
}

function decide(input: Partial<TurnInput>): Turn['decision'] {
  return turnOf(input).decision;
}

test('the first push is reviewed, and so is any head while no review has completed', () => {
  assert.equal(decide({}), 'review');
  assert.equal(decide({ reopened: true }), 'review');
});

test('a push that changes the diff is reviewed after the first review, whatever that review found', () => {
  for (const defects of [0, 1, 3]) {
    const readLastReview = () => reviewsOf(defectsOf(defects));
    assert.equal(decide({ readLastReview }), 'review');
    assert.equal(decide({ readLastReview, changedSince: () => false }), 'skip');
  }
});

test('a converging run is reviewed on each push until the ceiling', () => {
  const rounds = [4, 3, 2, 1, 0].map((count) => defectsOf(count));
  for (const reviews of [1, 2, 3, 4]) {
    assert.equal(decide({ readLastReview: () => reviewsOf(...rounds.slice(0, reviews)) }), 'review', `${reviews}`);
  }
  const last = reviewsOf(...rounds);
  assert.match(turnOf({ readLastReview: () => last }).reason, /^ceiling: 5 reviews are done/);
});

function assertStopped(last: CompletedReview, rule: RegExp): void {
  const readLastReview = () => last;
  const { decision, reason } = turnOf({ readLastReview });
  assert.equal(decision, 'skip');
  assert.match(reason, rule);
  assert.equal(decide({ readLastReview, reopened: true }), 'hold');
  assert.equal(decide({ readLastReview, forced: true }), 'review');
}

test('a DEFECT that an earlier review reported stops the reviews, even if the count dropped', () => {
  for (const marks of [{ posted: true }, { repeated: true }]) {
    assertStopped(reviewsOf(defectsOf(3), defectsOf(1, marks)), /^repeated-defect: /);
  }
});

test('a DEFECT count that is flat or grows stops the reviews', () => {
  for (const counts of [[2, 2], [2, 3], [3, 1, 1], [0, 0], [0, 1]]) {
    assertStopped(reviewsOf(...counts.map((count) => defectsOf(count))), /^no-progress: /);
  }
});

test('an earlier finding that is no DEFECT does not stop the reviews', () => {
  const [nit] = defectsOf(1, { severity: 'NIT', posted: true, repeated: true });
  assert.ok(nit);
  assert.equal(decide({ readLastReview: () => reviewsOf(defectsOf(2), [nit, ...defectsOf(1)]) }), 'review');
});

test('the ceiling stops the reviews whatever the progress, and only the label goes past it', () => {
  for (const reviews of [5, 6]) {
    for (const progress of ['progress', 'no-progress', 'repeated-defect', undefined] as const) {
      assertStopped(reviewed(reviews, 1, progress), new RegExp(`^ceiling: ${reviews} reviews`));
    }
  }
});

test('a review that the label forced lets the next push go on if the count dropped', () => {
  assertStopped(reviewsOf(defectsOf(2), defectsOf(2)), /^no-progress/);
  assert.equal(decide({ readLastReview: () => reviewsOf(defectsOf(2), defectsOf(2), defectsOf(1)) }), 'review');
});

test('a merge that settles a conflict is reviewed below the ceiling after a review without a DEFECT', () => {
  const settlesConflict = () => true;
  for (const last of [reviewed(1, 0, 'progress'), reviewed(4, 0, 'no-progress'), reviewed(2, 0)]) {
    assert.equal(decide({ readLastReview: () => last, settlesConflict }), 'review');
    assert.equal(decide({ reopened: true, readLastReview: () => last, settlesConflict }), 'review');
  }
  for (const last of [reviewed(5, 0, 'progress'), reviewed(2, 1, 'no-progress'), reviewed(2, 1, 'repeated-defect')]) {
    assert.equal(decide({ readLastReview: () => last, settlesConflict }), 'skip');
  }
});

test('a merge that settles a conflict with one side leaves the next review for the fix of a DEFECT', () => {
  const input = { changedSince: () => false, settlesConflict: () => true };
  assert.equal(decide({ readLastReview: () => reviewed(1, 1), ...input }), 'skip');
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
  const readLastReview = () => reviewed(2, 0, 'no-progress');
  assert.equal(decide({ reopened: true, readLastReview }), 'hold');
  assert.equal(decide({ reopened: true, head: earlier, readLastReview }), 'skip');
});

test('a record from before counts does not stop the reviews, and its unknown count is not compared', () => {
  const { history: _history, blocking: _blocking, ...bare } = reviewed(1, 1);
  for (const last of [bare, { ...bare, blocking: true }, reviewed(2, 1)]) {
    assert.equal(decide({ readLastReview: () => last }), 'review');
    assert.equal(nextHistory(last, defectsOf(2), '').progress, 'progress');
    assert.equal(nextHistory(last, defectsOf(1, { repeated: true }), '').progress, 'repeated-defect');
  }
  assert.equal(nextHistory({ ...bare, blocking: false }, defectsOf(1), '').progress, 'no-progress');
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
  const history = { reviews: 1, defects: 1, patch: patchOf('main', reviewedHead, directory) };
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

function runDecide(
  context: TestContext,
  { directory, git, last }: Pull,
  line: string,
  environment: object = {},
  moved?: string,
) {
  const outputs = mkdtempSync(join(tmpdir(), 'decide-output-'));
  context.after(() => rmSync(outputs, { recursive: true, force: true }));
  const HEAD_SHA = git('rev-parse', 'HEAD');
  const body = `<!-- claude-review -->\n${recordLine(last.head, last.forkPoint, [], true)}\n${line}\nDone.`;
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
  const patch = pull.last.history?.patch ?? '';
  const first = historyLine(1, 2, patch, 'progress');
  const flat = historyLine(2, 2, patch, 'no-progress');
  assert.equal(runDecide(context, pull, first).decision, 'decision=skip\n');
  assert.equal(runDecide(context, pull, flat, { FORCED: 'true' }).decision, 'decision=review\n');
  pull.commit({ 'a.txt': text({ 15: 'fixed' }) });
  const fixed = runDecide(context, pull, first);
  assert.deepEqual([fixed.status, fixed.decision], [0, 'decision=review\n'], fixed.output);
  assert.match(fixed.output, /^Decision: review, because the diff changed since the review of/);
  const third = runDecide(context, pull, flat);
  assert.deepEqual([third.status, third.decision], [0, 'decision=skip\n'], third.output);
  assert.match(third.output, /^Decision: skip, because no-progress: /);
  assert.equal(runDecide(context, pull, flat, { EVENT_ACTION: 'reopened' }).decision, 'decision=hold\n');
  const late = runDecide(context, pull, first, { FORCED: 'true' }, earlier);
  assert.deepEqual([late.status, late.decision], [0, 'decision=hold\n'], late.output);
  assert.match(late.output, /^Decision: hold, because the head is now a{40}/);
});

const AFTER_A_STOP: Record<string, readonly [push: (pull: Pull) => void, decision: string]> = {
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

for (const [push, [run, decision]] of Object.entries(AFTER_A_STOP)) {
  test(`after two reviews without a DEFECT, ${push} gets the decision ${decision}`, (context) => {
    const pull = pullRequest(context);
    run(pull);
    const decided = runDecide(context, pull, historyLine(2, 0, pull.last.history?.patch ?? '', 'no-progress'));
    assert.deepEqual([decided.status, decided.decision], [0, `decision=${decision}\n`], decided.output);
  });
}

test('a push that only merges the base starts no review, whatever the progress', (context) => {
  const pull = pullRequest(context);
  advanceBase(pull, text({ 2: 'theirs' }));
  pull.mergeBase();
  const patch = pull.last.history?.patch ?? '';
  for (const line of [historyLine(1, 2, patch, 'progress'), historyLine(2, 1, patch, 'progress')]) {
    const { decision, output } = runDecide(context, pull, line);
    assert.equal(decision, 'decision=skip\n', output);
    assert.match(output, /apart from merges of the base/);
  }
});

test('the review of a merge that settles a conflict is the only one for that head', (context) => {
  const pull = pullRequest(context);
  settle(pull, 'ours and theirs');
  const patch = pull.last.history?.patch ?? '';
  const first = runDecide(context, pull, historyLine(2, 0, patch, 'no-progress'));
  assert.match(first.output, /^Decision: review, because only merges of the base follow .* settles a conflict/);
  const last = { ...pull.last, head: pull.git('rev-parse', 'HEAD') };
  assert.equal(runDecide(context, { ...pull, last }, historyLine(3, 0, patch, 'no-progress')).decision, 'decision=skip\n');
});
