import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { historyLine, readYaml, recordLine, runWithoutPackages } from './fixtures.ts';
import { VERDICT_CHECK } from './verdict.ts';

const GITHUB_DIRECTORY = join(import.meta.dirname, '../../.github');
const action = readYaml('../action.yml');
const workflow = readYaml('../../.github/workflows/claude-review.yml');
const { decide, review, verdict } = workflow.jobs;
const steps: readonly any[] = review.steps;
const reviewStep = steps.find(({ uses }) => uses?.startsWith('./'));
const labelStep = steps.find(({ run }) => run?.includes('labels/re-review'));

test("the workflow takes the action's inputs, with their defaults, and passes each one on", () => {
  const contractOf = (inputs: Record<string, any>): object =>
    Object.fromEntries(
      Object.entries(inputs).map(([name, input]) => [
        name,
        { default: input.default, required: input.required ?? false },
      ]),
    );
  const { 'claude-code-oauth-token': _token, ...inputs } = action.inputs;
  assert.deepEqual(contractOf(workflow.on.workflow_call.inputs), contractOf(inputs));
  assert.deepEqual(reviewStep.with, {
    ...Object.fromEntries(Object.keys(inputs).map((name) => [name, `\${{ inputs.${name} }}`])),
    'claude-code-oauth-token': '${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}',
  });
});

test('the checks that callers require keep their fixed names', () => {
  assert.deepEqual(Object.keys(workflow.jobs), ['decide', 'review', 'verdict']);
  const names = [decide.name, review.name, verdict.name];
  assert.deepEqual(names, ['Decide', 'Claude review', VERDICT_CHECK]);
  assert.deepEqual([review.strategy, verdict.strategy], [undefined, undefined]);
});

test('the job may write to the pull request and mint an identity token, and nothing more', () => {
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(review.permissions, { contents: 'read', 'pull-requests': 'write', 'id-token': 'write' });
});

test('the decision may only read, installs nothing, and runs from its own commit beside the pull request', () => {
  assert.deepEqual(decide.permissions, { contents: 'read', 'pull-requests': 'read' });
  assert.deepEqual(decide.outputs, { decision: '${{ steps.decide.outputs.decision }}' });
  const pull = { ref: PULL_REQUEST.HEAD_SHA, 'fetch-depth': 0, path: 'pull-request', 'persist-credentials': false };
  assert.deepEqual(stepsOf(decide), {
    checkouts: [pull, OWN_CHECKOUT],
    node: [{ 'node-version': '24', 'package-manager-cache': false }],
    rest: [
      {
        id: 'decide',
        'working-directory': 'pull-request',
        env: {
          ...PULL_REQUEST,
          BASE: 'origin/${{ github.event.pull_request.base.ref }}',
          EVENT_ACTION: '${{ github.event.action }}',
          FORCED: "${{ contains(github.event.pull_request.labels.*.name, 're-review') }}",
        },
        run: 'node "$GITHUB_WORKSPACE/.claude-review-action/claude-review/src/decide.ts"',
      },
    ],
  });
});

const atHead = readYaml('../../.github/workflows/review-at-head.yml');
const staleThreads = readYaml('../../.github/workflows/resolve-stale-threads.yml');
const { 'head-review': gate } = atHead.jobs;
const { 'resolve-threads': resolver } = staleThreads.jobs;

test('the gate and the resolver are workflows of one job each, whose checks keep their fixed names', () => {
  assert.deepEqual(Object.keys(atHead.jobs), ['head-review']);
  assert.deepEqual([gate.name, gate.strategy], ['Review at head', undefined]);
  assert.deepEqual(Object.keys(staleThreads.jobs), ['resolve-threads']);
  assert.deepEqual([resolver.name, resolver.strategy], ['Resolve stale threads', undefined]);
});

test('the gate may only read, and the resolver may write contents and pull requests', () => {
  assert.deepEqual([atHead.permissions, staleThreads.permissions], [{}, {}]);
  assert.deepEqual(gate.permissions, { contents: 'read', 'pull-requests': 'read' });
  assert.deepEqual(resolver.permissions, { contents: 'write', 'pull-requests': 'write' });
});

test('the gate judges even a cancelled run, and no other run cancels it or the resolver', () => {
  assert.deepEqual([gate.if, gate.needs], ['always()', undefined]);
  for (const holder of [atHead, gate, staleThreads, resolver]) {
    assert.equal(holder.concurrency, undefined);
  }
});

test("the gate takes the action's high-risk inputs, all optional and with their defaults, and nothing else", () => {
  const highRisk = Object.entries<any>(action.inputs).filter(([name]) => name.startsWith('high-risk-'));
  const inputs = highRisk
    .filter(([name]) => name !== 'high-risk-model')
    .map(([name, input]) => [name, { type: 'string', default: input.default }]);
  assert.equal(inputs.length, 4);
  assert.deepEqual(atHead.on, { workflow_call: { inputs: Object.fromEntries(inputs) } });
  assert.equal(staleThreads.on, 'workflow_call');
});

const PULL_REQUEST = {
  GH_TOKEN: '${{ github.token }}',
  PR_NUMBER: '${{ github.event.pull_request.number }}',
  HEAD_SHA: '${{ github.event.pull_request.head.sha }}',
};
const OWN_CHECKOUT = {
  repository: '${{ job.workflow_repository }}',
  ref: '${{ job.workflow_sha }}',
  path: '.claude-review-action',
  'persist-credentials': false,
};

function stepsOf(job: any): object {
  const using = (name: string): any[] =>
    job.steps.filter(({ uses }: any) => uses?.startsWith(`${name}@`)).map((step: any) => step.with);
  const rest = job.steps.filter(({ uses }: any) => !/^actions\/(checkout|setup-node)@/.test(uses ?? ''));
  return {
    checkouts: using('actions/checkout'),
    node: using('actions/setup-node'),
    rest: rest.map(({ name: _name, ...step }: any) => step),
  };
}

test('the gate runs the action from its own commit in a checkout of the pull request, and installs nothing', () => {
  const pull = { ref: PULL_REQUEST.HEAD_SHA, 'fetch-depth': 0, path: 'pull-request', 'persist-credentials': false };
  assert.deepEqual(stepsOf(gate), {
    checkouts: [pull, OWN_CHECKOUT],
    node: [{ 'node-version': '24', 'package-manager-cache': false }],
    rest: [
      {
        'working-directory': 'pull-request',
        env: { ...PULL_REQUEST, INPUTS: '${{ toJSON(inputs) }}' },
        run: 'node "$GITHUB_WORKSPACE/.claude-review-action/claude-review/src/gate.ts"',
      },
    ],
  });
});

test('the resolver runs the action from its own commit, never checks out the pull request and installs nothing', () => {
  assert.deepEqual(stepsOf(resolver), {
    checkouts: [OWN_CHECKOUT],
    node: [{ 'node-version': '24', 'package-manager-cache': false }],
    rest: [{ env: PULL_REQUEST, run: 'node .claude-review-action/claude-review/src/resolve.ts' }],
  });
});

test('the verdict is judged after every review, even a skipped or cancelled one, by a job that may comment', () => {
  assert.deepEqual([verdict.needs, verdict.if, verdict.concurrency], ['review', 'always()', undefined]);
  assert.equal(verdict['continue-on-error'], undefined);
  assert.deepEqual(verdict.permissions, { contents: 'read', 'pull-requests': 'write' });
  const pull = { ref: PULL_REQUEST.HEAD_SHA, 'fetch-depth': 0, path: 'pull-request', 'persist-credentials': false };
  assert.deepEqual(stepsOf(verdict), {
    checkouts: [pull, OWN_CHECKOUT],
    node: [{ 'node-version': '24', 'package-manager-cache': false }],
    rest: [
      {
        env: { ...PULL_REQUEST, CHECKOUT: 'pull-request' },
        run: 'node .claude-review-action/claude-review/src/judge.ts',
      },
    ],
  });
  const [checkout] = verdict.steps;
  assert.deepEqual([checkout['continue-on-error'], checkout['timeout-minutes']], [true, 5]);
  assert.ok(checkout['timeout-minutes'] < verdict['timeout-minutes']);
});

const reviewStatus = readYaml('../../.github/workflows/review-status.yml');
const { 'review-status': mirror } = reviewStatus.jobs;

test('the status is set by one job, which may write statuses and nothing else, and never checks out the pull', () => {
  assert.deepEqual([Object.keys(reviewStatus.jobs), mirror.name], [['review-status'], 'Review status']);
  assert.deepEqual([reviewStatus.permissions, mirror.concurrency], [{}, undefined]);
  assert.deepEqual(reviewStatus.on.workflow_call.inputs, { starting: { type: 'boolean', default: false } });
  const read = { contents: 'read', 'pull-requests': 'read', checks: 'read' };
  assert.deepEqual(mirror.permissions, { ...read, statuses: 'write' });
  assert.match(mirror.if, /^always\(\) && github\.event\.pull_request\.head\.repo\.full_name == github\.repository$/);
  assert.deepEqual(stepsOf(mirror), {
    checkouts: [OWN_CHECKOUT],
    node: [{ 'node-version': '24', 'package-manager-cache': false }],
    rest: [
      {
        env: { ...PULL_REQUEST, INPUTS: '${{ toJSON(inputs) }}' },
        run: 'node .claude-review-action/claude-review/src/mirror.ts',
      },
    ],
  });
});

test('this repository turns the status pending beside the review, and sets the result after both', () => {
  const { jobs } = readYaml('../../.github/workflows/self-review.yml');
  const { 'review-status-start': start, 'review-status': end } = jobs;
  assert.deepEqual([start.needs, start.if, start.with], [undefined, undefined, { starting: true }]);
  assert.deepEqual([end.needs, end.if, end.with], [['review-status-start', 'review'], 'always()', undefined]);
});

const markReady = readYaml('../../.github/workflows/mark-ready.yml');
const { 'mark-ready': marker } = markReady.jobs;

test('the marker is one job that runs the action from its own commit and never checks out the pull request', () => {
  assert.deepEqual([Object.keys(markReady.jobs), marker.name], [['mark-ready'], 'Mark ready']);
  assert.deepEqual(markReady.permissions, {});
  assert.deepEqual(marker.permissions, {
    contents: 'write',
    'pull-requests': 'write',
    checks: 'read',
    statuses: 'read',
  });
  assert.deepEqual(stepsOf(marker), {
    checkouts: [OWN_CHECKOUT],
    node: [{ 'node-version': '24', 'package-manager-cache': false }],
    rest: [
      {
        env: { ...PULL_REQUEST, INPUTS: '${{ toJSON(inputs) }}' },
        run: 'node .claude-review-action/claude-review/src/ready.ts',
      },
    ],
  });
});

test('the marker runs only for a pull request of this repository whose caller did not opt out', () => {
  const runs = (enabled: boolean, draft: boolean, from: string): unknown =>
    new Function('inputs', 'github', `return ${marker.if}`)(
      { enabled },
      { repository: 'o/r', event: { pull_request: { draft, head: { repo: { full_name: from } } } } },
    );
  assert.equal(markReady.on.workflow_call.inputs.enabled.default, true);
  assert.equal(runs(true, true, 'o/r'), true);
  assert.equal(runs(true, false, 'o/r'), true);
  for (const [enabled, draft, from] of [
    [false, true, 'o/r'],
    [true, true, 'fork/r'],
  ] as const) {
    assert.equal(runs(enabled, draft, from), false);
  }
});

test('this repository marks a draft ready after its threads are resolved, even if no review ran', () => {
  const { needs, if: condition } = readYaml('../../.github/workflows/self-review.yml').jobs['mark-ready'];
  assert.deepEqual([needs, condition], [['review', 'review-status', 'resolve-threads'], '${{ !cancelled() }}']);
});

interface Trigger {
  readonly action: string;
  readonly author?: string;
  readonly label?: string;
  readonly from?: string;
  readonly sha?: string;
}

interface Decided {
  readonly result: string;
  readonly decision?: string;
  readonly cancelled?: boolean;
}

/** These operators mean the same in JavaScript, except that GitHub's `==` ignores case. */
function evaluate(
  expression: string,
  { action, author = 'someone', label, from = 'o/r', sha = 'b'.repeat(40) }: Trigger,
  { result, decision = '', cancelled = false }: Decided = { result: 'success' },
): unknown {
  const pull = { number: 7, user: { login: author }, head: { sha, repo: { full_name: from } } };
  const event = { action, pull_request: pull, label: label && { name: label } };
  const needs = { decide: { result, outputs: { decision } } };
  const github = { event, repository: 'o/r', run_id: 42 };
  return new Function('github', 'needs', 'cancelled', `return ${expression}`)(github, needs, () => cancelled);
}

const TRIGGERS: readonly (Trigger & { readonly decided: boolean })[] = [
  { action: 'opened', decided: true },
  { action: 'reopened', decided: true },
  { action: 'labeled', label: 're-review', decided: true },
  { action: 'labeled', label: 're-review', author: 'dependabot[bot]', decided: true },
  { action: 'labeled', label: 'bug', decided: false },
  { action: 'unlabeled', label: 're-review', decided: false },
  { action: 'synchronize', decided: true },
  { action: 'edited', decided: false },
  { action: 'synchronize', author: 'dependabot[bot]', decided: false },
  { action: 'opened', author: 'dependabot[bot]', decided: false },
  { action: 'reopened', author: 'dependabot[bot]', decided: false },
];

function groupOf(job: any, trigger: Trigger, decided?: Decided): string {
  return job.concurrency.group.replaceAll(/\$\{\{(.*?)\}\}/gs, (_: string, expression: string) =>
    String(evaluate(expression.trim(), trigger, decided)),
  );
}

test('opening, reopening, a push or the label asks for a decision, and no decision drops another', () => {
  const { group: _group, ...rules } = decide.concurrency;
  assert.deepEqual(rules, { 'cancel-in-progress': false, queue: 'max' });
  for (const { decided, ...trigger } of TRIGGERS) {
    const name = JSON.stringify(trigger);
    assert.equal(evaluate(decide.if, trigger), decided, name);
    assert.equal(groupOf(decide, trigger), `claude-review-decision-7-${decided ? 'decide' : 42}`, name);
  }
});

test('runs for one head wait for each other, none is dropped, and a run for another head waits for none', () => {
  const { group: _group, ...rules } = workflow.concurrency;
  assert.deepEqual(rules, { queue: 'max' });
  for (const trigger of TRIGGERS) {
    assert.equal(groupOf(workflow, trigger), `claude-review-run-7-${'b'.repeat(40)}`, JSON.stringify(trigger));
  }
  const push = { action: 'synchronize', sha: 'a'.repeat(40) };
  assert.equal(groupOf(workflow, push), `claude-review-run-7-${push.sha}`);
});

const reviewCondition = /^\$\{\{(.*)\}\}$/s.exec(review.if)?.[1]?.trim() ?? '';

test('a run that skips the review passes on a CLEAN at the head, and fails on a BLOCK or on none', (context) => {
  const edit = { action: 'edited' };
  assert.equal(evaluate(decide.if, edit), false);
  assert.equal(evaluate(reviewCondition, edit, { result: 'skipped' }), false);
  assert.equal(verdict.if, 'always()');
  const [head, earlier] = ['b'.repeat(40), 'a'.repeat(40)];
  const judged = (verdictText: string, at: string): number | null => {
    const blocks = verdictText === 'BLOCK';
    const record = `${recordLine(at, earlier, [], blocks)}\n${historyLine(1, blocks, '')}`;
    const body = `<!-- claude-review -->\n${record}\n**Verdict: ${verdictText}** at \`${at.slice(0, 7)}\``;
    return runWithoutPackages(context, 'judge.ts', {
      gh: `case "$*" in
  *reviewThreads*) ;;
  'api repos/o/r/pulls/7 '*) jq -r "\${@: -1}" pull ;;
  'api repos/o/r/issues/7/comments'*) jq -r "\${@: -1}" comments ;;
  'api repos/o/r/issues/comments/1 --method PATCH --input -') cat > /dev/null ;;
  *) exit 1 ;;
esac
`,
      files: {
        pull: { base: { sha: earlier, ref: 'main' }, head: { sha: head }, labels: [] },
        comments: [{ id: 1, user: { login: 'github-actions[bot]' }, body }],
      },
      environment: { HEAD_SHA: head, CHECKOUT: 'pull-request' },
    }).status;
  };
  assert.equal(judged('CLEAN', head), 0);
  assert.equal(judged('BLOCK', head), 1);
  assert.equal(judged('BLOCK', earlier), 1);
  assert.equal(judged('CLEAN', earlier), 1);
});

test('only a decision to review cancels a review, and a failed or held one fails the check', () => {
  assert.deepEqual([review.needs, review.concurrency['cancel-in-progress']], ['decide', true]);
  const [first] = steps;
  assert.match(first.run, /\nexit 1\n$/);
  const push = { action: 'synchronize' };
  const cases: readonly (Decided & { readonly runs: boolean; readonly fails?: boolean })[] = [
    { result: 'success', decision: 'review', runs: true, fails: false },
    { result: 'success', decision: 'skip', runs: false },
    { result: 'success', decision: 'hold', runs: true, fails: true },
    { result: 'failure', runs: true, fails: true },
    { result: 'skipped', runs: false },
    { result: 'cancelled', runs: false },
    { result: 'success', decision: 'review', cancelled: true, runs: false },
  ];
  for (const { runs, fails, ...decided } of cases) {
    const name = JSON.stringify(decided);
    assert.equal(evaluate(reviewCondition, push, decided), runs, name);
    if (fails !== undefined) {
      assert.equal(evaluate(first.if, push, decided), fails, name);
    }
    assert.equal(groupOf(review, push, decided), `claude-review-7-${decided.decision === 'review' ? 'review' : 42}`, name);
  }
});

test("the action runs from the workflow's own commit, checked out after the PR, and no checkout keeps a token", () => {
  const [pull, own, ...more] = steps.filter(({ uses }) => uses?.startsWith('actions/checkout@'));
  assert.deepEqual(more, []);
  assert.equal(pull.with.ref, '${{ github.event.pull_request.head.sha }}');
  assert.equal(pull.with['fetch-depth'], 0);
  assert.equal(pull.with.path, undefined);
  assert.equal(own.with.repository, '${{ job.workflow_repository }}');
  assert.equal(own.with.ref, '${{ job.workflow_sha }}');
  assert.equal(reviewStep.uses, `./${own.with.path}/claude-review`);
  for (const checkout of [pull, own]) {
    assert.equal(checkout.with['persist-credentials'], false);
  }
});

test('this repository reviews each pull request with its own code, and only on pull_request', () => {
  const { on, permissions, jobs } = readYaml('../../.github/workflows/self-review.yml');
  assert.deepEqual(Object.keys(on), ['pull_request']);
  assert.deepEqual(permissions, {});
  const called: Record<string, readonly [file: string, job: any]> = {
    'review-status-start': ['review-status.yml', mirror],
    review: ['claude-review.yml', review],
    'review-status': ['review-status.yml', mirror],
    'head-review': ['review-at-head.yml', gate],
    'resolve-threads': ['resolve-stale-threads.yml', resolver],
    'mark-ready': ['mark-ready.yml', marker],
  };
  assert.deepEqual(Object.keys(jobs), Object.keys(called));
  for (const [id, [file, job]] of Object.entries(called)) {
    assert.equal(jobs[id].uses, `./.github/workflows/${file}`);
    assert.deepEqual(jobs[id].permissions, job.permissions, id);
  }
});

test('a push here fails the head check of any pull request until its new head is reviewed', () => {
  const { on, jobs } = readYaml('../../.github/workflows/self-review.yml');
  assert.deepEqual(on.pull_request.types, ['opened', 'reopened', 'labeled', 'synchronize', 'edited']);
  const { needs, if: condition, with: inputs } = jobs['head-review'];
  assert.deepEqual([needs, condition, inputs], ['review', 'always()', { 'high-risk-changed-files': '1' }]);
  assert.deepEqual([jobs['resolve-threads'].needs, jobs['resolve-threads'].if], ['review', '${{ !cancelled() }}']);
});

test('this repository calls the review for its own branches, and for no label but re-review', () => {
  const { if: condition } = readYaml('../../.github/workflows/self-review.yml').jobs.review;
  const triggers: readonly (Trigger & { readonly called: boolean })[] = [
    { action: 'opened', called: true },
    { action: 'synchronize', called: true },
    { action: 'labeled', label: 're-review', called: true },
    { action: 'labeled', label: 'bug', called: false },
    { action: 'opened', from: 'fork/r', called: false },
    { action: 'labeled', label: 're-review', from: 'fork/r', called: false },
  ];
  for (const { called, ...trigger } of triggers) {
    assert.equal(evaluate(condition, trigger), called, JSON.stringify(trigger));
  }
});

test('neither review workflow names an API key', () => {
  for (const file of ['claude-review.yml', 'self-review.yml']) {
    assert.doesNotMatch(readFileSync(join(GITHUB_DIRECTORY, 'workflows', file), 'utf8'), /ANTHROPIC_API_KEY/);
  }
});

test('every action is pinned to a commit, and the SDK to a version', () => {
  const workflows = readdirSync(GITHUB_DIRECTORY, { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.yml'))
    .map((path) => join(GITHUB_DIRECTORY, path));
  const used = [...workflows, join(import.meta.dirname, '../action.yml')].flatMap((path) =>
    [...readFileSync(path, 'utf8').matchAll(/\buses:\s*(\S+)/g)].map(([, uses]) => uses ?? ''),
  );
  assert.ok(used.length > 0);
  assert.deepEqual(
    used.filter((uses) => !/^(\.\/.+|[\w.-]+\/[\w./-]+@[0-9a-f]{40})$/.test(uses)),
    [],
  );
  const { dependencies } = JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8'));
  assert.match(dependencies['@anthropic-ai/claude-agent-sdk'], /^\d+\.\d+\.\d+$/);
});

/** Runs the step's script as GitHub does, against a `gh` that logs its arguments and fails with `failure` if given. */
function removeLabel(context: TestContext, failure = '') {
  const directory = mkdtempSync(join(tmpdir(), 'label-step-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'step.sh'), labelStep.run);
  writeFileSync(join(directory, 'failure'), failure);
  writeFileSync(
    join(directory, 'gh'),
    `#!/usr/bin/env bash
cd "${directory}"
echo "$*" >> calls
if [ -s failure ]; then cat failure >&2; exit 1; fi
`,
  );
  chmodSync(join(directory, 'gh'), 0o755);
  const { status, stdout, stderr } = spawnSync('bash', ['-e', join(directory, 'step.sh')], {
    env: { PATH: `${directory}${delimiter}${process.env.PATH}`, GITHUB_REPOSITORY: 'o/r', PR_NUMBER: '7' },
    encoding: 'utf8',
  });
  return { status, output: stdout + stderr, calls: readFileSync(join(directory, 'calls'), 'utf8') };
}

test('the label comes off after every run that it forced, even a failed or cancelled one', (context) => {
  assert.equal(labelStep.if, "always() && contains(github.event.pull_request.labels.*.name, 're-review')");
  const { status, output, calls } = removeLabel(context);
  assert.equal(status, 0, output);
  assert.equal(calls, 'api --method DELETE repos/o/r/issues/7/labels/re-review --silent\n');
});

test('a label that is already gone is fine', (context) => {
  const { status, output } = removeLabel(context, 'gh: Label does not exist (HTTP 404)');
  assert.equal(status, 0, output);
});

test('any other failure to remove the label fails the step and shows why', (context) => {
  for (const failure of ['gh: Resource not accessible by integration (HTTP 403)', 'gh: Server Error (HTTP 500)']) {
    const { status, output } = removeLabel(context, failure);
    assert.notEqual(status, 0);
    assert.ok(output.includes(failure), output);
  }
});
