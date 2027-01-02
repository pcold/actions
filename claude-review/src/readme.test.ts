import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { readYaml } from './fixtures.ts';
import { inputProblems, interfaceOf, repositoryPaths, sectionsOf, unnamed } from './readme.ts';
import type { Input, Section } from './readme.ts';
import { NIT_CATEGORIES, reviewOptions } from './review.ts';

const ROOT = join(import.meta.dirname, '../..');
const README = sectionsOf(readFileSync(join(ROOT, 'README.md'), 'utf8'));
const WORKFLOWS = readdirSync(join(ROOT, '.github/workflows')).map((name) => `.github/workflows/${name}`);
const DIRECTORIES_OF_CALLERS = ['.git', '.github', '.claude'];
const INPUT_TABLES: Record<string, string> = {
  'Mark a draft ready': '.github/workflows/mark-ready.yml',
  Inputs: 'claude-review/action.yml',
  'Workflow inputs': '.github/workflows/gradle-ci.yml',
};

function interfaceIn(path: string): ReturnType<typeof interfaceOf> {
  return interfaceOf(readYaml(`../../${path}`));
}

function section(heading: string): Section {
  const found = README.find((candidate) => candidate.heading === heading);
  assert.ok(found, `README.md has no section "${heading}"`);
  return found;
}

function fieldsOf({ properties = {}, items }: any): string[] {
  const nested = Object.entries(properties).flatMap(([name, schema]) => [name, ...fieldsOf(schema)]);
  return items ? [...nested, ...fieldsOf(items)] : nested;
}

test('the README names every input, secret and output that a caller can use', () => {
  for (const path of ['claude-review/action.yml', ...WORKFLOWS]) {
    assert.deepEqual(unnamed(README, interfaceIn(path).names), [], `add these names of ${path} to README.md`);
  }
});

test('each input table in the README matches its action or workflow', () => {
  const headings = README.filter(({ rows }) => rows.some((row) => 'Input' in row && 'Default' in row));
  assert.deepEqual(
    headings.map(({ heading }) => heading),
    Object.keys(INPUT_TABLES),
  );
  for (const [heading, path] of Object.entries(INPUT_TABLES)) {
    const problems = inputProblems(section(heading).rows, interfaceIn(path).inputs, README);
    assert.deepEqual(problems, [], `correct the table "${heading}" in README.md, or ${path}`);
  }
});

test('the README names every field and NIT category of the structured output', () => {
  const environment = { CONTRACT: 'c', RULE_FILES: 'r', CHANGES_FILE: 'd', BASE_SHA: 'b', MAX_TURNS: '1' };
  const fields = fieldsOf(reviewOptions(environment, 'm').outputFormat?.schema);
  assert.ok(fields.includes('findings') && fields.includes('repeated'));
  assert.deepEqual(unnamed([section('What it leaves')], [...fields, ...NIT_CATEGORIES]), []);
});

test('no command in the README starts a path with a directory of this repository', () => {
  const directories = readdirSync(ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !DIRECTORIES_OF_CALLERS.includes(entry.name))
    .map(({ name }) => name);
  const problem = 'start each path with a checkout of pcold/actions, such as "$ACTIONS_CHECKOUT/"';
  assert.deepEqual(repositoryPaths(README, directories), [], problem);
});

const fenced = (language: string, text: string, fence = '```'): string => `${fence}${language}\n${text}\n${fence}\n`;

const PATHS: readonly (readonly [name: string, markdown: string, expected: readonly string[]])[] = [
  ['an empty README has no command', '', []],
  ['a path at the start of a command', fenced('sh', 'tools/run.sh now'), ['tools/run.sh']],
  ['a path as an argument', fenced('sh', 'node tools/src/a.ts main'), ['tools/src/a.ts']],
  ['a path that starts with ./', fenced('bash', 'node ./tools/a.ts'), ['./tools/a.ts']],
  ['a quoted path and one after an equals sign', fenced('sh', 'x "tools/a" --in=tools/b'), ['tools/a', 'tools/b']],
  ['a path in a fence without a language', fenced('', 'node tools/a.ts'), ['tools/a.ts']],
  ['a path in a fence of tildes', fenced('sh', 'node tools/a.ts', '~~~'), ['tools/a.ts']],
  ['a path in a fence inside a list', '- Run:\n\n  ```sh\n  node tools/a.ts\n  ```\n', ['tools/a.ts']],
  ['a path after a shorter fence inside a longer one', fenced('sh', '```\nnode tools/a.ts', '````'), ['tools/a.ts']],
  ['a path in a fence that never closes', '```sh\nnode tools/a.ts', ['tools/a.ts']],
  ['a path in a README with CRLF', '```sh\r\nnode tools/a.ts\r\n```\r\n', ['tools/a.ts']],
  ['a directory without a slash', fenced('sh', 'cd tools\nnpm --prefix ./tools install'), ['tools', './tools']],
  ['a directory that starts with a dot', fenced('sh', '. .own/a.sh'), ['.own/a.sh']],
  ['a path after a redirect at the start of a line', fenced('sh', 'x \\\n> tools/out'), ['tools/out']],
  ['a path in a fence on the line of a list marker', '1. ```sh\n   node tools/a.ts\n   ```\n', ['tools/a.ts']],
  ['a path in a fence inside a quote', '> ```sh\n> node tools/a.ts\n> ```\n', ['tools/a.ts']],
  ['the end of a quote ends its fence', '> ```sh\n> node tools/a.ts\n\nSee tools/b.ts', ['tools/a.ts']],
  ['a path in a quoted fence on the line of a list marker', '- > ```sh\n  > cd tools\n  > ```\n', ['tools']],
  ['a path in inline code on two lines', 'Run `cd\ntools` now.\n', ['tools']],
  ['two paragraphs do not share inline code', 'A ` mark\n\ncd tools ` here\n- b ` c\n- cd tools ` d\n', []],
  ['a path in an indented block is not checked', 'Run:\n\n    node tools/a.ts\n', []],
  ['a file named like a directory is allowed', fenced('sh', 'gh workflow run tools.yml'), []],
  ['a path in an inline command', 'Run `node tools/a.ts`.', ['tools/a.ts']],
  ['an inline path without a command is allowed', 'See `tools/a.ts` and [it](tools/a.ts).', []],
  ['a path below another checkout is allowed', fenced('sh', 'node "$ACTIONS_CHECKOUT/tools/a.ts" ../x/tools/b'), []],
  ['a longer directory name is allowed', fenced('sh', 'node my-tools/a.ts toolset/b.ts xown/c.ts'), []],
  ['a path in YAML or in sample output is allowed', fenced('yaml', 'a: tools/b') + fenced('text', 'tools/a.ts ok'), []],
];

for (const [name, markdown, expected] of PATHS) {
  test(name, () => assert.deepEqual(repositoryPaths(sectionsOf(markdown), ['tools', '.own']), expected));
}

test('a repository without directories has no path to refuse', () => {
  assert.deepEqual(repositoryPaths(sectionsOf(fenced('sh', 'node /a.ts')), []), []);
});

const NAMES: readonly (readonly [name: string, markdown: string, expected: readonly string[]])[] = [
  ['an empty README names nothing', '', ['wait']],
  ['a name in inline code counts', 'Set `wait`.', []],
  ['a name with a value counts', 'Set `wait: 3`.', []],
  ['a name in a fence counts', fenced('yaml', 'with:\n  wait: 3'), []],
  ['a name between double backticks counts', 'Set ``wait``.', []],
  ['a name on two lines of a list in YAML counts', fenced('yaml', 'a:\n  - wait:\n      1'), []],
  ['a name in the middle of code does not count', 'It prints `Please wait:` or `no wait`.', ['wait']],
  ['a name in a command does not count', fenced('sh', 'echo wait'), ['wait']],
  ['a name in plain prose does not count', 'Please wait.', ['wait']],
  ['a name inside a longer one does not count', 'Set `wait-minutes` or `no_wait`.', ['wait']],
];

for (const [name, markdown, expected] of NAMES) {
  test(name, () => assert.deepEqual(unnamed(sectionsOf(markdown), ['wait']), expected));
}

const table = (...rows: readonly string[]): string =>
  ['| Input | Required | Default | Value |', '| --- | --- | --- | --- |', ...rows, ''].join('\n');

const INPUTS: readonly (readonly [name: string, input: Input | null, markdown: string, expected: readonly string[]])[] =
  [
    ['a matching row passes', { default: 'a b' }, table('| `x` | no | `a b` | X |'), []],
    ['a missing table', { default: '' }, '', ['`x` has no row']],
    ['a table without rows', { default: '' }, table(), ['`x` has no row']],
    [
      'a row in a fence does not count',
      { default: '' },
      fenced('', table('| `x` | no | empty | X |')),
      ['`x` has no row'],
    ],
    ['a renamed input', { default: '' }, table('| `y` | no | empty | X |'), ['`x` has no row', '`y` is not an input']],
    ['another default', { default: '2' }, table('| `x` | no | `1` | X |'), ['`x` has the default "2"']],
    [
      'a default of false or 0 is not empty',
      { default: false },
      table('| `x` | no | empty | X |'),
      ['`x` has the default "false"'],
    ],
    ['a numeric default passes', { default: 0 }, table('| `x` | no | `0` | X |'), []],
    ['an empty default is written as empty', { default: '' }, table('| `x` | no | empty, which means `y` | X |'), []],
    [
      'a default that the table calls empty',
      { default: 'y' },
      table('| `x` | no | empty, which means `y` | X |'),
      ['`x` has the default "y"'],
    ],
    [
      'a default with other words in its cell',
      { default: 'y' },
      table('| `x` | no | not `y` | X |'),
      ['`x` has the default "y"'],
    ],
    [
      'a default next to a link',
      { default: 'a' },
      `${table('| `x` | no | `b`, [see](#list) | X |')}\n## List\n\n${fenced('text', 'a')}`,
      ['`x` has the default "a"'],
    ],
    ['an empty default in a blank cell', { default: '' }, table('| `x` | no | | X |'), ['`x` has the default ""']],
    ['an input without any settings is optional and empty', null, table('| `x` | no | empty | X |'), []],
    ['a required input has a blank default', { required: true }, table('| `x` | yes | | X |'), []],
    [
      'a required input with a default in the table',
      { required: true },
      table('| `x` | yes | `1` | X |'),
      ['`x` has no default'],
    ],
    [
      'a required input that the table calls optional',
      { required: true },
      table('| `x` | no | | X |'),
      ['`x` is required'],
    ],
    [
      'an optional input that the table calls required',
      { default: '1' },
      table('| `x` | yes | `1` | X |'),
      ['`x` is optional'],
    ],
    ['a blank cell for Required', { default: '1' }, table('| `x` | | `1` | X |'), ['`x` is optional']],
    ['an input that one path needs is optional', { default: '' }, table('| `x` | on `api` | empty | X |'), []],
    ['a table without the column Required', { default: '1' }, '| Input | Default |\n| --- | --- |\n| `x` | `1` |', []],
    ['a default on several lines', { default: 'a\nb\n' }, table('| `x` | no | `a`, `b` | X |'), []],
    [
      'a default on several lines in another order',
      { default: 'a\nb\n' },
      table('| `x` | no | `b`, `a` | X |'),
      ['`x` has the default "a\\nb\\n"'],
    ],
    ['a default with an escaped pipe', { default: 'a|b' }, table('| `x` | no | `a\\|b` | X |'), []],
    [
      'a default behind a link',
      { default: 'a\nb\n' },
      `${table('| `x` | no | [see](#the-x-list) | X |')}\n## The \`x\` list\n\n${fenced('text', 'a\nb')}`,
      [],
    ],
    [
      'a default behind a link to another list',
      { default: 'a\n' },
      `${table('| `x` | no | [see](#list) | X |')}\n## List\n\n${fenced('text', 'b')}`,
      ['`x` has the default "a\\n"'],
    ],
    [
      'a default behind a link to no section',
      { default: 'a\n' },
      table('| `x` | no | [see](#gone) | X |'),
      ['`x` has the default "a\\n"'],
    ],
  ];

for (const [name, input, markdown, expected] of INPUTS) {
  test(name, () => {
    const sections = sectionsOf(markdown);
    const rows = sections.flatMap((each) => each.rows);
    assert.deepEqual(inputProblems(rows, { x: input }, sections), expected);
  });
}

const EMPTY = { inputs: {}, names: [] };
const SETTINGS = { inputs: { a: null }, secrets: { B: null }, outputs: { c: null } };

test('an empty file has no interface', () => assert.deepEqual(interfaceOf(null), EMPTY));
test('a workflow that nothing calls has no interface', () => {
  assert.deepEqual(interfaceOf({ on: { push: null } }), EMPTY);
});
test('a callable workflow without settings has an empty interface', () => {
  for (const on of ['workflow_call', ['workflow_call'], { workflow_call: null }, { workflow_call: { inputs: null } }]) {
    assert.deepEqual(interfaceOf({ on }), EMPTY);
  }
});
test('a callable workflow has its inputs, secrets and outputs', () => {
  assert.deepEqual(interfaceOf({ on: { push: null, workflow_call: SETTINGS } }), {
    inputs: { a: null },
    names: ['a', 'B', 'c'],
  });
});
test('an action has its inputs and outputs', () => {
  const { inputs, outputs } = SETTINGS;
  assert.deepEqual(interfaceOf({ inputs, outputs, runs: {} }), { inputs: { a: null }, names: ['a', 'c'] });
});

test('a heading in a fence starts no section', () => {
  const markdown = `# One\n\n${fenced('yaml', '# As before.')}\n## Two ##\n`;
  assert.deepEqual(
    sectionsOf(markdown).map(({ heading }) => heading),
    ['', 'One', 'Two'],
  );
});
