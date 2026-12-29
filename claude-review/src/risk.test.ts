import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { defaultInputs, repository } from './fixtures.ts';
import type { Files } from './fixtures.ts';
import { highRiskReasons, riskRulesFrom } from './risk.ts';
import type { RiskRules } from './risk.ts';
import { withInputs } from './signIn.ts';

const NO_RULES = {
  'high-risk-paths': '',
  'high-risk-content': '',
  'high-risk-changed-files': '0',
  'high-risk-changed-lines': '0',
};

function rulesFrom(inputs: object): RiskRules {
  return riskRulesFrom(withInputs({ INPUTS: JSON.stringify(inputs) }));
}

function reasonsFor(context: TestContext, inputs: object, after: Files, before: Files = {}): readonly string[] {
  const { directory, commit } = repository(context);
  const base = commit(before);
  return highRiskReasons(rulesFrom(inputs), base, commit(after), directory);
}

function numbered(count: number): string {
  return Array.from({ length: count }, (_, index) => `${index}\n`).join('');
}

function files(count: number): Files {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => [`src/${index}.ts`, `${index}\n`]));
}

test('by default, each high-risk path is a reason, dotfiles and any case included', (context) => {
  const expected = {
    'db/migration/1.sql': '**/migration/**',
    'db/migrations/1.sql': '**/migrations/**',
    'auth/a.ts': '**/auth/**',
    'src/deep/Auth/b.ts': '**/auth/**',
    'src/authentication/a.ts': '**/authentication/**',
    'src/authorization/a.ts': '**/authorization/**',
    'src/crypto/.keys': '**/crypto/**',
    'src/SECURITY/a.ts': '**/security/**',
    'main.tf': '**/*.tf',
    'infra/.hidden/Main.TF': '**/*.tf',
    '.github/actions/a/action.yml': '.github/actions/**',
    '.github/workflows/ci.yml': '.github/workflows/**',
  };
  const after = Object.fromEntries(Object.keys(expected).map((path) => [path, 'x\n']));
  assert.deepEqual(
    reasonsFor(context, defaultInputs(), after).toSorted(),
    Object.entries(expected)
      .map(([path, glob]) => `"${path}" matches ${glob}`)
      .toSorted(),
  );
});

test('by default, a small change that only comes near those paths is standard', (context) => {
  const after = {
    'src/authority/a.ts': 'x\n',
    'src/auth.ts': 'x\n',
    'docs/migrations.md': 'x\n',
    'main.tfvars': 'x\n',
    '.github/dependabot.yml': 'x\n',
    'sub/.github/workflows/ci.yml': 'x\n',
  };
  assert.deepEqual(reasonsFor(context, defaultInputs(), after), []);
});

test('a file moved out of a high-risk path, or deleted from one, is a reason', (context) => {
  const before = { 'auth/moved.ts': numbered(20), 'auth/deleted.ts': 'x\n', 'auth/untouched.ts': 'y\n' };
  const after = { 'auth/moved.ts': null, 'lib/moved.ts': numbered(20), 'auth/deleted.ts': null };
  assert.deepEqual(reasonsFor(context, defaultInputs(), after, before), [
    '"auth/deleted.ts" matches **/auth/**',
    '"auth/moved.ts" matches **/auth/**',
  ]);
});

test("a caller's paths replace the default ones, blank lines and spaces around them aside", (context) => {
  const inputs = { ...defaultInputs(), 'high-risk-paths': '\n  billing/**  \r\n\n*.lock\n' };
  const after = { 'billing/a.ts': 'x\n', 'a.lock': 'x\n', 'sub/b.lock': 'x\n', 'auth/a.ts': 'x\n' };
  assert.deepEqual(reasonsFor(context, inputs, after), [
    '"billing/a.ts" matches billing/**',
    '"a.lock" matches *.lock',
  ]);
});

test('an ignored file counts for no rule, size included', (context) => {
  const rules = {
    'high-risk-paths': '**/auth/**\n!**/generated/**',
    'high-risk-content': '**/*.ts secret',
    'high-risk-changed-files': '2',
    'high-risk-changed-lines': '5',
  };
  const ignored = { 'auth/generated/a.ts': `secret\n${numbered(9)}`, 'Generated/b.ts': 'secret\n' };
  assert.deepEqual(reasonsFor(context, rules, { ...ignored, 'src/a.ts': 'x\n' }), []);
  assert.deepEqual(reasonsFor(context, rules, { ...ignored, 'auth/a.ts': 'secret\n' }), [
    '"auth/a.ts" matches **/auth/**',
    '"auth/a.ts" matches **/*.ts containing secret',
  ]);
});

const WORD_END = process.platform === 'darwin' ? '[[:>:]]' : '\\b';

test('a changed file that has or had the text is one reason, in its glob alone', (context) => {
  const before = {
    'edited.ts': '@Flow\n',
    'deleted.ts': '@Flow\n',
    'both.ts': '@Flow\n',
    'unchanged.ts': '@Flow\n',
  };
  const after = {
    'added.ts': 'a\n@Flow class\n',
    'both.ts': '@Flow\nmore\n',
    'deleted.ts': null,
    'edited.ts': 'x\n',
    'longer-word.ts': '@Flower\n',
    'other.md': '@Flow\n',
  };
  const inputs = { ...NO_RULES, 'high-risk-content': `**/*.ts   @Flow${WORD_END}` };
  assert.deepEqual(
    reasonsFor(context, inputs, after, before),
    ['added.ts', 'both.ts', 'deleted.ts', 'edited.ts'].map(
      (path) => `"${path}" matches **/*.ts containing @Flow${WORD_END}`,
    ),
  );
});

test('a file that loses the text as it moves within the glob is a reason under its old path', (context) => {
  const inputs = { ...NO_RULES, 'high-risk-content': '**/*.ts @Flow' };
  const after = { 'old.ts': null, 'new.ts': numbered(20) };
  assert.deepEqual(reasonsFor(context, inputs, after, { 'old.ts': `@Flow\n${numbered(20)}` }), [
    '"old.ts" matches **/*.ts containing @Flow',
  ]);
});

test('a content regex may hold spaces, alternatives and a leading dash', (context) => {
  const inputs = { ...NO_RULES, 'high-risk-content': '* DROP (TABLE|INDEX)\n* -rf' };
  const after = { 'a.sql': 'DROP INDEX i;\n', 'b.sh': 'rm -rf x\n', 'c.sql': 'DROP VIEW v;\n' };
  assert.deepEqual(reasonsFor(context, inputs, after), [
    '"a.sql" matches * containing DROP (TABLE|INDEX)',
    '"b.sh" matches * containing -rf',
  ]);
});

test('the default size limits are reached at 50 files or 1000 lines, and not one short', (context) => {
  const inputs = defaultInputs();
  assert.deepEqual(reasonsFor(context, inputs, files(49)), []);
  assert.deepEqual(reasonsFor(context, inputs, files(50)), ['50 changed files reach the limit of 50']);
  const before = { 'a.ts': numbered(400) };
  assert.deepEqual(reasonsFor(context, inputs, { 'a.ts': null, 'b.md': 'x\n'.repeat(599) }, before), []);
  assert.deepEqual(reasonsFor(context, inputs, { 'a.ts': null, 'b.md': 'x\n'.repeat(600) }, before), [
    '1000 changed lines reach the limit of 1000',
  ]);
});

test('a limit of 0 is off, and with no rule at all any change is standard', (context) => {
  const after = { ...files(60), 'auth/a.ts': numbered(2000) };
  assert.deepEqual(reasonsFor(context, NO_RULES, after), []);
});

test('a moved file is one changed file, and a binary one has no lines', (context) => {
  const inputs = { ...NO_RULES, 'high-risk-changed-files': '2', 'high-risk-changed-lines': '1' };
  const after = { 'old.ts': null, 'new.ts': numbered(20), 'image.png': '\0\n\0\n' };
  assert.deepEqual(reasonsFor(context, inputs, after, { 'old.ts': numbered(20) }), [
    '2 changed files reach the limit of 2',
  ]);
});

test('what landed on the base after the fork does not count', (context) => {
  const { directory, git, commit } = repository(context);
  commit({ 'a.ts': 'x\n' });
  git('switch', '--quiet', '--create', 'topic');
  const head = commit({ 'a.ts': 'y\n' });
  git('switch', '--quiet', 'main');
  const base = commit({ ...files(60), 'auth/a.ts': 'secret\n', 'a.ts': 'secret\n' });
  const rules = rulesFrom({ ...defaultInputs(), 'high-risk-content': '** secret' });
  assert.deepEqual(highRiskReasons(rules, base, head, directory), []);
});

test('no file name can break the line of its reason or carry a workflow command', (context) => {
  const paths = ['auth/a\n::stop-commands::x', 'auth/b##[stop-commands]x'];
  const reasons = reasonsFor(context, defaultInputs(), Object.fromEntries(paths.map((path) => [path, 'x\n'])));
  assert.equal(reasons.length, 2);
  for (const [index, reason] of reasons.entries()) {
    assert.doesNotMatch(reason, /[\r\n]|##\[/);
    assert.equal(JSON.parse(reason.replace(' matches **/auth/**', '')), paths[index]);
  }
});

test('a limit that is not a whole number is refused by name', () => {
  for (const name of ['high-risk-changed-files', 'high-risk-changed-lines']) {
    for (const value of ['', 'many', '-1', '1.5', '1e3', ' 5']) {
      assert.throws(
        () => rulesFrom({ ...NO_RULES, [name]: value }),
        new RegExp(name.toUpperCase().replaceAll('-', '_')),
        value,
      );
    }
  }
});

test('a content line without a regex, and an ignore line without a glob, are refused', () => {
  const content = { ...NO_RULES, 'high-risk-content': '**/*.ts ok\n**/*.kt' };
  assert.throws(() => rulesFrom(content), /HIGH_RISK_CONTENT.*"\*\*\/\*\.kt"/);
  assert.throws(() => rulesFrom({ ...NO_RULES, 'high-risk-paths': 'a/**\n!' }), /HIGH_RISK_PATHS/);
});

test('a content regex git cannot read fails the run, even when no changed file is in its glob', (context) => {
  const inputs = { ...NO_RULES, 'high-risk-content': '**/*.kt (' };
  assert.throws(() => reasonsFor(context, inputs, { 'a.ts': 'x\n' }));
});
