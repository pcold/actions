import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { historyLine, recordLine, runWithoutPackages } from './fixtures.ts';
import type { EntryRun } from './fixtures.ts';

const head = 'b'.repeat(40);
const earlier = 'a'.repeat(40);
const BOT = 'github-actions';
const LIMIT = /The limit of 2 reviews is reached/;

const GH = `case "$*" in
  *reviewThreads*) echo threads >> log; jq -r "\${@: -1}" threads ;;
  'api repos/o/r/pulls/7 '*) jq -r "\${@: -1}" pull ;;
  'api repos/o/r/issues/7/comments'*) jq -r "\${@: -1}" comments ;;
  *) exit 1 ;;
esac
`;

interface Reviewed {
  readonly verdict?: string;
  readonly at?: string;
  readonly reviews?: number;
  readonly standing?: readonly string[];
  readonly text?: string;
}

function summary({ verdict = 'CLEAN', at = head, reviews = 1, standing = [], text }: Reviewed): readonly object[] {
  const blocks = verdict === 'BLOCK';
  const record = `${recordLine(at, earlier, standing, blocks)}\n${historyLine(reviews, blocks, '')}`;
  const body = `<!-- claude-review -->\n${record}\n${text ?? `**Verdict: ${verdict}** at \`${at.slice(0, 7)}\``}`;
  return [{ id: 1, user: { login: 'github-actions[bot]' }, body }];
}

function thread(path: string, body: string, { login = BOT, openedOn = earlier, isResolved = false } = {}): object {
  const comments = { nodes: [{ author: { login }, body, originalCommit: { oid: openedOn } }] };
  return { id: path, isResolved, path, comments };
}

function runJudge(
  context: TestContext,
  comments: readonly object[],
  { threads = [], currentHead = head }: { threads?: readonly object[]; currentHead?: string } = {},
): EntryRun {
  return runWithoutPackages(context, 'judge.ts', {
    gh: GH,
    files: {
      comments,
      threads: { data: { repository: { pullRequest: { reviewThreads: { nodes: threads } } } } },
      pull: { base: { sha: earlier }, head: { sha: currentHead } },
    },
    environment: { HEAD_SHA: head },
  });
}

test('a passing verdict at the head passes, whatever the number of reviews, and reads no thread', (context) => {
  for (const verdict of ['CLEAN', 'PROCEED WITH JUSTIFICATIONS']) {
    for (const reviews of [1, 2, 3]) {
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
  test(`${state} fails with one annotation, which mentions no limit`, (context) => {
    const { status, output } = runJudge(context, comments);
    assert.equal(status, 1, output);
    assert.match(output, /^::error title=No passing verdict at head::.+\n$/);
    assert.match(output, reason);
    assert.match(output, /%0A- none\n$/);
    assert.doesNotMatch(output, LIMIT);
  });
}

test('a BLOCK or a stale verdict fails at the cap, and the message says that no push starts a review', (context) => {
  for (const reviewed of [{ verdict: 'BLOCK' }, { verdict: 'BLOCK', at: earlier }, { at: earlier }]) {
    const { status, output } = runJudge(context, summary({ ...reviewed, reviews: 2 }));
    assert.equal(status, 1, output);
    assert.match(output, LIMIT);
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
