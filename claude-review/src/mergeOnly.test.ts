import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { historyLine, recordLine, repository, runWithoutPackages } from './fixtures.ts';
import type { Files, Repository } from './fixtures.ts';
import { checkMerge } from './mergeOnly.ts';
import { composeSummary } from './review.ts';
import type { Finding } from './review.ts';

const LINES = Array.from({ length: 30 }, (_, index) => `line ${index}`);

function text(changes: Record<number, string> = {}): string {
  return `${LINES.map((line, index) => changes[index] ?? line).join('\n')}\n`;
}

interface Pull extends Repository {
  readonly fork: string;
  readonly reviewed: string;
  readonly advanceBase: (files: Files) => string;
  readonly merge: (files?: Files) => string;
  readonly refusal: () => string | undefined;
}

function pullRequest(context: TestContext): Pull {
  const repo = repository(context);
  const { directory, git, commit } = repo;
  const fork = commit({ 'a.txt': text(), 'b.txt': text() });
  git('switch', '--quiet', '--create', 'topic');
  const reviewed = commit({ 'a.txt': text({ 15: 'ours' }) });
  return {
    ...repo,
    fork,
    reviewed,
    advanceBase: (files) => {
      git('switch', '--quiet', 'main');
      const tip = commit(files);
      git('switch', '--quiet', 'topic');
      return tip;
    },
    merge: (files) => {
      const args = ['merge', '--quiet', '--no-ff', '--no-commit', 'main'];
      try {
        git(...args);
      } catch (error) {
        assert.ok(files, String(error));
      }
      git('rev-parse', '--verify', 'MERGE_HEAD');
      return commit(files ?? {});
    },
    refusal: () => checkMerge('main', 'HEAD', directory).refusal,
  };
}

const UNREVIEWED: Record<string, readonly [push: (pull: Pull) => unknown, refusal: RegExp]> = {
  'a conflict settled by a blend, even one that keeps the lines of the diff,': [
    (pull) => {
      pull.advanceBase({ 'a.txt': text({ 14: 'theirs' }) });
      return pull.merge({ 'a.txt': text({ 14: 'theirs', 15: 'ours' }) });
    },
    /settles a conflict/,
  ],
  'a conflict settled by rewritten lines': [
    (pull) => {
      pull.advanceBase({ 'a.txt': text({ 15: 'theirs' }) });
      return pull.merge({ 'a.txt': text({ 15: 'ours and theirs' }) });
    },
    /settles a conflict/,
  ],
  'a conflict whose lines the base moved, settled with the side of the pull request,': [
    (pull) => {
      pull.advanceBase({ 'e.txt': 'load\nauthorize\nsave\n' });
      pull.merge();
      pull.commit({ 'e.txt': 'load\nsave\nauthorize\n' });
      pull.advanceBase({ 'e.txt': 'authorize\nload\nsave\n' });
      return pull.merge({ 'e.txt': 'load\nsave\nauthorize\n' });
    },
    /settles a conflict/,
  ],
  'a conflict that .gitattributes tells git to settle with both sides': [
    (pull) => {
      pull.advanceBase({ '.gitattributes': '*.txt merge=union\n', 'e.txt': 'load\nsave\n' });
      pull.merge();
      pull.commit({ 'e.txt': 'load\nauthorize\nsave\n' });
      pull.advanceBase({ 'e.txt': 'load\ngrant\nsave\n' });
      return pull.merge();
    },
    /settles a conflict/,
  ],
  'a conflict settled by hand as a new rule in .gitattributes would': [
    (pull) => {
      pull.advanceBase({ 'e.txt': 'load\nsave\n' });
      pull.merge();
      pull.commit({ 'e.txt': 'load\nauthorize\nsave\n' });
      pull.advanceBase({ '.gitattributes': '*.txt merge=union\n', 'e.txt': 'load\ngrant\nsave\n' });
      return pull.merge({ 'e.txt': 'load\nauthorize\ngrant\nsave\n' });
    },
    /settles a conflict/,
  ],
  'a merge of a base that made the same change': [
    (pull) => {
      pull.advanceBase({ 'a.txt': text({ 15: 'ours' }), 'c.txt': 'new\n' });
      return pull.merge();
    },
    /are not the same at/,
  ],
  'a conflict settled with the side of the pull request, which undoes the base,': [
    (pull) => {
      pull.advanceBase({ 'a.txt': text({ 15: 'theirs' }) });
      return pull.merge({ 'a.txt': text({ 15: 'ours' }) });
    },
    /settles a conflict/,
  ],
  'a conflict settled with the side of the base, which drops a reviewed line,': [
    (pull) => {
      pull.advanceBase({ 'a.txt': text({ 15: 'theirs' }) });
      return pull.merge({ 'a.txt': text({ 15: 'theirs' }) });
    },
    /settles a conflict/,
  ],
  'an extra hunk in a merge without a conflict': [
    (pull) => {
      pull.advanceBase({ 'a.txt': text({ 2: 'theirs' }) });
      return pull.merge({ 'b.txt': text({ 3: 'extra' }) });
    },
    /has an edit that the merge does not make/,
  ],
  'an extra submodule that .gitmodules tells git to ignore': [
    (pull) => {
      pull.advanceBase({ '.gitmodules': '[submodule "s"]\n\tpath = s\n\turl = ./s\n\tignore = all\n' });
      pull.git('merge', '--quiet', '--no-ff', '--no-commit', 'main');
      pull.git('update-index', '--add', '--cacheinfo', `160000,${'c'.repeat(40)},s`);
      return pull.git('commit', '--quiet', '--message', 'Merge');
    },
    /has an edit that the merge does not make/,
  ],
  'a commit that is no merge': [(pull) => pull.commit({}), /is not a merge of two commits/],
  'a merge of another branch': [
    (pull) => {
      pull.git('switch', '--quiet', '--create', 'other', 'main');
      pull.commit({ 'b.txt': text({ 3: 'other' }) });
      pull.git('switch', '--quiet', 'topic');
      return pull.git('merge', '--quiet', '--no-ff', '--no-edit', 'other');
    },
    /which is not on main/,
  ],
};

for (const side of ['pull request', 'base']) {
  for (const rule of ['-merge', 'merge=binary']) {
    UNREVIEWED[`a file that the ${side} marks as ${rule}, blended by hand,`] = [
      (pull) => {
        const attributes = { '.gitattributes': `*.txt ${rule}\n` };
        pull.commit(side === 'base' ? {} : attributes);
        pull.advanceBase({ 'a.txt': text({ 2: 'theirs' }), ...(side === 'base' ? attributes : {}) });
        return pull.merge({ 'a.txt': text({ 2: 'theirs', 15: 'ours' }) });
      },
      /settles a conflict/,
    ];
  }
}

for (const [push, [run, refusal]] of Object.entries(UNREVIEWED)) {
  test(`${push} is not merge-only`, (context) => {
    const pull = pullRequest(context);
    run(pull);
    assert.match(pull.refusal() ?? '', refusal);
  });
}

test('a merge of the base alone is merge-only, even close to the lines of the diff', (context) => {
  const pull = pullRequest(context);
  pull.advanceBase({ 'a.txt': text({ 2: 'theirs', 13: 'theirs' }), 'c.txt': 'new\n' });
  const head = pull.merge();
  pull.advanceBase({ 'c.txt': 'newer\n' });
  assert.deepEqual(checkMerge('main', head, pull.directory), { parent: pull.reviewed });
});

test('a merge of the base alone is merge-only in a file that .gitattributes leaves out of diffs', (context) => {
  const pull = pullRequest(context);
  const parent = pull.commit({ '.gitattributes': '*.txt -diff\n' });
  pull.advanceBase({ 'a.txt': text({ 2: 'theirs' }) });
  assert.deepEqual(checkMerge('main', pull.merge(), pull.directory), { parent });
});

test('the script exits with 0 for a merge-only commit, 1 for any other, and 2 if it cannot tell', (context) => {
  const pull = pullRequest(context);
  pull.advanceBase({ 'c.txt': 'new\n' });
  const head = pull.merge();
  const run = (...args: readonly string[]): readonly unknown[] => {
    const script = join(import.meta.dirname, 'verifyMerge.ts');
    const { status, stdout } = spawnSync(process.execPath, [script, ...args], { cwd: pull.directory, encoding: 'utf8' });
    return [status, stdout];
  };
  assert.deepEqual(run('main', head), [0, `merge-only, first parent ${pull.reviewed}\n`]);
  assert.deepEqual(run('main', pull.reviewed), [1, `${pull.reviewed} is not a merge of two commits.\n`]);
  assert.deepEqual(run('main', 'missing'), [2, '']);
  assert.deepEqual(run('missing', head), [2, '']);
  assert.deepEqual(run('main'), [2, '']);
  writeFileSync(join(pull.directory, '.git/shallow'), `${pull.fork}\n`);
  assert.deepEqual(run('main', head), [2, '']);
});

const GH = `case "$*" in
  *reviewThreads*) jq -r "\${@: -1}" threads ;;
  *statusCheckRollup*) jq -r "\${@: -1}" checks ;;
  'api repos/o/r/pulls/7 '*) jq -r "\${@: -1}" pull ;;
  'api repos/o/r/issues/7/comments'*) jq -r "\${@: -1}" comments ;;
  'api repos/o/r/issues/comments/1 --method PATCH --input -') 
    [ ! -e refused ] || exit 1
    jq -r .body >> log ;;
  'api repos/o/r/statuses/'*) jq -r '"\\(.state): \\(.description)"' >> log ;;
  *) exit 1 ;;
esac
`;

const SEVERITY = { CLEAN: 'NIT', 'PROCEED WITH JUSTIFICATIONS': 'NEEDS JUSTIFICATION', BLOCK: 'DEFECT' } as const;
type Verdict = keyof typeof SEVERITY;

function reviewText(verdict: Verdict, at: string): string {
  const finding: Finding = { path: 'a.txt', line: 1, severity: SEVERITY[verdict], body: 'Look.', posted: false };
  return composeSummary({ findings: [finding], notes: 'All read.' }, at);
}

function commentOf(verdict: Verdict, at: string, forkPoint: string, reviews = 1): string {
  const history = historyLine(reviews, verdict === 'BLOCK', '', 'progress');
  const record = `${recordLine(at, forkPoint, [], verdict !== 'CLEAN')}\n${history}`;
  return `<!-- claude-review -->\n${record}\n${reviewText(verdict, at)}`;
}

interface Judged {
  readonly status: number | null;
  readonly output: string;
  readonly comment: string;
  readonly posted: string;
}

function judge(
  context: TestContext,
  { directory, git }: Pull,
  comment: string,
  { resolved = true, labels = [] as readonly object[], base = 'main', files = {}, environment = {} } = {},
): Judged {
  const head = git('rev-parse', 'HEAD');
  for (const branch of git('for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads').split('\n')) {
    git('update-ref', `refs/remotes/origin/${branch}`, `refs/heads/${branch}`);
  }
  const node = { id: 't', isResolved: resolved, path: 'a.txt', comments: { nodes: [{ body: 'Look.' }] } };
  const run = (entry: string, body: string) =>
    runWithoutPackages(context, entry, {
      gh: GH,
      files: {
        comments: body ? [{ id: 1, user: { login: 'github-actions[bot]' }, body }] : [],
        pull: { base: { sha: head, ref: base }, head: { sha: head }, labels },
        checks: { data: {} },
        threads: { data: { repository: { pullRequest: { reviewThreads: { nodes: [node] } } } } },
        ...files,
      },
      environment: {
        CHECKOUT: directory,
        HEAD_SHA: head,
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_RUN_ID: '42',
        ...environment,
      },
    });
  const { status, output, log } = run('judge.ts', comment);
  const after = log.trimEnd() || comment;
  return { status, output, comment: after, posted: run('mirror.ts', after).log.trimEnd() };
}

function carriedText(verdict: Verdict, parent: string, head: string, reviewed: string): string {
  const details = `<details><summary>The review of ${reviewed.slice(0, 7)}</summary>`;
  const heading = `### ${verdict} (carried from ${parent} across merge-only ${head})`;
  return `${heading}\n${details}\n\n${reviewText(verdict, reviewed)}\n\n</details>`;
}

test('two merge-only pushes in a row carry a passing verdict to the check, the comment and the status', (context) => {
  for (const verdict of ['CLEAN', 'PROCEED WITH JUSTIFICATIONS'] as const) {
    const pull = pullRequest(context);
    let comment = commentOf(verdict, pull.reviewed, pull.fork);
    let parent = pull.reviewed;
    for (const content of ['first\n', 'second\n']) {
      pull.advanceBase({ 'c.txt': content });
      const head = pull.merge();
      const judged = judge(context, pull, comment);
      assert.equal(judged.status, 0, judged.output);
      assert.equal(
        judged.output,
        `The review verdict is ${verdict}, carried from ${parent} across merge-only ${head}.\n`,
      );
      assert.ok(judged.comment.endsWith(`-->\n${carriedText(verdict, parent, head, pull.reviewed)}`), judged.comment);
      const from = parent.slice(0, 7);
      assert.equal(judged.posted, `success: ${verdict} (carried from ${from}) at ${head.slice(0, 7)}`);
      assert.deepEqual(judge(context, pull, judged.comment), judged);
      ({ comment } = judged);
      parent = head;
    }
  }
});

test('a merge-only push carries the verdict at the ceiling', (context) => {
  const pull = pullRequest(context);
  pull.advanceBase({ 'c.txt': 'new\n' });
  const head = pull.merge();
  const { status, output, comment } = judge(context, pull, commentOf('CLEAN', pull.reviewed, pull.fork, 5));
  assert.equal(status, 0, output);
  assert.ok(comment.endsWith(carriedText('CLEAN', pull.reviewed, head, pull.reviewed)), comment);
});

test('a verdict carries across two merges that arrive together', (context) => {
  const pull = pullRequest(context);
  pull.advanceBase({ 'c.txt': 'first\n' });
  const parent = pull.merge();
  pull.advanceBase({ 'c.txt': 'second\n' });
  const head = pull.merge();
  const { status, output, comment } = judge(context, pull, commentOf('CLEAN', pull.reviewed, pull.fork));
  assert.equal(status, 0, output);
  assert.ok(comment.endsWith(carriedText('CLEAN', parent, head, pull.reviewed)), comment);
});

test('a second merge that an open thread held back carries the verdict once the thread is resolved', (context) => {
  const pull = pullRequest(context);
  let comment = commentOf('PROCEED WITH JUSTIFICATIONS', pull.reviewed, pull.fork);
  const results = [true, false, true].map((resolved, index) => {
    if (index < 2) {
      pull.advanceBase({ 'c.txt': `${index}\n` });
      pull.merge();
    }
    const judged = judge(context, pull, comment, { resolved });
    ({ comment } = judged);
    return [judged.status, judged.posted.split(':')[0]];
  });
  assert.deepEqual(results, [
    [0, 'success'],
    [1, 'failure'],
    [0, 'success'],
  ]);
});

test('a carried verdict is lost once the base changes to a branch without what a merge brought in', (context) => {
  const pull = pullRequest(context);
  pull.git('switch', '--quiet', '--create', 'next', pull.fork);
  pull.commit({ 'c.txt': 'unreviewed\n' });
  pull.git('switch', '--quiet', 'topic');
  pull.git('merge', '--quiet', '--no-ff', '--no-edit', 'next');
  const onNext = judge(context, pull, commentOf('CLEAN', pull.reviewed, pull.fork), { base: 'next' });
  assert.equal(onNext.status, 0, onNext.output);
  const onMain = judge(context, pull, onNext.comment);
  assert.equal(onMain.status, 1);
  assert.match(onMain.output, /which is not on refs\/remotes\/origin\/main/);
  assert.match(onMain.posted, /^failure/);
  pull.advanceBase({ 'd.txt': 'new\n' });
  pull.merge();
  const merged = judge(context, pull, onNext.comment);
  assert.equal(merged.status, 1);
  assert.match(merged.output, /which is not on refs\/remotes\/origin\/main/);
});

test('a merge of a new base carries no verdict when the review covered less than the diff against it', (context) => {
  const pull = pullRequest(context);
  const reviewed = pull.commit({ 'b.txt': text({ 3: 'reviewed' }) });
  pull.advanceBase({ 'd.txt': 'new\n' });
  pull.merge();
  const { status, output } = judge(context, pull, commentOf('CLEAN', reviewed, pull.reviewed));
  assert.equal(status, 1);
  assert.match(output, /covers its diff from [0-9a-f]{40}, not from refs\/remotes\/origin\/main/);
});

test('a failed verdict check turns the status red, even if the comment still says that a verdict carries', (context) => {
  const pull = pullRequest(context);
  pull.advanceBase({ 'c.txt': 'new\n' });
  pull.merge();
  const { comment } = judge(context, pull, commentOf('CLEAN', pull.reviewed, pull.fork));
  const check = { databaseId: 1, name: 'review / Review verdict', status: 'COMPLETED', conclusion: 'FAILURE' };
  const contexts = { nodes: [check] };
  const checks = { data: { repository: { object: { statusCheckRollup: { contexts } } } } };
  pull.git('switch', '--quiet', '--create', 'next', pull.fork);
  pull.git('switch', '--quiet', 'topic');
  const judged = judge(context, pull, comment, { base: 'next', files: { refused: true, checks } });
  assert.equal(judged.status, 1);
  assert.match(judged.output, /^::warning title=Summary comment not refreshed::/m);
  assert.match(judged.posted, /^failure: No review verdict carries to [0-9a-f]{7}$/);
});

test('a tag with the name of the base branch does not stand in for it', (context) => {
  const pull = pullRequest(context);
  pull.git('switch', '--quiet', '--detach', 'main');
  const unreviewed = pull.commit({ 'c.txt': 'unreviewed\n' });
  pull.git('update-ref', 'refs/tags/origin/main', unreviewed);
  pull.git('switch', '--quiet', 'topic');
  pull.git('merge', '--quiet', '--no-ff', '--no-edit', 'refs/tags/origin/main');
  const { status, output } = judge(context, pull, commentOf('CLEAN', pull.reviewed, pull.fork));
  assert.equal(status, 1);
  assert.match(output, /which is not on refs\/remotes\/origin\/main/);
});

test('a head without a commit of its own carries no verdict', (context) => {
  const pull = pullRequest(context);
  pull.git('switch', '--quiet', 'main');
  pull.git('merge', '--quiet', '--no-ff', '--no-edit', 'topic');
  assert.match(checkMerge('main', 'main', pull.directory).refusal ?? '', /is already on main/);
});

test('a push after a carried verdict makes the comment stale and fails', (context) => {
  const pull = pullRequest(context);
  pull.advanceBase({ 'c.txt': 'new\n' });
  pull.merge();
  const { comment } = judge(context, pull, commentOf('CLEAN', pull.reviewed, pull.fork));
  const head = pull.commit({ 'b.txt': text({ 3: 'edited' }) });
  const judged = judge(context, pull, comment);
  assert.equal(judged.status, 1);
  assert.match(judged.output, /does not carry to the head\. [0-9a-f]{40} is not a merge/);
  const heading = `### STALE (reviewed ${pull.reviewed.slice(0, 7)}, head is ${head.slice(0, 7)})`;
  assert.equal(judged.comment.split('\n')[3], heading);
  assert.equal(judged.comment.match(/<details>/g)?.length, 1);
  assert.equal(judged.posted, `failure: No review verdict at ${head.slice(0, 7)}`);
});

const RED: Record<string, readonly [verdict: Verdict | undefined, options: object, output: RegExp]> = {
  'a parent with BLOCK': ['BLOCK', {}, /with the verdict BLOCK, not the head/],
  'a parent without a review': [undefined, {}, /No completed review is recorded/],
  'a parent whose justifications have an open thread': [
    'PROCEED WITH JUSTIFICATIONS',
    { resolved: false },
    /a review thread is unresolved/,
  ],
  'a requested re-review': ['CLEAN', { labels: [{ name: 're-review' }] }, /re-review label is on/],
  'a checkout that failed': ['CLEAN', { environment: { CHECKOUT: 'missing' } }, /check for a merge-only head failed/],
  'a base that git cannot find': ['CLEAN', { base: 'missing' }, /check for a merge-only head failed/],
};

for (const [state, [verdict, options, reason]] of Object.entries(RED)) {
  test(`${state} carries no verdict across a merge of the base`, (context) => {
    const pull = pullRequest(context);
    pull.advanceBase({ 'c.txt': 'new\n' });
    pull.merge();
    const before = verdict ? commentOf(verdict, pull.reviewed, pull.fork) : '';
    const { status, output, comment, posted } = judge(context, pull, before, options);
    assert.equal(status, 1, output);
    assert.match(output, reason);
    assert.doesNotMatch(comment, /carried/);
    assert.doesNotMatch(posted, /success/);
  });
}

test('a blended conflict, an extra hunk or an ordinary commit before the merge stays red', (context) => {
  const pushes: readonly ((pull: Pull) => unknown)[] = [
    (pull) => pull.merge({ 'a.txt': text({ 14: 'theirs', 15: 'ours' }) }),
    (pull) => pull.merge({ 'a.txt': text({ 14: 'theirs', 15: 'ours' }), 'b.txt': text({ 3: 'extra' }) }),
    (pull) => {
      pull.commit({});
      pull.git('merge', '--quiet', '--no-ff', '--no-edit', '--strategy-option=ours', 'main~1');
      pull.advanceBase({ 'c.txt': 'new\n' });
    },
  ];
  for (const push of pushes) {
    const pull = pullRequest(context);
    pull.advanceBase({ 'd.txt': 'new\n' });
    pull.advanceBase({ 'a.txt': text({ 14: 'theirs' }) });
    push(pull);
    const { status, output, posted } = judge(context, pull, commentOf('CLEAN', pull.reviewed, pull.fork));
    assert.equal(status, 1, output);
    assert.match(output, /The verdict does not carry to the head\./);
    assert.match(posted, /^failure: No review verdict/);
  }
});
