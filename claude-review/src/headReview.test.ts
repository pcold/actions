import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { defaultInputs, recordLine, repository, runWithoutPackages } from './fixtures.ts';
import type { EntryRun } from './fixtures.ts';
import { judgeHead } from './headReview.ts';
import type { HeadReview, HeadReviewInput } from './headReview.ts';

const head = 'b'.repeat(40);
const earlier = 'a'.repeat(40);
const forkPoint = 'f'.repeat(40);
const reason = '"src/auth/a.ts" matches **/auth/**';

function judge(input: Partial<HeadReviewInput>): HeadReview {
  return judgeHead({
    checkedOut: head,
    currentHead: head,
    forkPoint,
    reasons: [reason],
    readLastReview: () => undefined,
    ...input,
  });
}

test('a high-risk pull request without a completed review fails, and the message says why and what to do', () => {
  const { passes, message } = judge({});
  assert.equal(passes, false);
  assert.match(message, /No completed review is recorded/);
  assert.match(message, /re-review label/);
  assert.ok(message.includes(reason), message);
});

test('a high-risk pull request passes once a completed review covers its head', () => {
  assert.equal(judge({ readLastReview: () => ({ head, forkPoint }) }).passes, true);
});

test('a covering review whose only findings are NITs passes, and a blocking review fails', () => {
  assert.equal(judge({ readLastReview: () => ({ head, forkPoint, blocking: false }) }).passes, true);
  const blocked = judge({ readLastReview: () => ({ head, forkPoint, blocking: true }) });
  assert.equal(blocked.passes, false);
  assert.match(blocked.message, /blocking findings/);
  assert.match(blocked.message, /pull request description/);
  assert.match(blocked.message, /re-review label/);
});

test('a pull request that is not high-risk passes without reading the record', () => {
  const readLastReview = (): never => assert.fail('the record was read');
  assert.equal(judge({ reasons: [], readLastReview }).passes, true);
});

test('a review of an earlier head, or of this head from another fork point, does not cover it', () => {
  for (const covered of [
    { head: earlier, forkPoint },
    { head, forkPoint: earlier },
  ]) {
    const { passes, message } = judge({ readLastReview: () => covered });
    assert.equal(passes, false);
    assert.ok(message.includes(`covers ${covered.head}, forked from ${covered.forkPoint}`), message);
  }
});

test('a run the pull request has moved past fails, whatever its risk and record', () => {
  for (const reasons of [[], [reason]]) {
    const readLastReview = () => ({ head: earlier, forkPoint });
    const { passes, message } = judge({ checkedOut: earlier, reasons, readLastReview });
    assert.equal(passes, false);
    assert.ok(message.includes(`now ${head}, not ${earlier}`), message);
  }
});

interface GateCase {
  readonly added: string;
  readonly inputs?: object;
  readonly record?: (head: string, fork: string) => string;
  readonly movedTo?: string;
  readonly blocking?: boolean;
}

const GH = `case "$2" in
  repos/o/r/pulls/7) jq -r "\${@: -1}" pull.json ;;
  repos/o/r/issues/7/comments*) echo read >> log; jq -r "\${@: -1}" comments.json ;;
  *) exit 1 ;;
esac
`;

function runGate(context: TestContext, { added, inputs = {}, record, movedTo, blocking }: GateCase): EntryRun {
  const { directory, git, commit } = repository(context);
  const fork = commit({ 'a.ts': 'x\n' });
  const HEAD_SHA = commit({ [added]: 'x\n' });
  const base = git('commit-tree', `${fork}^{tree}`, '-p', fork, '-m', 'Later');
  const line = record?.(HEAD_SHA, fork) ?? (blocking === undefined ? undefined : recordLine(HEAD_SHA, fork, [], blocking));
  const body = `<!-- claude-review -->\n${line}\nDone.`;
  return runWithoutPackages(context, 'gate.ts', {
    gh: GH,
    files: {
      'pull.json': { base: { sha: base }, head: { sha: movedTo ?? HEAD_SHA } },
      'comments.json': line ? [{ id: 1, user: { login: 'github-actions[bot]' }, body }] : [],
    },
    environment: { HEAD_SHA, INPUTS: JSON.stringify({ ...defaultInputs(), ...inputs }) },
    cwd: directory,
  });
}

test('the gate fails a high-risk pull request with one annotation until its head is reviewed', (context) => {
  const added = 'src/auth/100%.ts';
  const held = runGate(context, { added });
  assert.equal(held.status, 1, held.output);
  assert.match(held.output, /^::error title=No review at head::No completed review.+\n$/);
  assert.ok(held.output.includes('%0A- "src/auth/100%25.ts" matches **/auth/**'), held.output);
  const passed = runGate(context, { added, record: (head, fork) => recordLine(head, fork, [added]) });
  assert.equal(passed.status, 0, passed.output);
  const stale = runGate(context, { added, record: (_, fork) => recordLine(fork, fork) });
  assert.equal(stale.status, 1, stale.output);
});

test("the gate judges risk by the caller's inputs, and reads no comment when there is none", (context) => {
  const standard = runGate(context, { added: 'src/a.ts' });
  assert.deepEqual([standard.status, standard.log], [0, ''], standard.output);
  const inputs = { 'high-risk-paths': 'src/a.ts' };
  assert.equal(runGate(context, { added: 'src/a.ts', inputs }).status, 1);
  assert.equal(runGate(context, { added: 'src/auth/a.ts', inputs }).status, 0);
});

test('the gate passes a NIT-only review and fails a review with blocking findings', (context) => {
  const added = 'src/auth/a.ts';
  const nits = runGate(context, { added, blocking: false });
  assert.equal(nits.status, 0, nits.output);
  const blocked = runGate(context, { added, blocking: true });
  assert.equal(blocked.status, 1, blocked.output);
  assert.match(blocked.output, /blocking findings/);
});

test('the gate fails when the pull request has moved on, or when it cannot tell', (context) => {
  const moved = runGate(context, { added: 'src/a.ts', movedTo: head });
  assert.equal(moved.status, 1);
  assert.match(moved.output, new RegExp(`now ${head}`));
  assert.notEqual(runGate(context, { added: 'src/a.ts', inputs: { 'high-risk-changed-files': '' } }).status, 0);
});
