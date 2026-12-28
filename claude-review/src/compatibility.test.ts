import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { parse } from 'yaml';

import { readYaml } from './fixtures.ts';

// Callers track main, so whatever one could rely on at this commit has to go on working.
const BASELINE = 'c76f41f7c450c7dee0be6915713683f3519dcd7a';
const ROOT = '../..';
const ACTION = 'claude-review/action.yml';
const REVIEW = '.github/workflows/claude-review.yml';

function git(...args: readonly string[]): string {
  return execFileSync('git', args, { cwd: join(import.meta.dirname, ROOT), encoding: 'utf8' });
}

function atBaseline(path: string): any {
  return parse(git('show', `${BASELINE}:${path}`));
}

/** The inputs and secrets a caller may pass, or undefined if nothing can call the file. */
function parametersOf(file: any): any {
  const call = file?.runs ? file : file?.on?.workflow_call;
  return call === null ? {} : call;
}

function parameterBreaks(kind: string, before: any = {}, after: any = {}): readonly string[] {
  const gone = Object.keys(before).filter((name) => !(name in after));
  const required = Object.keys(after).filter((name) => after[name]?.required && !before[name]?.required);
  const changed = (field: string): readonly string[] =>
    Object.keys(before).filter((name) => name in after && before[name]?.[field] !== after[name]?.[field]);
  return [
    ...gone.map((name) => `${kind} ${name} is gone`),
    ...required.map((name) => `${kind} ${name} is newly required`),
    ...changed('default').map((name) => `${kind} ${name} has another default`),
    ...changed('type').map((name) => `${kind} ${name} has another type`),
  ];
}

const LEVELS = ['none', 'read', 'write'];

function levelOf(permissions: any, scope: string): number {
  return LEVELS.indexOf(permissions[scope] ?? 'none');
}

function permissionBreaks(holder: string, permissions: unknown, allowed: readonly any[]): readonly string[] {
  if (!(permissions instanceof Object)) {
    return [`${holder} does not list its permissions`];
  }
  return Object.entries(permissions)
    .filter(([scope]) => levelOf(permissions, scope) > Math.max(...allowed.map((each) => levelOf(each, scope))))
    .map(([scope, level]) => `${holder} asks for ${scope}: ${level}`);
}

function jobBreaks(before: any, after: any): readonly string[] {
  const old: Record<string, any> = before.jobs ?? {};
  const jobs: Record<string, any> = after.jobs ?? {};
  const permissionsOf = (file: any, job: any): any => job.permissions ?? file.permissions;
  // All a caller is sure to grant. GitHub refuses to start a workflow that asks for more, in any job or at the top.
  const granted = Object.values(old).map((job) => permissionsOf(before, job));
  const kept = Object.keys(old).filter((id) => id in jobs);
  return [
    ...Object.keys(old)
      .filter((id) => !(id in jobs))
      .map((id) => `job ${id} is gone`),
    ...kept.filter((id) => (old[id].name ?? id) !== (jobs[id].name ?? id)).map((id) => `job ${id} has another name`),
    ...permissionBreaks('the workflow', after.permissions ?? {}, granted),
    ...Object.entries(jobs).flatMap(([id, job]) =>
      permissionBreaks(`job ${id}`, permissionsOf(after, job), id in old ? [permissionsOf(before, old[id])] : granted),
    ),
  ];
}

/** What could stop a caller of `before` from working with `after`. */
function breaks(before: any, after: any): readonly string[] {
  const [old, now] = [parametersOf(before), parametersOf(after)];
  if (!now) {
    return ['nothing can call the file'];
  }
  return [
    ...parameterBreaks('input', old.inputs, now.inputs),
    ...parameterBreaks('secret', old.secrets, now.secrets),
    ...jobBreaks(before, after),
  ];
}

const callable = git('ls-tree', '--name-only', BASELINE, '.github/workflows/')
  .split('\n')
  .filter((path) => /\.ya?ml$/.test(path) && parametersOf(atBaseline(path)));

test('the baseline has a reusable workflow to compare', () => {
  assert.deepEqual(callable, [REVIEW]);
});

for (const path of [ACTION, ...callable]) {
  test(`${path} still works for a caller of the baseline`, () => {
    const file = join(ROOT, path);
    const current = existsSync(join(import.meta.dirname, file)) ? readYaml(file) : undefined;
    assert.deepEqual(breaks(atBaseline(path), current), []);
  });
}

type Change = (file: any) => void;

function breaksAfter(path: string, change: Change): readonly string[] {
  const file = atBaseline(path);
  change(file);
  return breaks(atBaseline(path), file);
}

function rename(holder: any, from: string, to: string): void {
  holder[to] = holder[from];
  delete holder[from];
}

const inputs = (file: any): any => file.on.workflow_call.inputs;
const secrets = (file: any): any => file.on.workflow_call.secrets;

const BREAKING: readonly (readonly [name: string, path: string, change: Change, expected: string])[] = [
  ['a workflow that takes no calls', REVIEW, (file) => delete file.on.workflow_call, 'nothing can call the file'],
  ['a removed input', REVIEW, (file) => delete inputs(file).instructions, 'input instructions is gone'],
  ['a renamed input', REVIEW, (file) => rename(inputs(file), 'max-turns', 'turns'), 'input max-turns is gone'],
  ['a removed input of the action', ACTION, (file) => delete file.inputs.contract, 'input contract is gone'],
  [
    'a removed secret',
    REVIEW,
    (file) => delete file.on.workflow_call.secrets,
    'secret CLAUDE_CODE_OAUTH_TOKEN is gone',
  ],
  [
    'a renamed secret',
    REVIEW,
    (file) => rename(secrets(file), 'CLAUDE_CODE_OAUTH_TOKEN', 'TOKEN'),
    'secret CLAUDE_CODE_OAUTH_TOKEN is gone',
  ],
  [
    'an input that becomes required',
    REVIEW,
    (file) => (inputs(file)['mcp-tools'].required = true),
    'input mcp-tools is newly required',
  ],
  [
    'a new required input',
    REVIEW,
    (file) => (inputs(file).team = { type: 'string', required: true }),
    'input team is newly required',
  ],
  [
    'a secret that becomes required',
    REVIEW,
    (file) => (secrets(file).CLAUDE_CODE_OAUTH_TOKEN.required = true),
    'secret CLAUDE_CODE_OAUTH_TOKEN is newly required',
  ],
  [
    'a new required secret',
    REVIEW,
    (file) => (secrets(file).TOKEN = { required: true }),
    'secret TOKEN is newly required',
  ],
  [
    'another default',
    REVIEW,
    (file) => (inputs(file)['high-risk-changed-files'].default = '20'),
    'input high-risk-changed-files has another default',
  ],
  [
    'another default in the action',
    ACTION,
    (file) => (file.inputs['timeout-minutes'].default = '30'),
    'input timeout-minutes has another default',
  ],
  ['another type', REVIEW, (file) => (inputs(file)['max-turns'].type = 'number'), 'input max-turns has another type'],
  ['a removed job', REVIEW, (file) => delete file.jobs.review, 'job review is gone'],
  ['a renamed job', REVIEW, (file) => rename(file.jobs, 'review', 'claude'), 'job review is gone'],
  ['a renamed check', REVIEW, (file) => (file.jobs.review.name = 'Review'), 'job review has another name'],
  ['a check without its name', REVIEW, (file) => delete file.jobs.review.name, 'job review has another name'],
  [
    'a job that writes what it read',
    REVIEW,
    (file) => (file.jobs.review.permissions.contents = 'write'),
    'job review asks for contents: write',
  ],
  [
    'a job that asks for another scope',
    REVIEW,
    (file) => (file.jobs.review.permissions.issues = 'read'),
    'job review asks for issues: read',
  ],
  [
    'a new job that asks for more than any other',
    REVIEW,
    (file) => (file.jobs.resolve = { permissions: { contents: 'write', 'pull-requests': 'write' } }),
    'job resolve asks for contents: write',
  ],
  [
    'a workflow that asks for more than any job',
    REVIEW,
    (file) => (file.permissions = { contents: 'write' }),
    'the workflow asks for contents: write',
  ],
  [
    'a shorthand for all permissions',
    REVIEW,
    (file) => (file.jobs.review.permissions = 'write-all'),
    'job review does not list its permissions',
  ],
  [
    'a shorthand at the top',
    REVIEW,
    (file) => (file.permissions = 'read-all'),
    'the workflow does not list its permissions',
  ],
  [
    'permissions listed nowhere',
    REVIEW,
    (file) => [file, file.jobs.review].forEach((holder) => delete holder.permissions),
    'job review does not list its permissions',
  ],
];

for (const [name, path, change, expected] of BREAKING) {
  test(`${name} breaks callers`, () => {
    assert.deepEqual(breaksAfter(path, change), [expected]);
  });
}

test('a removed file breaks callers', () => {
  for (const path of [ACTION, REVIEW]) {
    assert.deepEqual(breaks(atBaseline(path), undefined), ['nothing can call the file']);
  }
});

test('nits-block is optional, defaults to false, and a caller that omits it still works', () => {
  for (const path of [ACTION, REVIEW]) {
    const current = readYaml(path === ACTION ? '../action.yml' : `../../${path}`);
    const inputs = path === ACTION ? current.inputs : current.on.workflow_call.inputs;
    assert.equal(inputs['nits-block']?.required ?? false, false, path);
    assert.equal(String(inputs['nits-block']?.default), 'false', path);
    assert.deepEqual(breaks(atBaseline(path), current), []);
  }
});

test('a new job may ask for what any job had, an old one only for what it had itself', () => {
  const before = atBaseline(REVIEW);
  before.jobs.label = { permissions: { contents: 'read' } };
  const added = structuredClone(before);
  added.jobs.notify = { permissions: { 'pull-requests': 'write' } };
  assert.deepEqual(breaks(before, added), []);
  const raised = structuredClone(before);
  raised.jobs.label.permissions['pull-requests'] = 'read';
  assert.deepEqual(breaks(before, raised), ['job label asks for pull-requests: read']);
});

const ALLOWED: Record<string, Change> = {
  'a new optional input': (file) => (inputs(file).team = { type: 'string', default: 'any' }),
  'a new optional secret': (file) => (secrets(file).TOKEN = { required: false }),
  'a new secret without settings': (file) => (secrets(file).TOKEN = null),
  'an input that is no longer required': (file) => (inputs(file).contract.required = false),
  'a narrower permission': (file) => (file.jobs.review.permissions['pull-requests'] = 'read'),
  'a dropped permission': (file) => delete file.jobs.review.permissions['id-token'],
  'a new job within the grant': (file) =>
    (file.jobs.notify = { permissions: { contents: 'read', 'pull-requests': 'write' } }),
  'a new job that takes the permissions of the workflow': (file) => (file.jobs.notify = { name: 'Notify' }),
};

for (const [name, change] of Object.entries(ALLOWED)) {
  test(`${name} breaks no caller`, () => {
    assert.deepEqual(breaksAfter(REVIEW, change), []);
  });
}
