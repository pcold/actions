import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { historyLine, recordLine, runWithoutPackages } from './fixtures.ts';
import type { EntryRun } from './fixtures.ts';
import { composeSummary } from './review.ts';
import type { Progress } from './review.ts';

const head = 'b'.repeat(40);
const earlier = 'a'.repeat(40);
const BOT = 'github-actions';
const STOPPED = /Stopped by/;

const GH = `case "$*" in
  *reviewThreads*) echo threads >> log; jq -r "\${@: -1}" threads ;;
  'api repos/o/r/pulls/7 '*) jq -r "\${@: -1}" pull ;;
  'api repos/o/r/issues/7/comments'*) jq -r "\${@: -1}" comments ;;
  'api repos/o/r/issues/comments/1 --method PATCH --input -')
    [ ! -e refused ] || exit 1
    jq -r .body >> log ;;
  *) exit 1 ;;
esac
`;

interface Reviewed {
  readonly verdict?: string;
  readonly at?: string;
  readonly reviews?: number;
  readonly progress?: Progress;
  readonly standing?: readonly string[];
  readonly text?: string;
}

function summary(reviewed: Reviewed): readonly object[] {
  const { verdict = 'CLEAN', at = head, reviews = 1, progress = 'progress', standing = [], text } = reviewed;
  const blocks = verdict === 'BLOCK';
  const record = `${recordLine(at, earlier, standing, blocks)}\n${historyLine(reviews, blocks, '', progress)}`;
  const body = `<!-- claude-review -->\n${record}\n${text ?? `**Verdict: ${verdict}** at \`${at.slice(0, 7)}\``}`;
  return [{ id: 1, user: { login: 'github-actions[bot]' }, body }];
}

function thread(path: string, body: string, { login = BOT, openedOn = earlier, isResolved = false } = {}): object {
  const comments = { nodes: [{ author: { login }, body, originalCommit: { oid: openedOn } }] };
  return { id: path, isResolved, path, comments };
}

interface JudgeCase {
  readonly threads?: readonly object[];
  readonly currentHead?: string;
  readonly files?: object;
}

function runJudge(
  context: TestContext,
  comments: readonly object[],
  { threads = [], currentHead = head, files = {} }: JudgeCase = {},
): EntryRun {
  return runWithoutPackages(context, 'judge.ts', {
    gh: GH,
    files: {
      comments,
      threads: { data: { repository: { pullRequest: { reviewThreads: { nodes: threads } } } } },
      pull: { base: { sha: earlier }, head: { sha: currentHead }, labels: [] },
      ...files,
    },
    environment: { HEAD_SHA: head, CHECKOUT: 'pull-request' },
  });
}

test('a passing verdict at the head passes, whatever the number of reviews, and reads no thread', (context) => {
  for (const verdict of ['CLEAN', 'PROCEED WITH JUSTIFICATIONS']) {
    for (const reviews of [1, 2, 5]) {
      const { status, output, log } = runJudge(context, summary({ verdict, reviews }));
      assert.deepEqual([status, output, log], [0, `The review verdict is ${verdict} at ${head}.\n`, '']);
    }
  }
});

const FAILS: Record<string, readonly [comments: readonly object[], reason: RegExp]> = {
  'a BLOCK at the head': [summary({ verdict: 'BLOCK' }), /verdict is BLOCK at b{40}/],
  'a verdict it does not know': [summary({ verdict: 'MAYBE' }), /verdict is MAYBE at b{40}/],
  'a CLEAN at an older head': [summary({ at: earlier }), /covers a{40} with the verdict CLEAN, not the head b{40}/],
  'a BLOCK at an older head': [summary({ verdict: 'BLOCK', at: earlier }), /covers a{40} with the verdict BLOCK/],
  'no review': [[], /No completed review is recorded/],
  'a later review of the same head that is running': [
    summary({ text: '**Review running** at `bbbbbbb`' }),
    /no verdict now/,
  ],
  'a later review of the same head that did not finish': [
    summary({ text: '**Review incomplete** at `bbbbbbb`: it ran past 25 minutes' }),
    /no verdict now/,
  ],
};

for (const [state, [comments, reason]] of Object.entries(FAILS)) {
  test(`${state} fails with one annotation, which names no rule`, (context) => {
    const { status, output } = runJudge(context, comments);
    assert.equal(status, 1, output);
    assert.match(output, /^::error title=No passing verdict at head::.+\n$/);
    assert.match(output, reason);
    assert.match(output, /%0A- none\n$/);
    assert.doesNotMatch(output, STOPPED);
  });
}

test('a failure names the rule that stopped the reviews, and which push still starts one', (context) => {
  const rules: readonly (readonly [Reviewed, string])[] = [
    [{ reviews: 2, progress: 'no-progress' }, 'no-progress'],
    [{ reviews: 2, progress: 'repeated-defect' }, 'repeated-defect'],
    [{ reviews: 5 }, 'ceiling'],
    [{ reviews: 6, progress: 'no-progress' }, 'ceiling'],
  ];
  for (const [stopped, rule] of rules) {
    for (const reviewed of [{ verdict: 'BLOCK' }, { verdict: 'BLOCK', at: earlier }, { at: earlier }]) {
      const { status, output } = runJudge(context, summary({ ...reviewed, ...stopped }));
      assert.equal(status, 1, output);
      assert.ok(output.includes(`%0AStopped by ${rule}: `), output);
      const conflicts = !('verdict' in reviewed) && rule !== 'ceiling';
      assert.ok(output.includes(`another review${conflicts ? ', except a merge that settles a conflict' : ''}.%0A`), output);
    }
  }
});

const UNCATEGORIZED = /DEFECT findings without a category from claude-review\/src\/defectCategories\.ts: (\d+)\./;

function reviewOf(categories: readonly string[], notes = '', at = head): string {
  const defect = { path: 'a.ts', line: 1, severity: 'DEFECT', body: 'Wrong.', posted: false } as const;
  return composeSummary({ findings: categories.map((category) => ({ ...defect, category })), notes }, at);
}

test('a DEFECT with no category, or one not on the list, fails with a message that counts it', (context) => {
  for (const [categories, count] of [
    [[''], '1'],
    [['nope'], '1'],
    [['', 'security', 'nope'], '2'],
  ] as const) {
    for (const text of [reviewOf(categories), reviewOf(categories).replaceAll('\n', '\r\n')]) {
      const { status, output } = runJudge(context, summary({ verdict: 'BLOCK', text }));
      assert.equal(status, 1, output);
      assert.equal(UNCATEGORIZED.exec(output)?.[1], count, output);
    }
  }
});

test('the message counts no DEFECT that has a listed category, that the notes claim, or of an older head', (context) => {
  const claim = '- DEFECT without a listed category: 9';
  for (const [text, at] of [
    [reviewOf(['security']), head],
    [reviewOf(['security'], claim), head],
    [reviewOf([''], '', earlier), earlier],
  ] as const) {
    const { status, output } = runJudge(context, summary({ verdict: 'BLOCK', text, at }));
    assert.equal(status, 1, output);
    assert.doesNotMatch(output, UNCATEGORIZED);
  }
});

const THREADS = [
  thread('src/new.ts', '**DEFECT** Reads 100% of it.\n\nMore.', { openedOn: head }),
  thread('src/standing.ts', '**DEFECT** Still wrong.'),
  thread('src/fixed.ts', '**DEFECT** Was wrong.'),
  thread('src/resolved.ts', '**DEFECT** Was wrong.', { isResolved: true }),
  thread('src/nit.ts', '**NIT** [style] Rename.', { openedOn: head }),
  thread('src/person.ts', '**DEFECT** I say.', { login: 'someone' }),
];

function namedIn({ output }: EntryRun): readonly string[] {
  return output.trimEnd().split('%0A- ').slice(1);
}

test("a failure names the action's open DEFECTs, without those that the review of the head found fixed", (context) => {
  const comments = summary({ verdict: 'BLOCK', reviews: 2, standing: ['src/standing.ts'] });
  assert.deepEqual(namedIn(runJudge(context, comments, { threads: THREADS })), [
    'src/new.ts: Reads 100%25 of it.',
    'src/standing.ts: Still wrong.',
  ]);
});

test('no DEFECT counts as fixed while no review covers the head', (context) => {
  const comments = summary({ verdict: 'BLOCK', at: earlier, standing: [] });
  assert.equal(namedIn(runJudge(context, comments, { threads: THREADS })).length, 3);
});

test('a run that the pull request has moved past fails, whatever its verdict', (context) => {
  const { status, output } = runJudge(context, summary({}), { currentHead: earlier });
  assert.equal(status, 1);
  assert.match(output, /head is now a{40}, not b{40}/);
});

test('the re-review label fails a passing verdict at the head', (context) => {
  const labels = [{ name: 'bug' }, { name: 're-review' }];
  const pull = { base: { sha: earlier }, head: { sha: head }, labels };
  const { status, output } = runJudge(context, summary({}), { files: { pull } });
  assert.equal(status, 1);
  assert.match(output, /re-review label is on/);
});

const REVIEW = composeSummary({ findings: [], notes: 'All read.' }, earlier);

function patched(context: TestContext, text: string, at = earlier): string {
  return runJudge(context, summary({ at, text })).log.replace(/^threads\n/, '').trimEnd();
}

test('a push flips the comment to STALE and collapses the review, a later push renames the head', (context) => {
  const record = `<!-- claude-review -->\n${recordLine(earlier, earlier, [], false)}\n${historyLine(1, false, '', 'progress')}\n`;
  const collapsed = `<details><summary>The review of aaaaaaa</summary>\n\n${REVIEW}\n\n</details>`;
  const stale = `### STALE (reviewed aaaaaaa, head is bbbbbbb)\n${collapsed}`;
  assert.equal(patched(context, REVIEW), record + stale);
  assert.equal(patched(context, stale), '');
  assert.equal(patched(context, stale.replace('head is bbbbbbb', 'head is ccccccc')), record + stale);
});

test('a comment that covers the head again gets its review back', (context) => {
  const review = composeSummary({ findings: [], notes: 'All read.' }, head);
  const collapsed = `<details><summary>Old</summary>\n\n${review}\n\n</details>`;
  const stale = `### STALE (reviewed bbbbbbb, head is ccccccc)\n${collapsed}`;
  assert.ok(patched(context, stale, head).endsWith(`\n${review}`));
  assert.doesNotMatch(patched(context, stale, head), /STALE|details/);
  assert.equal(patched(context, review, head), '');
});

test('a comment without a verdict stays, and so does any comment once the head has moved', (context) => {
  assert.equal(patched(context, '**Review running** at `aaaaaaa`'), '');
  assert.equal(runJudge(context, summary({ at: earlier }), { currentHead: earlier }).log, '');
});

test('a comment that cannot be edited is a warning, and does not change the result', (context) => {
  const { status, output } = runJudge(context, summary({ at: earlier }), { files: { refused: true } });
  assert.equal(status, 1);
  assert.match(output, /^::warning title=Summary comment not refreshed::/m);
});
