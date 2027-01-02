import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

import { readYaml, repository } from '../claude-review/src/fixtures.ts';
import type { Files, Repository } from '../claude-review/src/fixtures.ts';

const workflow = readYaml('../../.github/workflows/gradle-ci.yml');
const { gradle, plan, shard } = workflow.jobs;
const steps: readonly any[] = gradle.steps;
const checkout = steps.find(({ uses }) => uses?.startsWith('actions/checkout@'));
const decideStep = steps.find(({ id }) => id === 'decide');
const markerStep = steps.find(({ id }) => id === 'marker');
const verifyStep = steps.find(({ name }) => name === 'Fail unless every shard passed');
const gradlewStep = steps.find(({ run }) => run?.includes('./gradlew'));
const stepUsing = (action: string): any => steps.find(({ uses }) => uses?.startsWith(`${action}@`));

type Inputs = Record<string, string | number | boolean>;

interface Context {
  readonly github: any;
  readonly inputs: Inputs;
  readonly steps?: any;
  readonly runner?: any;
  readonly needs?: any;
  readonly matrix?: any;
  readonly cancelled?: boolean;
}

/** These operators mean the same in JavaScript, except that GitHub's `==` ignores case. */
function evaluate(expression: string, context: Context): unknown {
  const at = (path: string): unknown => path.split('.').reduce((value: any, key) => value?.[key], context) ?? null;
  const script = expression.replaceAll(/\b(github|inputs|runner|steps|needs|matrix)(\.[\w-]+)+/g, (path) => `at('${path}')`);
  return new Function('at', 'inputs', 'toJSON', 'format', 'cancelled', 'always', `return ${script}`)(
    at,
    context.inputs,
    JSON.stringify,
    (template: string, value: unknown) => template.replace('{0}', String(value)),
    () => context.cancelled === true,
    () => true,
  );
}

function render(template: unknown, context: Context): string {
  return String(template).replaceAll(/\$\{\{(.*?)\}\}/gs, (_, expression: string) =>
    String(evaluate(expression.trim(), context) ?? ''),
  );
}

function renderAll(templates: Record<string, unknown> = {}, context: Context): Record<string, string> {
  return Object.fromEntries(Object.entries(templates).map(([name, value]) => [name, render(value, context)]));
}

function inputsWith(inputs: Inputs = {}): Inputs {
  const defaults = Object.entries<any>(workflow.on.workflow_call.inputs).map(([name, input]) => [name, input.default]);
  return { ...Object.fromEntries(defaults), 'java-version': '21', ...inputs };
}

function pull(action = 'synchronize', { draft = false, number = 7 } = {}): any {
  const event = { action, pull_request: { draft, number } };
  return { event_name: 'pull_request', workflow: 'CI', ref: `refs/pull/${number}/merge`, event };
}

function push(before = '', { ref = 'refs/heads/main', sha = '' } = {}): any {
  return { event_name: 'push', workflow: 'CI', ref, sha, event: { before } };
}

function temporaryDirectory(context: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'gradle-ci-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** Runs the step's script as GitHub does, with the `env` that its expressions give. */
function runStep(testContext: TestContext, step: any, context: Context, cwd = tmpdir()) {
  const directory = temporaryDirectory(testContext);
  const output = join(directory, 'output');
  writeFileSync(output, '');
  writeFileSync(join(directory, 'step.sh'), step.run);
  const { status, stdout, stderr } = spawnSync('bash', ['-e', join(directory, 'step.sh')], {
    cwd,
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, ...renderAll(step.env, context) },
    encoding: 'utf8',
  });
  return { status, stdout, log: stdout + stderr, output: readFileSync(output, 'utf8') };
}

const BASE: Files = {
  'src/App.java': 'final class App {\n  int one = 1;\n  int two = 2;\n}\n',
  'README.md': 'Read me\n',
  'notes/plan.txt': 'Plan\n',
};
const CODE: Files = { 'src/App.java': 'final class App {}\n' };
const DOCS: Files = { 'README.md': 'Read me again\n' };

interface Decision {
  readonly step?: any;
  readonly matrix?: any;
  readonly github: any;
  readonly inputs?: Inputs;
  readonly markerFound?: string;
}

/** Decides in a clone as deep as the workflow's checkout. */
function decide(context: TestContext, source: string, { step = decideStep, matrix, github, inputs, markerFound = '' }: Decision) {
  const clone = temporaryDirectory(context);
  const depth = String(checkout.with['fetch-depth'] ?? 1);
  execFileSync('git', ['clone', '--quiet', '--depth', depth, pathToFileURL(source).href, clone]);
  const previous = { outputs: { 'cache-hit': markerFound } };
  return runStep(context, step, { github, inputs: inputsWith(inputs), steps: { previous }, matrix }, clone);
}

function assertDecision(result: ReturnType<typeof decide>, run: boolean): void {
  assert.equal(result.status, 0, result.log);
  assert.equal(result.output, `run=${run}\n`, result.log);
  assert.match(result.stdout, run ? /^Running Gradle: .+\n$/ : /^Skipping Gradle: .+\n$/);
}

/** Leaves main at the merge of a pull request with these commits, as GitHub does for `pull_request`. */
function mergePull({ git, commit }: Repository, commits: readonly Files[], movedBase: Files = {}): void {
  commit(BASE);
  git('switch', '--quiet', '--create', 'pull');
  commits.forEach(commit);
  git('switch', '--quiet', 'main');
  commit(movedBase);
  git('merge', '--quiet', '--no-ff', '--no-edit', 'pull');
}

const ALL_DOCS: Files = { ...DOCS, 'app/README.md': '', 'docs/a.md': '', 'docs/b/c.md': '', LICENSE: '' };
const PLAN: Files = { 'notes/plan.txt': '' };
const NOTES = { 'docs-paths': 'notes/**' };
const PULLS: readonly (readonly [name: string, commits: readonly Files[], run: boolean, inputs?: Inputs])[] = [
  ['code', [CODE], true],
  ['every default docs path', [ALL_DOCS], false],
  ['docs in another case', [{ 'Changes.MD': '', 'app/readme.md': '', 'Docs/A.md': '', license: '' }], false],
  ['code in a directory named like a docs file', [{ 'license/src/App.java': '' }], true],
  ['code in a directory that a docs glob matches', [{ 'guide.md/App.java': '' }], true],
  ['Markdown outside the docs paths', [{ 'src/template.md': '' }], true],
  ['another file in docs/', [{ 'docs/Example.java': '' }], true],
  ['docs and code', [{ ...DOCS, ...CODE }], true],
  ['code, then docs', [CODE, DOCS], true],
  ['docs, then code', [DOCS, CODE], true],
  ['code, then its revert and docs', [CODE, { ...BASE, ...DOCS }], false],
  ['code renamed to docs', [{ 'src/App.java': null, 'docs/App.md': BASE['src/App.java'] ?? '' }], true],
  ['docs renamed to code', [{ 'README.md': null, 'src/readme.txt': BASE['README.md'] ?? '' }], true],
  ['no change', [{}], false],
  ['custom docs', [PLAN], false, NOTES],
  ['one custom docs file', [PLAN], false, { 'docs-paths': 'Notes/plan.txt' }],
  ['a file in a directory given without a glob', [PLAN], true, { 'docs-paths': 'notes' }],
  ['a file in a directory given with a slash', [PLAN], true, { 'docs-paths': 'notes/' }],
  ['default docs when others are set', [DOCS], true, NOTES],
  ['docs paths with blank lines and indents', [PLAN], false, { 'docs-paths': '\n  notes/**  \n\n' }],
  ['docs without docs paths', [DOCS], true, { 'docs-paths': '' }],
  ['no change without docs paths', [{}], false, { 'docs-paths': '' }],
];

for (const [name, commits, run, inputs] of PULLS) {
  test(`a pull request with ${name} ${run ? 'runs' : 'skips'} Gradle`, (context) => {
    const repo = repository(context);
    mergePull(repo, commits);
    assertDecision(decide(context, repo.directory, { github: pull(), inputs }), run);
  });
}

test('code that only the base gained does not make a docs pull request run Gradle', (context) => {
  const repo = repository(context);
  mergePull(repo, [DOCS], CODE);
  assertDecision(decide(context, repo.directory, { github: pull() }), false);
});

test('a new submodule commit runs Gradle, even if the repository tells git to ignore it', (context) => {
  const { directory, git, commit } = repository(context);
  const pointTo = (sha: string): string => git('update-index', '--add', '--cacheinfo', `160000,${sha},library`);
  const settings = '[submodule "library"]\n\tpath = library\n\turl = ./library\n\tignore = all\n';
  const first = commit({ '.gitmodules': settings });
  pointTo(first);
  git('commit', '--quiet', '--message', 'Add');
  git('switch', '--quiet', '--create', 'pull');
  pointTo(git('rev-parse', 'HEAD'));
  git('commit', '--quiet', '--message', 'Move');
  git('switch', '--quiet', 'main');
  git('merge', '--quiet', '--no-ff', '--no-edit', 'pull');
  assertDecision(decide(context, directory, { github: pull() }), true);
});

test('a comparison that git cannot make runs Gradle', (context) => {
  const { directory, commit } = repository(context);
  commit(DOCS);
  assertDecision(decide(context, directory, { github: pull() }), true);
});

const ZERO = '0'.repeat(40);
const PUSHES: readonly {
  readonly name: string;
  readonly commits: readonly Files[];
  readonly markerFound: string;
  readonly run: boolean;
  readonly before?: string;
}[] = [
  { name: 'docs on a passed commit', commits: [DOCS], markerFound: 'true', run: false },
  { name: 'docs on a commit without a marker', commits: [DOCS], markerFound: '', run: true },
  { name: 'docs on a commit with only a similar marker', commits: [DOCS], markerFound: 'false', run: true },
  { name: 'code on a passed commit', commits: [CODE], markerFound: 'true', run: true },
  { name: 'code and docs commits at once', commits: [CODE, DOCS], markerFound: 'true', run: true },
  { name: 'docs to a new branch', commits: [DOCS], markerFound: 'true', run: true, before: ZERO },
  { name: 'the first commit', commits: [], markerFound: '', run: true, before: ZERO },
];

for (const { name, commits, markerFound, run, before } of PUSHES) {
  test(`a push of ${name} ${run ? 'runs' : 'skips'} Gradle`, (context) => {
    const repo = repository(context);
    const passed = repo.commit(BASE);
    commits.forEach(repo.commit);
    assertDecision(decide(context, repo.directory, { github: push(before ?? passed), markerFound }), run);
  });
}

/** Events with an action of their own, which may be the same word as an edit of a pull request. */
const OTHER_EVENTS: readonly any[] = [
  ...['merge_group', 'schedule', 'workflow_dispatch'].map((name) => ({ ...push(), event_name: name, event: {} })),
  { ...push('', { ref: 'refs/tags/v1' }), event_name: 'release', event: { action: 'edited' } },
  ...['submitted', 'edited'].map((action) => ({ ...pull(action), event_name: 'pull_request_review' })),
];

test('an edit skips Gradle even for code, and any other event runs it even for docs', (context) => {
  const [code, docs] = [CODE, DOCS].map((change) => {
    const repo = repository(context);
    mergePull(repo, [change]);
    return repo.directory;
  });
  assertDecision(decide(context, code ?? '', { github: pull('edited') }), false);
  for (const github of OTHER_EVENTS) {
    assertDecision(decide(context, docs ?? '', { github }), true);
  }
});

test('pull_request_target fails, whatever the action', (context) => {
  const repo = repository(context);
  mergePull(repo, [DOCS]);
  for (const action of ['synchronize', 'edited']) {
    const github = { ...pull(action), event_name: 'pull_request_target' };
    const { status, output, stdout } = decide(context, repo.directory, { github });
    assert.deepEqual([status, output], [1, '']);
    assert.match(stdout, /^::error::/);
  }
});

const LABELS = new Map([
  [decideStep, 'decide'],
  [gradlewStep, 'gradlew'],
]);
const JAVA_AND_GRADLE = ['actions/setup-java', 'gradle/actions/setup-gradle', 'gradlew'];
const FIND_MARKER = ['script', 'actions/cache/restore'];
const SAVE_MARKER = ['script', 'actions/cache/save'];

test('a skip runs neither Java, Gradle nor its setup, and only a push looks for a marker and leaves one', () => {
  const stepsRun = (github: any, run: boolean): readonly string[] => {
    const outputs = { decide: { outputs: { run: String(run) } } };
    return steps
      .filter((step) => step.if === undefined || evaluate(step.if, { github, inputs: inputsWith(), steps: outputs }))
      .map((step) => step.uses?.split('@')[0] ?? LABELS.get(step) ?? 'script');
  };
  assert.deepEqual(stepsRun(pull(), true), ['actions/checkout', 'decide', ...JAVA_AND_GRADLE]);
  assert.deepEqual(stepsRun(pull(), false), ['actions/checkout', 'decide']);
  const start = ['actions/checkout', ...FIND_MARKER, 'decide'];
  assert.deepEqual(stepsRun(push(), true), [...start, ...JAVA_AND_GRADLE, ...SAVE_MARKER]);
  assert.deepEqual(stepsRun(push(), false), [...start, ...SAVE_MARKER]);
});

test('a failure stops the job before the marker, because no step hides it or runs after it', () => {
  for (const holder of [gradle, ...steps]) {
    assert.equal(holder['continue-on-error'], undefined);
    if (holder !== gradle && holder !== steps[0] && holder !== verifyStep) {
      assert.doesNotMatch(String(holder.if), /\b(always|failure|cancelled)\(/);
    }
  }
});

test('a push finds the marker of the commit before it, unless the workflow or an input differs', (context) => {
  const [restore, save] = [stepUsing('actions/cache/restore'), stepUsing('actions/cache/save')];
  const cacheOf = (step: any, github: any, inputs?: Inputs) => {
    const { status, output, log } = runStep(context, markerStep, { github, inputs: inputsWith(inputs) });
    assert.equal(status, 0, log);
    const prefix = /^prefix=(.+)\n$/.exec(output)?.[1];
    const marker = { outputs: { prefix } };
    const runner = { temp: '/temp' };
    return renderAll(step.with, { github, inputs: inputsWith(inputs), steps: { marker }, runner });
  };
  const [first, second] = ['1'.repeat(40), '2'.repeat(40)];
  const saved = cacheOf(save, push(ZERO, { sha: first }));
  const found = cacheOf(restore, push(first, { sha: second }));
  assert.deepEqual(found, { ...saved, 'lookup-only': 'true' });
  assert.match(saved.key ?? '', /^[\w-]{41,200}$/);
  for (const other of [
    cacheOf(restore, push(second)),
    cacheOf(restore, { ...push(first), workflow: 'Nightly' }),
    cacheOf(restore, push(first), { task: 'build' }),
    cacheOf(restore, push(first), { 'docs-paths': '**' }),
  ]) {
    assert.notEqual(other.key, saved.key);
  }
});

test('the marker that is saved is a file that the step before writes', (context) => {
  const save = stepUsing('actions/cache/save');
  const temp = temporaryDirectory(context);
  const write = steps[steps.indexOf(save) - 1];
  const { status, log } = runStep(context, { ...write, env: { RUNNER_TEMP: temp } }, { github: push(), inputs: {} });
  assert.equal(status, 0, log);
  assert.ok(existsSync(render(save.with.path, { github: push(), inputs: {}, runner: { temp } })));
});

test('only a newer run for the same pull request or ref cancels a run, and an edit never does', () => {
  const groupOf = (github: any, inputs?: Inputs): string =>
    render(gradle.concurrency.group, { github, inputs: inputsWith(inputs) });
  const group = groupOf(pull());
  assert.equal(gradle.concurrency['cancel-in-progress'], true);
  assert.match(group, /^gradle-ci-/, 'a caller may have a group that starts with its own name');
  for (const same of [pull('opened'), pull('synchronize', { draft: true }), pull('ready_for_review')]) {
    assert.equal(groupOf(same), group);
  }
  assert.equal(groupOf(push('1')), groupOf(push('2')));
  for (const github of OTHER_EVENTS) {
    assert.equal(groupOf(github), groupOf({ ...github, event: { ...github.event, action: 'other' } }));
  }
  const groups = [
    group,
    groupOf(pull('synchronize', { number: 8 })),
    groupOf({ ...pull(), workflow: 'Nightly' }),
    groupOf(pull(), { 'check-name': 'other' }),
    groupOf(pull('edited')),
    groupOf(push()),
    groupOf(push('', { ref: 'refs/heads/other' })),
  ];
  assert.equal(new Set(groups).size, groups.length, groups.join('\n'));
});

const DRAFT = pull('synchronize', { draft: true });
const QUICK = { 'draft-task': 'compileJava' };
const NAMES: readonly (readonly [name: string, github: any, inputs: Inputs, expected: string])[] = [
  ['a ready pull request', pull(), {}, 'gradle check'],
  ['a ready pull request with a draft task', pull('ready_for_review'), QUICK, 'gradle check'],
  ['a draft', DRAFT, {}, 'gradle check'],
  ['a draft with a draft task', DRAFT, QUICK, 'gradle check (draft)'],
  ['an edit', pull('edited'), {}, 'gradle check (edited)'],
  ['an edit of a draft with a draft task', pull('edited', { draft: true }), QUICK, 'gradle check (edited)'],
  ['a push with a draft task', push(), QUICK, 'gradle check'],
  ...OTHER_EVENTS.map(
    (github) => [`${github.event_name} ${github.event.action ?? ''}`.trim(), github, {}, 'gradle check'] as const,
  ),
  ['another check name', DRAFT, { ...QUICK, 'check-name': 'unit tests' }, 'unit tests (draft)'],
];

for (const [name, github, inputs, expected] of NAMES) {
  test(`${name} reports as "${expected}", in the check and in the output`, () => {
    const context = { github, inputs: inputsWith(inputs) };
    assert.equal(render(gradle.name, context), expected);
    assert.equal(render(workflow.on.workflow_call.outputs['check-name'].value, context), expected);
  });
}

/** Runs the step in a project whose `gradlew` records its arguments and exits with `exit`. */
function runGradle(testContext: TestContext, github: any, inputs: Inputs, exit = 0, step = gradlewStep, matrix?: any) {
  const root = temporaryDirectory(testContext);
  const context = { github, inputs: inputsWith({ 'working-directory': 'app', ...inputs }), matrix };
  mkdirSync(join(root, 'app'));
  writeFileSync(join(root, 'app/gradlew'), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > arguments\nexit ${exit}\n`);
  chmodSync(join(root, 'app/gradlew'), 0o755);
  const cwd = join(root, render(gradlewStep['working-directory'], context));
  const result = runStep(testContext, step, context, cwd);
  const recorded = join(root, 'app/arguments');
  return { ...result, args: existsSync(recorded) ? readFileSync(recorded, 'utf8').trimEnd().split('\n') : undefined };
}

const TASKS: readonly (readonly [name: string, github: any, inputs: Inputs, expected: readonly string[]])[] = [
  ['the default task', pull(), {}, ['check']],
  ['several tasks and options', pull(), { task: 'clean  :app:build --info' }, ['clean', ':app:build', '--info']],
  ['tasks on several lines', pull(), { task: 'clean\nbuild\n' }, ['clean', 'build']],
  ['a glob that matches a file', pull(), { task: 'test --tests *' }, ['test', '--tests', '*']],
  ['the draft task on a draft', DRAFT, QUICK, ['compileJava']],
  ['the full task on a draft without a draft task', DRAFT, {}, ['check']],
  ['the full task once ready', pull('ready_for_review'), QUICK, ['check']],
  ['the full task on a push', push(), QUICK, ['check']],
];

for (const [name, github, inputs, expected] of TASKS) {
  test(`Gradle gets ${name}`, (context) => {
    const { status, log, args } = runGradle(context, github, inputs);
    assert.equal(status, 0, log);
    assert.deepEqual(args, ['--build-cache', ...expected]);
  });
}

test('the step fails if Gradle fails, or if there is no task to run', (context) => {
  assert.notEqual(runGradle(context, pull(), {}, 1).status, 0);
  for (const [github, inputs] of [
    [pull(), { task: ' \n' }],
    [DRAFT, { 'draft-task': ' ' }],
  ] as const) {
    const { status, args } = runGradle(context, github, inputs);
    assert.deepEqual([status, args], [1, undefined]);
  }
});

test('the job may only read contents, and the checkout keeps no token', () => {
  assert.deepEqual(Object.keys(workflow.jobs), ['pick-runner', 'gradle', 'plan', 'shard']);
  assert.deepEqual(
    [workflow.permissions, workflow.jobs['pick-runner'].permissions, plan.permissions],
    [{}, { contents: 'read' }, {}],
  );
  assert.deepEqual([shard.permissions, gradle.permissions], [{ contents: 'read' }, { contents: 'read' }]);
  assert.deepEqual(
    shard.steps.find(({ uses }: any) => uses?.startsWith('actions/checkout@')),
    checkout,
  );
  assert.equal(checkout.with['persist-credentials'], false);
});

test('the Java version, the cache provider and the timeout come from the caller', () => {
  const context = { github: pull(), inputs: inputsWith({ 'cache-provider': 'basic', 'timeout-minutes': 5 }) };
  assert.equal(render(stepUsing('actions/setup-java').with['java-version'], context), '21');
  assert.equal(render(stepUsing('gradle/actions/setup-gradle').with['cache-provider'], context), 'basic');
  assert.equal(render(gradle['timeout-minutes'], context), '5');
});

test('the default caller still runs Gradle on ubuntu-latest under the same check name', () => {
  const pick = workflow.jobs['pick-runner'];
  assert.equal(workflow.on.workflow_call.inputs['self-hosted'].default, false);
  assert.match(String(pick.if), /inputs\.self-hosted/);
  const skipped = {
    github: pull(),
    inputs: inputsWith(),
    needs: { 'pick-runner': { result: 'skipped', outputs: {} } },
  };
  assert.equal(render(gradle['runs-on'], skipped), 'ubuntu-latest');
  assert.equal(render(gradle.name, skipped), 'gradle check');
  assert.deepEqual(gradle.needs, ['pick-runner', 'shard']);
  const gradleIf = String(gradle.if).replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  assert.equal(evaluate(gradleIf, skipped), true);
  assert.equal(evaluate(gradleIf, { ...skipped, cancelled: true }), false);
  assert.equal(
    evaluate(gradleIf, { ...skipped, cancelled: true, needs: { 'pick-runner': { result: 'cancelled', outputs: {} } } }),
    true,
  );
  for (const result of ['failure', 'cancelled'] as const) {
    const context = { ...skipped, needs: { 'pick-runner': { result, outputs: {} } } };
    assert.equal(evaluate(gradleIf, context), true);
  }
  const fixture = readYaml('../../.github/workflows/gradle-ci-test.yml').jobs.fixture;
  assert.equal(fixture.with['self-hosted'], undefined);
  assert.equal(fixture.with['java-version'], '21');
  const groupOf = (result: string): string =>
    render(gradle.concurrency.group, { ...skipped, needs: { 'pick-runner': { result, outputs: {} } } });
  assert.equal(groupOf('skipped'), groupOf('failure'));
  assert.equal(groupOf('success'), groupOf('skipped'));
  assert.notEqual(groupOf('cancelled'), groupOf('skipped'));
  const failStep = steps[0];
  assert.equal(failStep.if, "always() && needs.pick-runner.result == 'cancelled'");
  assert.equal(evaluate(failStep.if, skipped), false);
  assert.equal(evaluate(failStep.if, { ...skipped, needs: { 'pick-runner': { result: 'cancelled', outputs: {} } } }), true);
});

test('a failed pick still lets Gradle run on the hosted runner, and the warn step says so', () => {
  const pick = workflow.jobs['pick-runner'];
  assert.equal(pick['continue-on-error'], true);
  const warn = steps.find(({ name }) => name === 'Warn if the pick left no label');
  const optedIn = { github: pull(), inputs: inputsWith({ 'self-hosted': true }) };
  assert.equal(
    evaluate(warn.if, { ...optedIn, needs: { 'pick-runner': { result: 'failure', outputs: { label: '' } } } }),
    true,
  );
  assert.equal(
    evaluate(warn.if, {
      ...optedIn,
      needs: { 'pick-runner': { result: 'success', outputs: { label: 'self-hosted' } } },
    }),
    false,
  );
  assert.equal(
    evaluate(warn.if, { ...optedIn, needs: { 'pick-runner': { result: 'skipped', outputs: { label: '' } } } }),
    false,
  );
});

test('the job that keeps the required name passes only if the called workflow did', (context) => {
  const { 'fixture-check': job } = readYaml('../../.github/workflows/gradle-ci-test.yml').jobs;
  assert.deepEqual([job.name, job.needs, job.if], ['${{ needs.fixture.outputs.check-name }}', 'fixture', 'always()']);
  const [step] = job.steps;
  assert.deepEqual(step.env, { RESULT: '${{ needs.fixture.result }}' });
  for (const result of ['success', 'failure', 'cancelled', 'skipped', '']) {
    const { status } = runStep(context, { ...step, env: { RESULT: result } }, { github: pull(), inputs: {} });
    assert.equal(status === 0, result === 'success', result);
  }
});

const THREE: Inputs = { 'test-shards': 3 };
const condition = (job: any): string => String(job.if).replace(/^\$\{\{\s*|\s*\}\}$/g, '');
const inShard = (step: any): any => ({ ...step, env: { ...step.env, ...shard.env } });
const planStep = plan?.steps[0];

test('test-shards is an optional number with the default 1', () => {
  assert.deepEqual(workflow.on.workflow_call.inputs['test-shards'], { type: 'number', default: 1 });
});

test('one shard, by default or on request, skips the plan and the shards', () => {
  for (const inputs of [{}, { 'test-shards': 1 }] as readonly Inputs[]) {
    const context = { github: pull(), inputs: inputsWith(inputs), needs: { plan: { result: 'skipped' } } };
    assert.equal(evaluate(condition(plan), context), false);
    assert.equal(evaluate(condition(shard), context), false);
    assert.equal(evaluate(verifyStep.if, { ...context, needs: { shard: { result: 'skipped' } } }), false);
  }
});

const COUNTS: readonly (readonly [name: string, value: number, last: number])[] = [
  ['two shards, the fewest that split', 2, 2],
  ['three shards', 3, 3],
  ['256 shards, the most that a matrix can have', 256, 256],
];

for (const [name, value, last] of COUNTS) {
  test(name, (context) => {
    const inputs = inputsWith({ 'test-shards': value });
    assert.equal(evaluate(condition(plan), { github: pull(), inputs }), true);
    const { status, output, log } = runStep(context, planStep, { github: pull(), inputs });
    assert.equal(status, 0, log);
    const shards = JSON.parse(/^shards=(.+)\n$/.exec(output)?.[1] ?? '');
    assert.deepEqual(shards, Array.from({ length: last }, (_, index) => index + 1));
  });
}

const BAD_COUNTS: readonly (readonly [name: string, value: string | number])[] = [
  ['test-shards that is empty', ''],
  ['test-shards of 0', 0],
  ['test-shards below 0', -1],
  ['test-shards with a fraction', 2.5],
  ['test-shards that is a word', 'three'],
  ['test-shards with a leading zero', '03'],
  ['test-shards with a space', ' 3'],
  ['test-shards on two lines', '3\n4'],
  ['test-shards with an exponent', '1E+21'],
  ['test-shards over 256', 257],
];

for (const [name, value] of BAD_COUNTS) {
  test(name, (context) => {
    const inputs = inputsWith({ 'test-shards': value });
    const { status, output, stdout } = runStep(context, planStep, { github: pull(), inputs });
    assert.deepEqual([status, output], [1, '']);
    assert.match(stdout, /^::error::test-shards must be a whole number from 1 to 256, not '/);
    const needs = { plan: { result: 'failure' }, 'pick-runner': { result: 'skipped' }, shard: { result: 'skipped' } };
    assert.equal(evaluate(condition(shard), { github: pull(), inputs, needs }), false);
    assert.equal(evaluate(condition(gradle), { github: pull(), inputs, needs }), true);
    assert.equal(evaluate(verifyStep.if, { github: pull(), inputs, needs }), true);
  });
}

test('three shards run as three named jobs with a share each, and one job keeps the required name', (context) => {
  const inputs = inputsWith(THREE);
  const { output } = runStep(context, planStep, { github: pull(), inputs });
  const needs = { plan: { result: 'success', outputs: { shards: output.trim().replace('shards=', '') } } };
  assert.equal(shard.strategy['fail-fast'], false);
  assert.equal(evaluate(condition(shard), { github: pull(), inputs, needs }), true);
  assert.equal(shard.strategy.matrix.shard, '${{ fromJSON(needs.plan.outputs.shards) }}');
  const indexes: readonly number[] = JSON.parse(needs.plan.outputs.shards);
  const step = inShard(shard.steps.find(({ run }: any) => run === gradlewStep.run));
  const jobs = indexes.map((index) => {
    const matrix = { shard: index };
    const { args } = runGradle(context, pull(), THREE, 0, step, matrix);
    return [render(shard.name, { github: pull(), inputs, matrix }), args];
  });
  assert.deepEqual(jobs, [
    ['shard 1/3', ['--build-cache', '-PtestShard=1/3', 'check']],
    ['shard 2/3', ['--build-cache', '-PtestShard=2/3', 'check']],
    ['shard 3/3', ['--build-cache', '-PtestShard=3/3', 'check']],
  ]);
  assert.equal(render(gradle.name, { github: pull(), inputs }), 'gradle check');
  assert.equal(gradle.strategy, undefined);
  assert.equal(runGradle(context, pull(), THREE, 1, step, { shard: 1 }).status, 1);
});

test('a shard decides like the single job, and the job with the required name leaves Gradle to the shards', (context) => {
  const [code, docs] = [CODE, DOCS].map((change) => {
    const repo = repository(context);
    mergePull(repo, [change]);
    return repo.directory;
  });
  const sharded = { github: pull(), inputs: THREE };
  const inFirst = { ...sharded, step: inShard(shard.steps.find(({ id }: any) => id === 'decide')), matrix: { shard: 1 } };
  assertDecision(decide(context, code ?? '', inFirst), true);
  assertDecision(decide(context, docs ?? '', inFirst), false);
  assertDecision(decide(context, code ?? '', sharded), false);
});

const RESULTS: readonly (readonly [name: string, result: string | undefined, fails: boolean])[] = [
  ['shards that all pass let the required check pass', 'success', false],
  ['a failing shard fails the required check', 'failure', true],
  ['a cancelled shard fails the required check', 'cancelled', true],
  ['skipped shards fail the required check', 'skipped', true],
  ['a missing result of the shards fails the required check', undefined, true],
];

for (const [name, result, fails] of RESULTS) {
  test(name, (context) => {
    const needs = { 'pick-runner': { result: 'skipped' }, shard: { result } };
    for (const cancelled of [false, true]) {
      const sharded = { github: pull(), inputs: inputsWith(THREE), needs, cancelled };
      assert.equal(evaluate(condition(gradle), sharded), true);
      assert.equal(evaluate(verifyStep.if, sharded), fails);
    }
    const { status, stdout } = runStep(context, verifyStep, { github: pull(), inputs: inputsWith(THREE), needs });
    assert.equal(status, 1);
    assert.match(stdout, /^::error::/);
  });
}

test('a failing shard does not hide the warning that the pick left no label', () => {
  const warn = steps.findIndex(({ name }) => name === 'Warn if the pick left no label');
  assert.ok(warn >= 0 && warn < steps.indexOf(verifyStep));
  const needs = { 'pick-runner': { result: 'failure', outputs: { label: '' } }, shard: { result: 'failure' } };
  const inputs = inputsWith({ ...THREE, 'self-hosted': true });
  assert.equal(evaluate(steps[warn].if, { github: pull(), inputs, needs }), true);
});

test('no shard starts after a cancelled pick, or in a cancelled run', () => {
  const inputs = inputsWith(THREE);
  const starts = (pick: string, cancelled = false): unknown => {
    const needs = { plan: { result: 'success' }, 'pick-runner': { result: pick } };
    return evaluate(condition(shard), { github: pull(), inputs, needs, cancelled });
  };
  assert.deepEqual(['skipped', 'success', 'failure', 'cancelled'].map((pick) => starts(pick)), [true, true, true, false]);
  assert.equal(starts('success', true), false);
});

test('a shard that fails does not hide it, and only the job with the required name marks a commit as passed', () => {
  for (const holder of [shard, ...shard.steps]) {
    assert.equal(holder['continue-on-error'], undefined);
    assert.ok(holder === shard || !/\b(always|failure|cancelled)\(/.test(String(holder.if)));
  }
  assert.ok(!shard.steps.some(({ uses }: any) => uses?.startsWith('actions/cache/')));
});

test('a docs push skips Gradle in every shard if the plan found the marker, whatever runner the shards use', (context) => {
  const repo = repository(context);
  const before = repo.commit(BASE);
  repo.commit(DOCS);
  assert.deepEqual(plan.steps.slice(1), [markerStep, stepUsing('actions/cache/restore')]);
  assert.equal(plan['runs-on'], 'ubuntu-latest');
  assert.equal(render(gradle['runs-on'], { github: push(), inputs: inputsWith(THREE), needs: {} }), plan['runs-on']);
  const [relay, step] = ['previous', 'decide'].map((name) => shard.steps.find(({ id }: any) => id === name));
  for (const found of ['true', 'false', '']) {
    const steps = { previous: { outputs: { 'cache-hit': found } } };
    const passed = render(plan.outputs['before-passed'], { github: push(), inputs: inputsWith(THREE), steps });
    const needs = { plan: { outputs: { 'before-passed': passed } } };
    const { output } = runStep(context, relay, { github: push(before), inputs: inputsWith(THREE), needs });
    const markerFound = output.trim().replace('cache-hit=', '');
    const sharded = { github: push(before), inputs: THREE, step: inShard(step), markerFound, matrix: { shard: 2 } };
    assertDecision(decide(context, repo.directory, sharded), found !== 'true');
  }
});

test('a newer run cancels the same shard, and never another shard or the required check', () => {
  const groupOf = (job: any, github: any, count: number, index?: number): string =>
    render(job.concurrency.group, {
      github: { run_id: 1, ...github },
      inputs: inputsWith({ 'test-shards': count }),
      matrix: { shard: index },
    });
  for (const job of [plan, shard]) {
    assert.equal(job.concurrency['cancel-in-progress'], true);
    assert.equal(groupOf(job, pull('opened'), 3, 1), groupOf(job, { ...pull(), run_id: 2 }, 2, 1));
    const others = [pull('edited'), pull('opened', { number: 8 }), { ...pull(), workflow: 'Nightly' }, push()];
    const groups = [pull(), ...others].map((github) => groupOf(job, github, 3, 1));
    assert.equal(new Set(groups).size, groups.length, groups.join('\n'));
  }
  const groups = [
    ...[1, 2, 3].map((index) => groupOf(shard, pull(), 3, index)),
    groupOf(plan, pull(), 3),
    groupOf(gradle, pull(), 1),
    groupOf(gradle, pull(), 3),
    groupOf(gradle, { ...pull(), run_id: 2 }, 3),
  ];
  assert.equal(new Set(groups).size, groups.length, groups.join('\n'));
});

test('only the first shard on the default branch writes the Gradle cache, and the single job keeps the default', () => {
  const setup = shard.steps.find(({ uses }: any) => uses === stepUsing('gradle/actions/setup-gradle').uses);
  const readOnly = (ref_name: string, index: number, repository?: any): string => {
    const event = { repository: repository === undefined ? { default_branch: 'main' } : repository };
    return renderAll(setup.with, {
      github: { ref_name, event },
      inputs: inputsWith(THREE),
      matrix: { shard: index },
    })['cache-read-only'] ?? '';
  };
  assert.deepEqual([1, 2, 3].map((index) => readOnly('main', index)), ['false', 'true', 'true']);
  assert.deepEqual([1, 2, 3].map((index) => readOnly('7/merge', index)), ['true', 'true', 'true']);
  assert.deepEqual([1, 2].map((index) => readOnly('main', index, null)), ['false', 'true'], 'a schedule has no repository');
  assert.equal(setup.with['cache-provider'], stepUsing('gradle/actions/setup-gradle').with['cache-provider']);
  assert.equal(stepUsing('gradle/actions/setup-gradle').with['cache-read-only'], undefined);
});

test('every shard gets the picked runner and the whole timeout, and the job with the required name a hosted runner', () => {
  const needs = { 'pick-runner': { result: 'success', outputs: { label: 'self-hosted' } } };
  const sharded = { github: pull(), inputs: inputsWith({ ...THREE, 'timeout-minutes': 5 }), needs };
  assert.equal(render(shard['runs-on'], sharded), 'self-hosted');
  assert.equal(render(shard['runs-on'], { ...sharded, needs: {} }), 'ubuntu-latest');
  assert.equal(render(shard['timeout-minutes'], sharded), '5');
  assert.equal(render(gradle['runs-on'], sharded), 'ubuntu-latest');
  assert.equal(render(gradle['runs-on'], { ...sharded, inputs: inputsWith() }), 'self-hosted');
});
