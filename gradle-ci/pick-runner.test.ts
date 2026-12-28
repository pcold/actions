import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { readYaml } from '../claude-review/src/fixtures.ts';

const ROOT = join(import.meta.dirname, '..');
const SCRIPT = join(import.meta.dirname, 'pick-runner.sh');
const KEEP = join(import.meta.dirname, 'keep-runners.sh');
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
      RUNNER_INSTANCES: 'runner-a',
      CLOUD_PROJECT: 'example-project',
      CLOUD_ZONE: 'example-zone',
      RUNNER_STATUS_TOKEN: 'token',
      CLOUD_CREDENTIALS: '{"type":"service_account"}',
      REPO_VISIBILITY: pick.visibility ?? 'private',
      HEAD_REPOSITORY: pick.head ?? 'owner/repo',
      WAIT_SECONDS: '0',
      WAIT_SLEEP: '0',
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
  return { status, log: stdout + stderr, label, reason, summary: readFileSync(summary, 'utf8'), gcloud, started };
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

test('no start path can create a non-spot instance', () => {
  for (const path of START_FILES) {
    const text = readFileSync(path, 'utf8');
    assert.doesNotMatch(text, /provisioning-model=STANDARD|--provisioning-model STANDARD/i);
    assert.doesNotMatch(text, /--no-preemptible/);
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
  assert.equal(workflow.jobs.gradle['runs-on'], "${{ needs.pick-runner.outputs.label || 'ubuntu-latest' }}");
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
  }: { instances?: string; describe: string; online?: boolean },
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
