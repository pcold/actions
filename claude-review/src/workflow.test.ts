import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { readYaml } from './fixtures.ts';

const GITHUB_DIRECTORY = join(import.meta.dirname, '../../.github');
const action = readYaml('../action.yml');
const workflow = readYaml('../../.github/workflows/claude-review.yml');
const { review, 'head-review': gate, 'resolve-threads': resolver } = workflow.jobs;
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

test('the checks that callers may require keep their fixed names', () => {
  const names = Object.entries<any>(workflow.jobs).map(([id, { name, strategy }]) => [id, name, strategy]);
  assert.deepEqual(names, [
    ['review', 'Claude review', undefined],
    ['head-review', 'Review at head', undefined],
    ['resolve-threads', 'Resolve stale threads', undefined],
  ]);
});

test('only the resolver may write contents, and only the review may mint an identity token', () => {
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(review.permissions, { contents: 'read', 'pull-requests': 'write', 'id-token': 'write' });
  assert.deepEqual(gate.permissions, { contents: 'read', 'pull-requests': 'read' });
  assert.deepEqual(resolver.permissions, { contents: 'write', 'pull-requests': 'write' });
});

test('the gate judges every event after its review, and the resolver runs only after a review that succeeded', () => {
  assert.deepEqual([gate.needs, gate.if], ['review', 'always()']);
  assert.deepEqual([resolver.needs, resolver.if], ['review', undefined]);
  // A skipped job may still enter its group, and cancel a run that matters.
  assert.deepEqual([gate.concurrency, resolver.concurrency], [undefined, undefined]);
});

const PULL = '${{ github.event.pull_request.head.sha }}';
const OWN = '${{ job.workflow_sha }}';

function checkoutsOf(job: any): readonly any[] {
  return job.steps.filter(({ uses }: any) => uses?.startsWith('actions/checkout@')).map((step: any) => step.with);
}

test('the resolver checks out the action alone, and the gate the pull request beside it', () => {
  assert.deepEqual(
    checkoutsOf(resolver).map(({ ref }) => ref),
    [OWN],
  );
  const [pull, own, ...more] = checkoutsOf(gate);
  assert.deepEqual(more, []);
  assert.deepEqual([pull.ref, pull['fetch-depth'], own.ref], [PULL, 0, OWN]);
  const step = gate.steps.at(-1);
  assert.equal(step['working-directory'], pull.path);
  assert.equal(step.run, `node "$GITHUB_WORKSPACE/${own.path}/claude-review/src/gate.ts"`);
  assert.equal(resolver.steps.at(-1).run, `node ${checkoutsOf(resolver)[0].path}/claude-review/src/resolve.ts`);
});

test('no checkout keeps a token', () => {
  for (const job of Object.values(workflow.jobs)) {
    for (const checkout of checkoutsOf(job)) {
      assert.equal(checkout['persist-credentials'], false);
    }
  }
});

test('the gate and the resolver install no package and use no other action', () => {
  for (const { steps } of [gate, resolver]) {
    const used = steps.flatMap(({ uses }: any) => (uses ? [uses.split('@')[0]] : []));
    assert.deepEqual([...new Set(used)], ['actions/checkout', 'actions/setup-node']);
    assert.equal(steps.filter(({ run }: any) => run).length, 1);
  }
});

test("the gate gets the caller's inputs", () => {
  assert.equal(gate.steps.at(-1).env.INPUTS, '${{ toJSON(inputs) }}');
});

test('the files with a standing finding reach the resolver from the review, through its environment', () => {
  const output = '${{ steps.review.outputs.standing-paths }}';
  assert.equal(action.outputs['standing-paths'].value, output);
  assert.match(action.runs.steps.find(({ id }: any) => id === 'review').run, /src\/main\.ts/);
  assert.equal(reviewStep.id, 'review');
  assert.equal(review.outputs['standing-paths'], output);
  assert.equal(resolver.steps.at(-1).env.STANDING_PATHS, '${{ needs.review.outputs.standing-paths }}');
});

interface Trigger {
  readonly action: string;
  readonly author?: string;
  readonly label?: string;
}

/** These operators mean the same in JavaScript, except that GitHub's `==` ignores case. */
function evaluate(expression: string, { action, author = 'someone', label }: Trigger): unknown {
  const event = { action, pull_request: { number: 7, user: { login: author } }, label: label && { name: label } };
  return new Function('github', `return ${expression}`)({ event, run_id: 42 });
}

const TRIGGERS: readonly (Trigger & { readonly reviewed: boolean })[] = [
  { action: 'opened', reviewed: true },
  { action: 'reopened', reviewed: true },
  { action: 'labeled', label: 're-review', reviewed: true },
  { action: 'labeled', label: 're-review', author: 'dependabot[bot]', reviewed: true },
  { action: 'labeled', label: 'bug', reviewed: false },
  { action: 'unlabeled', label: 're-review', reviewed: false },
  { action: 'synchronize', reviewed: false },
  { action: 'opened', author: 'dependabot[bot]', reviewed: false },
  { action: 'reopened', author: 'dependabot[bot]', reviewed: false },
];

test('opening, reopening or the label starts a review, which only another review of the PR cancels', () => {
  assert.equal(review.concurrency['cancel-in-progress'], true);
  for (const { reviewed, ...trigger } of TRIGGERS) {
    const name = JSON.stringify(trigger);
    assert.equal(evaluate(review.if, trigger), reviewed, name);
    const group = review.concurrency.group.replaceAll(/\$\{\{(.*?)\}\}/gs, (_: string, expression: string) =>
      String(evaluate(expression.trim(), trigger)),
    );
    assert.equal(group, reviewed ? 'claude-review-7-review' : 'claude-review-7-42', name);
  }
});

test("the review runs the action from the workflow's own commit, checked out after the PR", () => {
  const [pull, own, ...more] = steps.filter(({ uses }) => uses?.startsWith('actions/checkout@'));
  assert.deepEqual(more, []);
  assert.equal(pull.with.ref, '${{ github.event.pull_request.head.sha }}');
  assert.equal(pull.with['fetch-depth'], 0);
  assert.equal(pull.with.path, undefined);
  assert.equal(own.with.repository, '${{ job.workflow_repository }}');
  assert.equal(own.with.ref, '${{ job.workflow_sha }}');
  assert.equal(reviewStep.uses, `./${own.with.path}/claude-review`);
});

test('the workflow never names an API key', () => {
  assert.doesNotMatch(readFileSync(join(GITHUB_DIRECTORY, 'workflows/claude-review.yml'), 'utf8'), /ANTHROPIC_API_KEY/);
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

test('the label comes off after every run, even a failed or cancelled one', (context) => {
  assert.equal(labelStep.if, 'always()');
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
