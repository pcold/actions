import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { checkRepository, findingsIn, linesOf, matchesGlob } from './check.ts';

const defaults = {
  generatedPaths: linesOf(`
    **/generated/**
    **/*.generated.*
    **/*.pb.go
    **/*.pb.ts
    **/*_pb2.py
  `),
  excludePaths: [] as string[],
};

function repository(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'no-comments-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
  const git = (...args: readonly string[]): string =>
    execFileSync('git', [...identity, ...args], { cwd: directory, encoding: 'utf8' }).trim();
  const commit = (files: Record<string, string | null>): string => {
    for (const [path, content] of Object.entries(files)) {
      const file = join(directory, path);
      if (content === null) {
        rmSync(file);
      } else {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, content);
      }
    }
    git('add', '--all');
    git('commit', '--quiet', '--allow-empty', '--message', 'Change');
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet', '--initial-branch', 'main');
  return { directory, git, commit };
}

function findingsAfter(
  context: TestContext,
  before: Record<string, string>,
  after: Record<string, string | null>,
  options = defaults,
) {
  const { directory, commit } = repository(context);
  const base = commit(before);
  const head = commit(after);
  return checkRepository(directory, base, head, options);
}

test('a glob matches the whole path and ignores case', () => {
  assert.equal(matchesGlob('pkg/Generated/a.go', '**/generated/**'), true);
  assert.equal(matchesGlob('src/a.ts', '**/*.generated.*'), false);
  assert.equal(matchesGlob('docs/readme.md', '*.md'), false);
  assert.equal(matchesGlob('readme.md', '*.md'), true);
});

test('a plain added comment fails', (context) => {
  const found = findingsAfter(context, { 'src/a.ts': 'export const n = 1;\n' }, { 'src/a.ts': 'export const n = 1;\n// hidden\n' });
  assert.deepEqual(
    found.map(({ path, line }) => `${path}:${line}`),
    ['src/a.ts:2'],
  );
});

test('an added Python comment fails', (context) => {
  const found = findingsAfter(context, { 'app.py': 'n = 1\n' }, { 'app.py': 'n = 1\n# hidden\n' });
  assert.equal(found.length, 1);
  assert.equal(found[0]?.path, 'app.py');
});

test('an added SQL comment fails', (context) => {
  const found = findingsAfter(context, { 'q.sql': 'select 1;\n' }, { 'q.sql': 'select 1;\n-- hidden\n' });
  assert.equal(found.length, 1);
});

test('an added HTML comment fails', (context) => {
  const found = findingsAfter(context, { 'page.html': '<p>Hi</p>\n' }, { 'page.html': '<p>Hi</p>\n<!-- hidden -->\n' });
  assert.equal(found.length, 1);
});

test('an added Javadoc block fails', (context) => {
  const found = findingsAfter(
    context,
    { 'A.java': 'class A {}\n' },
    { 'A.java': '/**\n * hidden\n */\nclass A {}\n' },
  );
  assert.ok(found.length >= 1);
  assert.equal(found[0]?.path, 'A.java');
});

test('a suppression with no reason fails', (context) => {
  const found = findingsAfter(
    context,
    { 'src/a.ts': 'export const n = 1;\n' },
    { 'src/a.ts': 'export const n = 1; // eslint-disable-next-line no-console\n' },
  );
  assert.equal(found.length, 1);
});

test('a ts-expect-error with no reason fails', (context) => {
  const found = findingsAfter(
    context,
    { 'src/a.ts': 'export const n = 1;\n' },
    { 'src/a.ts': '// @ts-expect-error\nexport const n = 1;\n' },
  );
  assert.equal(found.length, 1);
});

test('a noqa with no reason fails', (context) => {
  const found = findingsAfter(context, { 'app.py': 'n = 1\n' }, { 'app.py': 'n = 1  # noqa: E501\n' });
  assert.equal(found.length, 1);
});

test('a license header at the top of a file passes', (context) => {
  const found = findingsAfter(
    context,
    {},
    {
      'src/a.ts': '// Copyright 2026 Example\n// SPDX-License-Identifier: MIT\nexport const n = 1;\n',
    },
  );
  assert.deepEqual(found, []);
});

test('a suppression with a reason passes', (context) => {
  const found = findingsAfter(
    context,
    { 'src/a.ts': 'export const n = 1;\n' },
    {
      'src/a.ts':
        'export const n = 1; // eslint-disable-next-line no-console -- CLI output\n// @ts-expect-error stub is wrong\n',
    },
  );
  assert.deepEqual(found, []);
});

test('a Python suppression with a reason passes', (context) => {
  const found = findingsAfter(
    context,
    { 'app.py': 'n = 1\n' },
    { 'app.py': 'n = 1  # noqa: E501 wrapped by the generator\nvalue = 1  # type: ignore[arg-type] stub is wrong\n' },
  );
  assert.deepEqual(found, []);
});

test('a generated file passes', (context) => {
  const found = findingsAfter(
    context,
    {},
    { 'api/client.generated.ts': '// generated\nexport const n = 1;\n' },
  );
  assert.deepEqual(found, []);
});

test('a generated marker passes', (context) => {
  const found = findingsAfter(context, {}, { 'src/a.ts': '// Code generated by tool. DO NOT EDIT.\nexport const n = 1;\n' });
  assert.deepEqual(found, []);
});

test('a removed comment passes', (context) => {
  const found = findingsAfter(
    context,
    { 'src/a.ts': '// old\nexport const n = 1;\n' },
    { 'src/a.ts': 'export const n = 1;\n' },
  );
  assert.deepEqual(found, []);
});

test('an unchanged comment passes', (context) => {
  const found = findingsAfter(
    context,
    { 'src/a.ts': '// keep\nexport const n = 1;\n' },
    { 'src/a.ts': '// keep\nexport const n = 2;\n' },
  );
  assert.deepEqual(found, []);
});

test('a URL or slashes inside a string literal pass', (context) => {
  const found = findingsAfter(
    context,
    { 'src/a.ts': 'export const n = 1;\n' },
    { 'src/a.ts': 'export const url = "https://example.com/path";\nexport const slashes = "// not a comment";\n' },
  );
  assert.deepEqual(found, []);
});

test('a shebang passes', (context) => {
  const found = findingsAfter(context, {}, { 'run.sh': '#!/usr/bin/env bash\necho hi\n' });
  assert.deepEqual(found, []);
});

test('an encoding line passes', (context) => {
  const found = findingsAfter(context, {}, { 'app.py': '# -*- coding: utf-8 -*-\nn = 1\n' });
  assert.deepEqual(found, []);
});

test('a Markdown file passes', (context) => {
  const found = findingsAfter(context, {}, { 'README.md': '# Title\n\nA paragraph.\n' });
  assert.deepEqual(found, []);
});

test('a txt file passes', (context) => {
  const found = findingsAfter(context, {}, { 'notes.txt': '# not checked\n' });
  assert.deepEqual(found, []);
});

test('a type ignore with no reason fails', (context) => {
  const found = findingsAfter(context, { 'app.py': 'n = 1\n' }, { 'app.py': 'n = 1  # type: ignore[arg-type]\n' });
  assert.equal(found.length, 1);
});

test('a Suppress annotation with a reason passes', (context) => {
  const found = findingsAfter(
    context,
    { 'A.java': 'class A {}\n' },
    { 'A.java': 'class A {\n  @SuppressWarnings("unchecked") // legacy API\n  int n;\n}\n' },
  );
  assert.deepEqual(found, []);
});

test('an excluded path passes', (context) => {
  const found = findingsAfter(
    context,
    { 'vendor/a.ts': 'export const n = 1;\n' },
    { 'vendor/a.ts': 'export const n = 1;\n// hidden\n' },
    { ...defaults, excludePaths: ['vendor/**'] },
  );
  assert.deepEqual(found, []);
});

test('findingsIn reports the added comment line', () => {
  const found = findingsIn(
    new Map([['src/a.ts', { content: 'export const n = 1;\n// hidden\n', added: new Set([2]) }]]),
    defaults,
  );
  assert.equal(found[0]?.line, 2);
});

test('the command prints annotations and fails', (context) => {
  const { directory, commit } = repository(context);
  const base = commit({ 'src/a.ts': 'export const n = 1;\n' });
  const head = commit({ 'src/a.ts': 'export const n = 1;\n// hidden\n' });
  const run = spawnSync(process.execPath, [join(import.meta.dirname, 'main.ts')], {
    cwd: directory,
    env: { ...process.env, BASE_SHA: base, HEAD_SHA: head, GENERATED_PATHS: '', EXCLUDE_PATHS: '' },
    encoding: 'utf8',
  });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /::error file=src\/a.ts,line=2::/);
  assert.match(run.stdout, /No comments: 1 added comment/);
});
