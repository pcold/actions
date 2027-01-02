import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { readYaml } from '../claude-review/src/fixtures.ts';

const ROOT = join(import.meta.dirname, '..');
const SCRIPT = join(import.meta.dirname, 'pick-runner.sh');
const KEEP = join(import.meta.dirname, 'keep-runners.sh');
const realSleep = spawnSync('bash', ['-c', 'type -P sleep'], { encoding: 'utf8' }).stdout.trim();
const START_FILES = [
  SCRIPT,
  KEEP,
  join(ROOT, '.github/workflows/gradle-ci.yml'),
  join(ROOT, '.github/workflows/runner-keepalive.yml'),
];

interface Pick {
  readonly selfHosted?: string;
  readonly visibility?: string;
  readonly head?: string;
  readonly online?: boolean;
  readonly mayStart?: string;
  readonly spot?: boolean;
  readonly startOnline?: boolean;
  readonly refusals?: number;
  readonly refusal?: string;
  readonly others?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
}

const STOCKOUT =
  "ERROR: (gcloud.compute.instances.start) The zone 'example-zone' does not have enough resources available to fulfill the request.";
const STOCKOUT_CODE = 'ERROR: (gcloud.compute.instances.start) code: ZONE_RESOURCE_POOL_EXHAUSTED';
const QUOTA = "ERROR: (gcloud.compute.instances.start) Quota 'PREEMPTIBLE_CPUS' exceeded.";

function refuseStarts(directory: string, refusals: number, refusal: string): string {
  const refused = JSON.stringify(join(directory, 'refused'));
  return `
        touch ${refused}
        if (($(wc -l < ${refused}) < ${refusals})); then
          echo refused >> ${refused}
          printf '%s\\n' ${JSON.stringify(refusal)} >&2
          exit 1
        fi
`;
}

function writeSleep(directory: string, bin: string): void {
  writeMock(bin, 'sleep', `echo "$1" >> ${JSON.stringify(join(directory, 'sleep.log'))}\nexec ${realSleep} 0.05\n`);
}

function readIfPresent(path: string): string {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

function countStarts(gcloud: string, instance = 'runner-a'): number {
  return gcloud.split('\n').filter((line) => line.includes(`instances start ${instance} `)).length;
}

function temporaryDirectory(context: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'pick-runner-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeMock(directory: string, name: string, body: string): void {
  const path = join(directory, name);
  writeFileSync(path, `#!/usr/bin/env bash\n${body}`);
  chmodSync(path, 0o755);
}

function runnersJson(online: boolean, name = 'runner-a'): string {
  const status = online ? 'online' : 'offline';
  return JSON.stringify({
    runners: [{ name, status, labels: [{ name: 'self-hosted' }, { name: 'linux' }] }],
  });
}

function runPick(context: TestContext, pick: Pick = {}) {
  const directory = temporaryDirectory(context);
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  const started = join(directory, 'started');
  writeFileSync(started, '');
  writeMock(
    bin,
    'gh',
    `
      if [[ $* == *'/actions/runners'* ]]; then
        if [[ ${pick.startOnline === false ? 'false' : 'true'} == true && -s ${JSON.stringify(started)} || ${pick.online === true ? 'true' : 'false'} == true ]]; then
          printf '%s\\n' ${JSON.stringify(runnersJson(true))}
        else
          printf '%s\\n' ${JSON.stringify(runnersJson(false))}
        fi
        exit 0
      fi
      printf '%s\\n' '{"visibility":"${pick.visibility ?? 'private'}"}'
    `,
  );
  writeMock(
    bin,
    'gcloud',
    `
      printf '%s\\n' "$*" >> ${JSON.stringify(join(directory, 'gcloud.log'))}
${Object.entries(pick.others ?? {})
  .map(
    ([name, state]) => `
      if [[ $* == *'instances describe ${name} '* ]]; then
        ${state === 'TERMINATED' ? ':' : `echo up >> ${JSON.stringify(started)}`}
        printf '%s\\n' '{"status":"${state}","scheduling":{"provisioningModel":"SPOT"}}'
        exit 0
      fi
      if [[ $* == *'instances start ${name} '* ]]; then
        echo started >> ${JSON.stringify(started)}
        exit 0
      fi`,
  )
  .join('')}
      if [[ $* == *'instances describe'* && $* == *'--format=json'* ]]; then
        if [[ ${pick.spot === false ? 'true' : 'false'} == true ]]; then
          printf '%s\\n' '{"scheduling":{"provisioningModel":"STANDARD","preemptible":false}}'
        else
          printf '%s\\n' '{"scheduling":{"provisioningModel":"SPOT","preemptible":false}}'
        fi
        exit 0
      fi
      if [[ $* == *'instances describe'* ]]; then
        printf '%s\\n' 'TERMINATED'
        exit 0
      fi
      if [[ $* == *'instances start'* ]]; then
${refuseStarts(directory, pick.refusals ?? 0, pick.refusal ?? STOCKOUT)}
        echo started >> ${JSON.stringify(started)}
        exit 0
      fi
      if [[ $* == *'auth activate-service-account'* ]]; then
        exit 0
      fi
      echo "unexpected gcloud $*" >&2
      exit 1
    `,
  );
  writeSleep(directory, bin);
  const output = join(directory, 'output');
  const summary = join(directory, 'summary');
  writeFileSync(output, '');
  writeFileSync(summary, '');
  const { status, stdout, stderr } = spawnSync('bash', [SCRIPT], {
    cwd: directory,
    env: {
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_REPOSITORY: 'owner/repo',
      SELF_HOSTED: pick.selfHosted ?? 'false',
      SELF_HOSTED_LABEL: 'self-hosted',
      MAY_START: pick.mayStart ?? 'false',
      RUNNER_INSTANCES: ['runner-a', ...Object.keys(pick.others ?? {})].join('\n'),
      CLOUD_PROJECT: 'example-project',
      CLOUD_ZONE: 'example-zone',
      RUNNER_STATUS_TOKEN: 'token',
      CLOUD_CREDENTIALS: '{"type":"service_account"}',
      REPO_VISIBILITY: pick.visibility ?? 'private',
      HEAD_REPOSITORY: pick.head ?? 'owner/repo',
      WAIT_SECONDS: '0',
      WAIT_SLEEP: '0',
      ...pick.env,
    },
    encoding: 'utf8',
  });
  const written = readFileSync(output, 'utf8');
  const label = /^label=(.*)$/m.exec(written)?.[1];
  const reason = /^reason=(.*)$/m.exec(written)?.[1];
  let gcloud = '';
  try {
    gcloud = readFileSync(join(directory, 'gcloud.log'), 'utf8');
  } catch {
    gcloud = '';
  }
  return { status, log: stdout + stderr, label, reason, summary: readFileSync(summary, 'utf8'), gcloud, started, sleeps: readIfPresent(join(directory, 'sleep.log')) };
}

test('opting out goes hosted', (context) => {
  const result = runPick(context, { selfHosted: 'false', online: true });
  assert.equal(result.status, 0, result.log);
  assert.equal(result.label, 'ubuntu-latest');
  assert.match(result.reason ?? '', /self-hosted is off/);
});

test('opting in with a runner online goes self-hosted', (context) => {
  const result = runPick(context, { selfHosted: 'true', online: true });
  assert.equal(result.status, 0, result.log);
  assert.equal(result.label, 'self-hosted');
});

test('opting in with none online goes hosted', (context) => {
  const result = runPick(context, { selfHosted: 'true', online: false, mayStart: 'false' });
  assert.equal(result.status, 0, result.log);
  assert.equal(result.label, 'ubuntu-latest');
  assert.match(result.log, /::warning title=Hosted runner::/);
});

test('opting in with none online starts a spot instance', (context) => {
  const result = runPick(context, { selfHosted: 'true', online: false, mayStart: 'true', spot: true });
  assert.equal(result.status, 0, result.log);
  assert.equal(result.label, 'self-hosted');
  assert.match(result.gcloud, /instances start runner-a/);
  assert.doesNotMatch(result.gcloud, /STANDARD/);
});

test('a fork pull request goes hosted even when a runner is online', (context) => {
  const result = runPick(context, { selfHosted: 'true', online: true, head: 'fork/repo' });
  assert.equal(result.status, 0, result.log);
  assert.equal(result.label, 'ubuntu-latest');
  assert.match(result.reason ?? '', /fork pull request/);
  assert.equal(result.gcloud, '');
});

test('HEAD_REPOSITORY is unknown when a fork was deleted, and the repository on a push', () => {
  const workflow = readYaml('../../.github/workflows/gradle-ci.yml');
  const pick = workflow.jobs['pick-runner'].steps.find((step: any) => step.id === 'pick');
  const expression = String(pick.env.HEAD_REPOSITORY).replace(/\$\{\{\s*|\s*\}\}/g, '').replaceAll(/\s+/g, ' ').trim();
  const render = (github: any): string => {
    const at = (path: string): unknown => path.split('.').reduce((value: any, key) => value?.[key], { github }) ?? null;
    const script = expression.replaceAll(/\bgithub(\.[\w-]+)+/g, (path) => `at('${path}')`);
    return String(new Function('at', `return ${script}`)(at) ?? '');
  };
  assert.equal(render({ repository: 'owner/repo', event: { pull_request: { head: { repo: { full_name: 'fork/repo' } } } } }), 'fork/repo');
  assert.equal(render({ repository: 'owner/repo', event: { pull_request: { head: { repo: null } } } }), 'unknown');
  assert.equal(render({ repository: 'owner/repo', event: {} }), 'owner/repo');
});

test('an online runner on the first of two pages still counts', (context) => {
  const directory = temporaryDirectory(context);
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  writeMock(
    bin,
    'gh',
    `
      if [[ $* == *'/actions/runners'* ]]; then
        printf '%s\\n' ${JSON.stringify(runnersJson(true))}
        printf '%s\\n' ${JSON.stringify(runnersJson(false, 'runner-b'))}
        exit 0
      fi
      printf '%s\\n' '{"visibility":"private"}'
    `,
  );
  const output = join(directory, 'output');
  writeFileSync(output, '');
  const { status, stdout, stderr } = spawnSync('bash', [SCRIPT], {
    cwd: directory,
    env: {
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: 'owner/repo',
      SELF_HOSTED: 'true',
      SELF_HOSTED_LABEL: 'self-hosted',
      RUNNER_STATUS_TOKEN: 'token',
      REPO_VISIBILITY: 'private',
      HEAD_REPOSITORY: 'owner/repo',
    },
    encoding: 'utf8',
  });
  assert.equal(status, 0, stdout + stderr);
  assert.match(readFileSync(output, 'utf8'), /^label=self-hosted$/m);
});

test('an unset HEAD_REPOSITORY goes hosted', (context) => {
  const result = runPick(context, { selfHosted: 'true', online: true, head: '' });
  assert.equal(result.status, 0, result.log);
  assert.equal(result.label, 'ubuntu-latest');
});

test('a failed visibility lookup goes hosted', (context) => {
  const directory = temporaryDirectory(context);
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  writeMock(
    bin,
    'gh',
    `
      printf '%s\\n' '{"message":"Bad credentials"}'
      exit 1
    `,
  );
  const output = join(directory, 'output');
  writeFileSync(output, '');
  const { status, stdout, stderr } = spawnSync('bash', [SCRIPT], {
    cwd: directory,
    env: {
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: 'owner/repo',
      SELF_HOSTED: 'true',
      HEAD_REPOSITORY: 'owner/repo',
    },
    encoding: 'utf8',
  });
  assert.equal(status, 0, stdout + stderr);
  assert.match(readFileSync(output, 'utf8'), /^label=ubuntu-latest$/m);
});

test('a public repository goes hosted no matter what', (context) => {
  for (const pick of [
    { selfHosted: 'true', visibility: 'public', online: true },
    { selfHosted: 'true', visibility: 'public', online: false, mayStart: 'true', spot: true },
  ] as const) {
    const result = runPick(context, pick);
    assert.equal(result.status, 0, result.log);
    assert.equal(result.label, 'ubuntu-latest');
    assert.match(result.reason ?? '', /public repository/);
    assert.equal(result.gcloud, '');
  }
});

test('a started spot instance whose runner stays offline falls back to hosted', (context) => {
  const result = runPick(context, { selfHosted: 'true', online: false, mayStart: 'true', spot: true, startOnline: false });
  assert.equal(result.status, 0, result.log);
  assert.equal(result.label, 'ubuntu-latest');
  assert.match(result.gcloud, /instances start runner-a/);
  assert.match(result.log, /::warning title=Hosted runner::/);
  assert.match(result.summary, /no spot runner came online/);
});

test('a start path never starts a non-spot instance', (context) => {
  const result = runPick(context, { selfHosted: 'true', online: false, mayStart: 'true', spot: false });
  assert.equal(result.status, 0, result.log);
  assert.equal(result.label, 'ubuntu-latest');
  assert.match(result.log, /not a spot instance/);
  assert.doesNotMatch(result.gcloud, /instances start/);
  assert.match(result.log, /::warning title=Hosted runner::/);
});

const stockedOut = { selfHosted: 'true', online: false, mayStart: 'true' } as const;

test('a stockout that clears inside the window starts the instance', (context) => {
  for (const refusal of [STOCKOUT, STOCKOUT_CODE]) {
    const result = runPick(context, { ...stockedOut, refusals: 2, refusal });
    assert.equal(result.status, 0, result.log);
    assert.equal(result.label, 'self-hosted');
    assert.equal(countStarts(result.gcloud), 3);
    assert.equal(result.sleeps, '20\n20\n');
    assert.doesNotMatch(result.gcloud, /STANDARD/);
  }
});

test('a stockout that outlasts the window goes hosted and names the stockout', (context) => {
  const result = runPick(context, { ...stockedOut, refusals: 1000, env: { SPOT_WAIT_SECONDS: '2', SPOT_SLEEP: '0' } });
  assert.equal(result.status, 0, result.log);
  assert.equal(result.label, 'ubuntu-latest');
  assert.ok(countStarts(result.gcloud) > 1, result.gcloud);
  for (const text of [result.reason ?? '', result.summary, result.log]) {
    assert.match(text, /runner-a did not start: no spot capacity in example-zone/);
  }
  assert.doesNotMatch(result.gcloud, /STANDARD/);
});

test('the stockout wait leaves time for the runner to come online', (context) => {
  const result = runPick(context, {
    ...stockedOut,
    refusals: 1000,
    env: { SPOT_WAIT_SECONDS: '100000', START_DEADLINE_SECONDS: '100', WAIT_SECONDS: '100' },
  });
  assert.equal(result.label, 'ubuntu-latest', result.log);
  assert.equal(countStarts(result.gcloud), 1);
});

test('no retry starts after the stockout window', (context) => {
  const result = runPick(context, { ...stockedOut, refusals: 1000, env: { SPOT_WAIT_SECONDS: '20' } });
  assert.equal(result.label, 'ubuntu-latest', result.log);
  assert.equal(countStarts(result.gcloud), 1);
  assert.equal(result.sleeps, '');
});

test('a start that fails for another reason is not retried', (context) => {
  const result = runPick(context, { ...stockedOut, refusals: 1000, refusal: QUOTA });
  assert.equal(result.status, 0, result.log);
  assert.equal(result.label, 'ubuntu-latest');
  assert.equal(countStarts(result.gcloud), 1);
  assert.equal(result.sleeps, '');
  assert.match(result.log, /Quota 'PREEMPTIBLE_CPUS' exceeded/);
  assert.doesNotMatch(result.log, /no spot capacity/);
  assert.doesNotMatch(result.gcloud, /STANDARD/);
});

test('a stockout is not waited on while another listed host is up', (context) => {
  for (const state of ['RUNNING', 'PROVISIONING', 'STAGING']) {
    const result = runPick(context, { ...stockedOut, refusals: 1000, others: { 'runner-b': state } });
    assert.equal(result.status, 0, result.log);
    assert.equal(result.label, 'self-hosted');
    assert.equal(countStarts(result.gcloud), 1);
    assert.equal(countStarts(result.gcloud, 'runner-b'), 0);
    assert.equal(result.sleeps, '');
    assert.match(result.log, /runner-b is already up/);
    assert.doesNotMatch(result.gcloud, /STANDARD/);
  }
});

test('a stockout does not delay the start of another listed host', (context) => {
  const result = runPick(context, { ...stockedOut, refusals: 1000, others: { 'runner-b': 'TERMINATED' } });
  assert.equal(result.label, 'self-hosted', result.log);
  assert.equal(countStarts(result.gcloud), 1);
  assert.equal(countStarts(result.gcloud, 'runner-b'), 1);
  assert.equal(result.sleeps, '');
});

test('a host whose runner stays offline does not end the stockout wait, whatever the order', (context) => {
  for (const instances of ['runner-b\nrunner-a', 'runner-a\nrunner-b']) {
    const result = runPick(context, {
      ...stockedOut,
      refusals: 1000,
      startOnline: false,
      others: { 'runner-b': 'RUNNING' },
      env: { RUNNER_INSTANCES: instances, SPOT_WAIT_SECONDS: '2', SPOT_SLEEP: '0' },
    });
    assert.equal(result.label, 'ubuntu-latest', result.log);
    assert.ok(countStarts(result.gcloud) > 1, result.gcloud);
    assert.match(result.reason ?? '', /runner-a did not start: no spot capacity/);
  }
});

test('the waits of the pick and of the keepalive fit in their jobs', () => {
  const { on, jobs } = readYaml('../../.github/workflows/gradle-ci.yml');
  const pick = jobs['pick-runner'].steps.find((step: any) => step.id === 'pick');
  const script = readFileSync(SCRIPT, 'utf8');
  const seconds = (name: string): number => Number(new RegExp(`\\$\\{${name}:-(\\d+)\\}`).exec(script)?.[1]);
  const input = on.workflow_call.inputs['stockout-wait-seconds'];
  assert.equal(input.default, 300);
  assert.equal(seconds('SPOT_WAIT_SECONDS'), 300);
  assert.equal(pick.env.SPOT_WAIT_SECONDS, '${{ inputs.stockout-wait-seconds }}');
  assert.ok(seconds('SPOT_WAIT_SECONDS') + seconds('WAIT_SECONDS') <= seconds('START_DEADLINE_SECONDS'));
  assert.ok(seconds('START_DEADLINE_SECONDS') < pick['timeout-minutes'] * 60);
  assert.ok(pick['timeout-minutes'] < jobs['pick-runner']['timeout-minutes']);
  const { keepalive } = readYaml('../../.github/workflows/runner-keepalive.yml').jobs;
  assert.match(readFileSync(KEEP, 'utf8'), /SPOT_WAIT_SECONDS:-300\}/);
  assert.ok(300 + seconds('WAIT_SECONDS') < (keepalive['timeout-minutes'] * 60) / 1.5);
});

test('no start path can create a non-spot instance', () => {
  for (const path of START_FILES) {
    const text = readFileSync(path, 'utf8');
    assert.doesNotMatch(text, /provisioning-model=STANDARD|--provisioning-model STANDARD/i);
    assert.doesNotMatch(text, /--no-preemptible|set-scheduling/);
    assert.doesNotMatch(text.replaceAll(/^\s*#.*$/gm, ''), /STANDARD/);
    for (const line of text.split('\n')) {
      if (/\binstances create\b/.test(line)) {
        assert.match(line, /SPOT|--preemptible/);
        assert.doesNotMatch(line, /STANDARD/);
      }
    }
  }
  const start = readFileSync(SCRIPT, 'utf8');
  assert.match(start, /start_spot\(\)/);
  assert.match(start, /provisioningModel/);
  assert.match(readFileSync(KEEP, 'utf8'), /start_spot/);
});

test('the default caller of the reusable workflow is unchanged', () => {
  const workflow = readYaml('../../.github/workflows/gradle-ci.yml');
  const fixture = readYaml('../../.github/workflows/gradle-ci-test.yml').jobs.fixture;
  assert.equal(workflow.on.workflow_call.inputs['self-hosted'].default, false);
  assert.match(String(workflow.jobs.gradle.name), /inputs\.check-name/);
  assert.equal(workflow.jobs.gradle['runs-on'], "${{ inputs.test-shards == 1 && needs.pick-runner.outputs.label || 'ubuntu-latest' }}");
  assert.equal(fixture.with['self-hosted'], undefined);
  assert.deepEqual(Object.keys(fixture.with).sort(), ['check-name', 'java-version', 'working-directory']);
});

test('keepalive starts only spot instances and skips a public repository', (context) => {
  const directory = temporaryDirectory(context);
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  writeMock(
    bin,
    'gh',
    `
      if [[ $* == *'/actions/runners'* ]]; then
        printf '%s\\n' ${JSON.stringify(runnersJson(true, 'runner-a'))}
        exit 0
      fi
      printf '%s\\n' '{"visibility":"private"}'
    `,
  );
  writeMock(
    bin,
    'gcloud',
    `
      printf '%s\\n' "$*" >> ${JSON.stringify(join(directory, 'gcloud.log'))}
      if [[ $* == *'--format=json'* ]]; then
        printf '%s\\n' '{"status":"TERMINATED","scheduling":{"provisioningModel":"STANDARD","preemptible":false}}'
        exit 0
      fi
      if [[ $* == *'instances start'* ]]; then
        exit 0
      fi
      exit 0
    `,
  );
  const env = {
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    GITHUB_REPOSITORY: 'owner/repo',
    RUNNER_STATUS_TOKEN: 'token',
    CLOUD_CREDENTIALS: '{"type":"service_account"}',
    RUNNER_INSTANCES: 'runner-a',
    CLOUD_PROJECT: 'example-project',
    CLOUD_ZONE: 'example-zone',
    SELF_HOSTED_LABEL: 'self-hosted',
    WAIT_SECONDS: '0',
    WAIT_SLEEP: '0',
  };
  const refused = spawnSync('bash', [KEEP], {
    cwd: directory,
    env: { ...env, REPO_VISIBILITY: 'private' },
    encoding: 'utf8',
  });
  assert.notEqual(refused.status, 0, refused.stdout + refused.stderr);
  assert.doesNotMatch(readFileSync(join(directory, 'gcloud.log'), 'utf8'), /instances start/);

  const skipped = spawnSync('bash', [KEEP], {
    cwd: directory,
    env: { ...env, REPO_VISIBILITY: 'public' },
    encoding: 'utf8',
  });
  assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
  assert.match(skipped.stdout, /public repository/);
});

function runKeep(
  context: TestContext,
  {
    instances = 'runner-a',
    describe,
    online = true,
    env = {},
  }: { instances?: string; describe: string; online?: boolean | string; env?: Readonly<Record<string, string>> },
) {
  const directory = temporaryDirectory(context);
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  writeMock(
    bin,
    'gh',
    `
      if [[ $* == *'/actions/runners'* ]]; then
        printf '%s\\n' ${JSON.stringify(runnersJson(true, 'runner-a'))} | jq --argjson online ${online} '.runners[0].status = (if $online then "online" else "offline" end)'
        exit 0
      fi
      printf '%s\\n' '{"visibility":"private"}'
    `,
  );
  writeMock(bin, 'gcloud', describe);
  writeSleep(directory, bin);
  const started = join(directory, 'gcloud.log');
  const result = spawnSync('bash', [KEEP], {
    cwd: directory,
    env: {
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      GITHUB_REPOSITORY: 'owner/repo',
      RUNNER_STATUS_TOKEN: 'token',
      CLOUD_CREDENTIALS: '{"type":"service_account"}',
      RUNNER_INSTANCES: instances,
      CLOUD_PROJECT: 'example-project',
      CLOUD_ZONE: 'example-zone',
      SELF_HOSTED_LABEL: 'self-hosted',
      REPO_VISIBILITY: 'private',
      WAIT_SECONDS: '0',
      WAIT_SLEEP: '0',
      ...env,
    },
    encoding: 'utf8',
  });
  let gcloud = '';
  try {
    gcloud = readFileSync(started, 'utf8');
  } catch {
    gcloud = '';
  }
  return { ...result, log: result.stdout + result.stderr, gcloud };
}

test('keepalive starts a stopped spot instance and leaves a running one alone', (context) => {
  const stopped = runKeep(context, {
    describe: `
      printf '%s\\n' "$*" >> gcloud.log
      if [[ $* == *'--format=json'* ]]; then
        printf '%s\\n' '{"status":"TERMINATED","scheduling":{"provisioningModel":"SPOT","preemptible":false}}'
        exit 0
      fi
      exit 0
    `,
  });
  assert.equal(stopped.status, 0, stopped.log);
  assert.match(stopped.gcloud, /instances start runner-a/);

  const running = runKeep(context, {
    describe: `
      printf '%s\\n' "$*" >> gcloud.log
      if [[ $* == *'--format=json'* ]]; then
        printf '%s\\n' '{"status":"RUNNING","scheduling":{"provisioningModel":"SPOT","preemptible":false}}'
        exit 0
      fi
      exit 0
    `,
  });
  assert.equal(running.status, 0, running.log);
  assert.doesNotMatch(running.gcloud, /instances start/);
});

test('keepalive fails when the named runner stays offline', (context) => {
  const result = runKeep(context, {
    online: false,
    describe: `
      printf '%s\\n' "$*" >> gcloud.log
      if [[ $* == *'--format=json'* ]]; then
        printf '%s\\n' '{"status":"TERMINATED","scheduling":{"provisioningModel":"SPOT","preemptible":false}}'
        exit 0
      fi
      exit 0
    `,
  });
  assert.notEqual(result.status, 0, result.log);
});

test('keepalive continues after a describe failure', (context) => {
  const result = runKeep(context, {
    instances: 'runner-missing\nrunner-a',
    describe: `
      printf '%s\\n' "$*" >> gcloud.log
      if [[ $* == *runner-missing* ]]; then
        echo missing >&2
        exit 1
      fi
      if [[ $* == *'--format=json'* ]]; then
        printf '%s\\n' '{"status":"TERMINATED","scheduling":{"provisioningModel":"SPOT","preemptible":false}}'
        exit 0
      fi
      exit 0
    `,
  });
  assert.notEqual(result.status, 0, result.log);
  assert.match(result.gcloud, /instances start runner-a/);
});

function stockoutKeep(
  context: TestContext,
  refusals: number,
  { env = {}, online = true }: { env?: Readonly<Record<string, string>>; online?: boolean | string } = {},
) {
  const directory = temporaryDirectory(context);
  return runKeep(context, {
    instances: 'runner-b\nrunner-a',
    env,
    online,
    describe: `
      printf '%s\\n' "$*" >> gcloud.log
      if [[ $* == *'--format=json'* ]]; then
        printf '%s\\n' '{"status":"TERMINATED","scheduling":{"provisioningModel":"SPOT","preemptible":false}}'
        exit 0
      fi
      if [[ $* == *'instances start runner-b '* ]]; then
${refuseStarts(directory, refusals, STOCKOUT)}
      fi
      exit 0
    `,
  });
}

test('keepalive starts the other hosts before it retries a stockout', (context) => {
  const result = stockoutKeep(context, 1);
  const starts = [...result.gcloud.matchAll(/instances start (\S+)/g)].map(([, name]) => name);
  assert.deepEqual(starts, ['runner-b', 'runner-a', 'runner-b'], result.log);
  assert.doesNotMatch(result.log, /::error::runner-b did not start/);
  assert.match(result.log, /::error::Runner runner-b did not come online/);
});

test('keepalive counts a runner that was online only while it retried a stockout', (context) => {
  const result = stockoutKeep(context, 2, {
    online: '"$(if [[ $(wc -l < sleep.log) -eq 1 ]]; then echo true; else echo false; fi)"',
  });
  assert.equal(countStarts(result.gcloud, 'runner-b'), 3, result.log);
  assert.doesNotMatch(result.log, /Runner runner-a did not come online/);
  assert.match(result.log, /Runner runner-b did not come online/);
});

test('keepalive names a lasting stockout and still checks the other hosts', (context) => {
  const result = stockoutKeep(context, 1000, { env: { SPOT_WAIT_SECONDS: '0' } });
  assert.equal(result.status, 1, result.log);
  assert.equal(countStarts(result.gcloud, 'runner-b'), 1);
  assert.equal(countStarts(result.gcloud), 1);
  assert.match(result.log, /::error::runner-b did not start: no spot capacity in example-zone/);
  assert.doesNotMatch(result.log, /did not come online/);
  assert.doesNotMatch(result.gcloud, /STANDARD/);
});
