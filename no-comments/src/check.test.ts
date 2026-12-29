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
    { 'src/a.ts': '// eslint-disable-next-line no-console\nexport const n = 1;\n' },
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
  const found = findingsAfter(context, { 'app.py': 'n = 1\n' }, { 'app.py': '# noqa: E501\nn = 1\n' });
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
        '// eslint-disable-next-line no-console -- CLI output\n// @ts-expect-error: stub is wrong\nexport const n = 1;\n',
    },
  );
  assert.deepEqual(found, []);
});

test('a Python suppression with a reason passes', (context) => {
  const found = findingsAfter(
    context,
    { 'app.py': 'n = 1\n' },
    { 'app.py': '# noqa: E501: wrapped by the generator\nn = 1\n# type: ignore[arg-type]: stub is wrong\nvalue = 1\n' },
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

test('a trailing comment is out of scope', (context) => {
  const found = findingsAfter(
    context,
    { 'src/a.ts': 'export const n = 1;\n' },
    { 'src/a.ts': 'export const n = 2; // keep\n' },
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
  const found = findingsAfter(context, { 'app.py': 'n = 1\n' }, { 'app.py': '# type: ignore[arg-type]\nn = 1\n' });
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

test('a multi-line template literal with a URL passes', (context) => {
  const found = findingsAfter(
    context,
    { 'src/a.ts': 'export const n = 1;\n' },
    { 'src/a.ts': 'export const help = `\n  See https://example.com\n`;\n' },
  );
  assert.deepEqual(found, []);
});

test('shell parameters, a YAML anchor, and a regex that ends in slashes pass', (context) => {
  const found = findingsAfter(
    context,
    { 'run.sh': 'echo hi\n', 'cfg.yml': 'name: a\n', 'src/a.ts': 'export const n = 1;\n' },
    {
      'run.sh': 'if [ $# -eq 0 ]; then echo ${#items[@]} ${name#prefix}; fi\n',
      'cfg.yml': 'url: http://host/page#anchor\n',
      'src/a.ts': 'export const re = /^https?:\\/\\//;\n',
    },
  );
  assert.deepEqual(found, []);
});

test('a block suppression with no reason fails', (context) => {
  const found = findingsAfter(context, { 'src/a.ts': 'export const n = 1;\n' }, { 'src/a.ts': '/* @ts-ignore */\nexport const n = 1;\n' });
  assert.equal(found.length, 1);
});

test('a CSS url with slashes passes', (context) => {
  const found = findingsAfter(
    context,
    { 'a.css': 'a { color: red; }\n' },
    { 'a.css': 'a { background: url(https://example.com/a.png); }\n' },
  );
  assert.deepEqual(found, []);
});

test('a path with a space is checked', (context) => {
  const found = findingsAfter(context, { 'my file.ts': 'export const n = 1;\n' }, { 'my file.ts': 'export const n = 1;\n// hidden\n' });
  assert.equal(found[0]?.path, 'my file.ts');
});

test('a later encoding comment fails', (context) => {
  const found = findingsAfter(
    context,
    { 'src/a.ts': 'export const n = 1;\n' },
    { 'src/a.ts': 'export const n = 1;\n// Content encoding: must be gzip\n' },
  );
  assert.equal(found.length, 1);
});

test('a comment after a license header fails', (context) => {
  const found = findingsAfter(
    context,
    {},
    { 'src/a.ts': '// Copyright 2026 Example\n\n// Explains what this module does\nexport const n = 1;\n' },
  );
  assert.equal(found.length, 1);
  assert.equal(found[0]?.line, 3);
});

test('a generated phrase below the header does not exempt the file', (context) => {
  const found = findingsAfter(
    context,
    { 'src/a.ts': 'export const n = 1;\n' },
    { 'src/a.ts': 'export const n = 1;\n// Invoices generated by the nightly job\n' },
  );
  assert.equal(found.length, 1);
});

test('noqa with two codes and no reason fails', (context) => {
  const found = findingsAfter(context, { 'app.py': 'n = 1\n' }, { 'app.py': '# noqa: E501, W291\nn = 1\n' });
  assert.equal(found.length, 1);
});

test('a Suppress annotation with no reason fails', (context) => {
  const found = findingsAfter(
    context,
    { 'A.java': 'class A {}\n' },
    { 'A.java': 'class A {\n  @SuppressWarnings("unchecked")\n  int n;\n}\n' },
  );
  assert.equal(found.length, 1);
});

test('a shellcheck suppression with a reason passes', (context) => {
  const found = findingsAfter(
    context,
    { 'run.sh': 'echo hi\n' },
    { 'run.sh': '# shellcheck disable=SC2086 -- word splitting is wanted\necho $x\n' },
  );
  assert.deepEqual(found, []);
});

test('an added line that starts with plus plus keeps later line numbers', (context) => {
  const found = findingsAfter(
    context,
    { 'src/a.ts': 'let i = 0;\n' },
    { 'src/a.ts': 'let i = 0;\n++i;\n// hidden\n' },
  );
  assert.deepEqual(
    found.map(({ line }) => line),
    [3],
  );
});

test('a rename of a file with comments passes', (context) => {
  const { directory, git, commit } = repository(context);
  const base = commit({ 'src/a.ts': '// keep\nexport const n = 1;\n' });
  git('mv', 'src/a.ts', 'src/b.ts');
  git('commit', '--quiet', '--message', 'Rename');
  const head = git('rev-parse', 'HEAD');
  assert.deepEqual(checkRepository(directory, base, head, defaults), []);
});

test('gitattributes cannot hide an added comment', (context) => {
  const found = findingsAfter(
    context,
    { '.gitattributes': '*.ts -diff\n', 'src/a.ts': 'export const n = 1;\n' },
    { 'src/a.ts': 'export const n = 1;\n// hidden\n' },
  );
  assert.equal(found[0]?.path, 'src/a.ts');
});

test('a submodule add does not crash the check', (context) => {
  const { directory, git, commit } = repository(context);
  const base = commit({ 'src/a.ts': 'export const n = 1;\n' });
  const sub = mkdtempSync(join(tmpdir(), 'no-comments-sub-'));
  context.after(() => rmSync(sub, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', '--initial-branch', 'main'], { cwd: sub });
  writeFileSync(join(sub, 'lib.ts'), 'export const n = 1;\n');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'add', '--all'], { cwd: sub });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--message', 'Init'], { cwd: sub });
  git('-c', 'protocol.file.allow=always', 'submodule', 'add', sub, 'vendor/lib');
  git('commit', '--quiet', '--message', 'Submodule');
  const head = git('rev-parse', 'HEAD');
  assert.deepEqual(checkRepository(directory, base, head, defaults), []);
});

test('a TypeScript encoding comment fails', (context) => {
  const found = findingsAfter(context, {}, { 'src/a.ts': '// Encoding: we base64 this\nexport const n = 1;\n' });
  assert.equal(found.length, 1);
});

test('a Python encoding line on line 2 passes', (context) => {
  const found = findingsAfter(context, {}, { 'app.py': 'n = 1\n# -*- coding: utf-8 -*-\n' });
  assert.deepEqual(found, []);
});

test('a block license header may contain a blank line', (context) => {
  const found = findingsAfter(
    context,
    {},
    { 'src/a.ts': '/*\n * Copyright 2026 Example\n *\n * Permission is hereby granted\n */\nexport const n = 1;\n' },
  );
  assert.deepEqual(found, []);
});

test('a license word alone does not allow a header', (context) => {
  const found = findingsAfter(context, {}, { 'src/a.ts': '// Poll the license server before start\nexport const n = 1;\n' });
  assert.equal(found.length, 1);
});

test('punctuation alone is not a suppression reason', (context) => {
  const found = findingsAfter(
    context,
    { 'src/a.ts': 'export const n = 1;\n', 'app.py': 'n = 1\n' },
    { 'src/a.ts': '// @ts-ignore:\n// @ts-expect-error -\nexport const n = 1;\n', 'app.py': '# type: ignore -\nn = 1\n' },
  );
  assert.equal(found.length, 3);
});

test('a Suppress string in TypeScript is not a suppression', (context) => {
  const found = findingsAfter(
    context,
    { 'src/a.ts': 'export const n = 1;\n' },
    { 'src/a.ts': 'export const label = \'@SuppressWarnings("unchecked")\';\n' },
  );
  assert.deepEqual(found, []);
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
  assert.match(run.stdout, /::error file=src\/a.ts,line=2::Added comment at src\/a.ts:2:/);
  assert.match(run.stdout, /No comments: 1 added comment/);
});

test('an HTML comment after a multi-line license header fails', (context) => {
  const found = findingsAfter(
    context,
    {},
    { 'page.html': '<!--\n Copyright 2026 Example\n-->\n\n<!-- explains the page -->\n<p>Hi</p>\n' },
  );
  assert.equal(found.length, 1);
  assert.equal(found[0]?.line, 5);
});

test('an XML declaration, a blank line, and a generated marker stay allowed', (context) => {
  const found = findingsAfter(
    context,
    {},
    {
      'pom.xml': '<?xml version="1.0"?>\n<!-- Copyright 2026 Example -->\n<root/>\n',
      'run.sh': '#!/bin/sh\n\n# Copyright 2026 Example\necho hi\n',
      'gen.go': '// Copyright 2026 Example\n\n// Code generated by mockgen. DO NOT EDIT.\npackage gen\n',
    },
  );
  assert.deepEqual(found, []);
});

test('a comma-separated suppression list is not a reason', (context) => {
  const found = findingsAfter(
    context,
    { 'app.py': 'n = 1\n', 'src/a.go': 'package a\n' },
    { 'app.py': '# pylint: disable=unused-import, wrong-import-order\nn = 1\n', 'src/a.go': '//nolint:errcheck, gosec\n//nolint: errcheck\npackage a\n' },
  );
  assert.equal(found.length, 3);
});

test('code after a Suppress annotation is not a reason', (context) => {
  const found = findingsAfter(
    context,
    { 'A.java': 'class A {}\n', 'A.kt': 'class A\n' },
    {
      'A.java': 'class A {\n  @SuppressWarnings("unchecked") List<String> list;\n  @SuppressWarnings({"unchecked",\n    "rawtypes"})\n  int n;\n}\n',
      'A.kt': '@Suppress("UNCHECKED_CAST") val x = y as String\n',
    },
  );
  assert.ok(found.length >= 3);
});

test('a Suppress annotation with a reason on its last line passes', (context) => {
  const found = findingsAfter(
    context,
    { 'A.java': 'class A {}\n' },
    { 'A.java': 'class A {\n  @SuppressWarnings({"unchecked",\n    "rawtypes"}) // legacy API\n  int n;\n}\n' },
  );
  assert.deepEqual(found, []);
});

test('a line inside a heredoc, a Python string, or a YAML block is not a comment', (context) => {
  const found = findingsAfter(
    context,
    { 'run.sh': 'echo hi\n', 'app.py': 'n = 1\n', 'cfg.yml': 'name: a\n' },
    {
      'run.sh': "cat <<'EOF'\n# Title\nEOF\n",
      'app.py': 'text = """\n# Title\n"""\n',
      'cfg.yml': 'body: |\n  # Title\nname: a\n',
    },
  );
  assert.deepEqual(found, []);
});

test('a quoted path is checked', (context) => {
  const found = findingsAfter(context, { 'we"ird.ts': 'export const n = 1;\n' }, { 'we"ird.ts': 'export const n = 1;\n// hidden\n' });
  assert.equal(found[0]?.path, 'we"ird.ts');
});
