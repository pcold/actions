import { execFileSync } from 'node:child_process';

export interface Finding { readonly path: string; readonly line: number; readonly text: string }
export interface Options { readonly generatedPaths: readonly string[]; readonly excludePaths: readonly string[] }
interface Comment { readonly line: number; readonly text: string; readonly only: boolean }
interface Syntax { readonly line: readonly string[]; readonly block: readonly (readonly [string, string])[]; readonly strings: readonly string[]; readonly flags: string }

const C: Syntax = { line: ['//'], block: [['/*', '*/']], strings: ['"', "'", '`'], flags: '' };
const JS: Syntax = { ...C, flags: 'js' };
const HASH: Syntax = { line: ['#'], block: [], strings: ['"', "'"], flags: '' };
const HTML: Syntax = { line: [], block: [['<!--', '-->']], strings: ['"', "'"], flags: 'html' };
const BY_EXT: Record<string, Syntax> = {
  js: JS, jsx: JS, mjs: JS, cjs: JS, ts: JS, tsx: JS, mts: JS, cts: JS,
  java: C, kt: C, kts: C, c: C, h: C, cc: C, cpp: C, hpp: C, cs: C, go: C, swift: C,
  rs: { ...C, strings: ['"'], flags: 'rust' },
  css: { line: [], block: C.block, strings: ['"', "'"], flags: 'css' },
  scss: { ...C, flags: 'css' }, less: { ...C, flags: 'css' },
  py: HASH, pyi: HASH, rb: HASH,
  sh: { ...HASH, flags: 'shell' }, bash: { ...HASH, flags: 'shell' }, zsh: { ...HASH, flags: 'shell' },
  yml: { ...HASH, flags: 'yaml' }, yaml: { ...HASH, flags: 'yaml' },
  sql: { line: ['--'], block: C.block, strings: ['"', "'"], flags: '' },
  html: HTML, htm: HTML, xml: HTML,
};
const LICENSE = /copyright|license|SPDX-License-Identifier|all rights reserved/i;
const ENCODING = /coding[:=]\s*[-\w.]+/i;
const GENERATED = /^(?:@generated\b|Code generated\b.*\bDO NOT EDIT\b|This file was automatically generated\b)/i;
const PROSE = new Set(['md', 'markdown', 'txt', 'rst', 'adoc']);

export function linesOf(value = ''): readonly string[] {
  return value.split('\n').map((line) => line.trim()).filter(Boolean);
}

export function matchesGlob(path: string, glob: string): boolean {
  let source = '';
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!;
    if (char === '*' && glob[i + 1] === '*') {
      source += glob[i + 2] === '/' ? '(?:.*/)?' : '.*';
      i += glob[i + 2] === '/' ? 2 : 1;
    } else source += char === '*' ? '[^/]*' : char === '?' ? '[^/]' : /[.+^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
  }
  return new RegExp(`^${source}$`, 'i').test(path);
}

function syntaxOf(path: string): Syntax | undefined {
  const name = path.split('/').pop() ?? path;
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  return !ext || PROSE.has(ext) ? undefined : BY_EXT[ext];
}

export function commentsIn(content: string, syntax: Syntax): readonly Comment[] {
  const found: Comment[] = [];
  let block: string | undefined, quote: string | undefined, interpolate = 0, dollar = 0, tag = false, prev = '';
  content.split('\n').forEach((line, row) => {
    let col = 0, text = '', only = true, seen = Boolean(block);
    while (col < line.length) {
      if (block) {
        const end = line.indexOf(block, col);
        text += line.slice(col, end === -1 ? line.length : end + block.length);
        if (end === -1) break;
        col = end + block.length;
        block = undefined;
        continue;
      }
      if (quote) {
        if (line[col] === '\\' && quote !== '`') col += 2;
        else if (quote === '`' && line[col] === '$' && line[col + 1] === '{') {
          interpolate += 1; quote = undefined; only = false; col += 2;
        } else if (line.startsWith(quote, col)) { col += quote.length; quote = undefined; }
        else col += 1;
        continue;
      }
      if (interpolate > 0 && line[col] === '}') { interpolate -= 1; quote = '`'; col += 1; continue; }
      if (syntax.flags === 'shell' && line.startsWith('${', col)) { dollar += 1; only = false; col += 2; continue; }
      if (dollar > 0 && line[col] === '}') { dollar -= 1; col += 1; continue; }
      if (syntax.flags === 'html') { if (line[col] === '<') tag = true; if (line[col] === '>') tag = false; }
      if (syntax.flags === 'css' && line.startsWith('url(', col)) {
        const end = line.indexOf(')', col); col = end === -1 ? line.length : end + 1; only = false; continue;
      }
      if (syntax.strings.includes("'") && (line.startsWith("'''", col) || line.startsWith('"""', col))) {
        quote = line.slice(col, col + 3); only = false; col += 3; continue;
      }
      if (syntax.flags === 'rust' && line[col] === "'") {
        const life = /^'[A-Za-z_][A-Za-z0-9_]*/.exec(line.slice(col));
        if (life && line[col + life[0].length] !== "'") { only = false; col += life[0].length; continue; }
      }
      if (syntax.strings.includes(line[col]!) && (syntax.flags !== 'html' || tag)) {
        quote = line[col]!; only = false; col += 1; continue;
      }
      if (syntax.flags === 'js' && line[col] === '/' && line[col + 1] !== '/' && line[col + 1] !== '*' && (prev === '' || /[=(:,!&|?{};[~^%+\-*<]$/.test(prev))) {
        col += 1;
        while (col < line.length && line[col] !== '/') col += line[col] === '\\' ? 2 : 1;
        col += 1; only = false; prev = '/'; continue;
      }
      const opened = syntax.block.find(([start]) => line.startsWith(start, col));
      if (opened) { seen = true; text += opened[0]; block = opened[1]; col += opened[0].length; continue; }
      const token = syntax.line.find((item) => line.startsWith(item, col));
      if (token) {
        const spaced = syntax.flags !== 'shell' && syntax.flags !== 'yaml';
        if (token !== '#' || spaced || ((col === 0 || /\s/.test(line[col - 1]!)) && dollar === 0)) {
          seen = true; text += line.slice(col); break;
        }
      }
      if (!/\s/.test(line[col]!)) { only = false; prev = line.slice(0, col + 1).trimEnd(); }
      col += 1;
    }
    if (quote && quote.length === 1 && quote !== '`') quote = undefined;
    if (seen) found.push({ line: row + 1, text: text || line, only });
  });
  return found;
}

const bodyOf = (text: string): string => text.replace(/^\s*(?:\/\/|\/\*+|<!--|#|--|\*+)/, '').replace(/(?:\*\/|-->)\s*$/, '').trim();

function allowedSuppression(body: string, code: string): boolean | undefined {
  const rules: readonly [RegExp, (match: RegExpExecArray) => boolean][] = [
    [/^eslint-disable(?:-next-line|-line)?\b(.*)$/i, (match) => /--\s*\S/.test(match[1] ?? '')],
    [/^@ts-(?:expect-error|ignore)\b(.*)$/i, (match) => (match[1] ?? '').trim().length > 0],
    [/^noqa\b(?::\s*[A-Z]+\d+(?:[,\s]+[A-Z]+\d+)*)?\s*(.*)$/i, (match) => (match[1] ?? '').trim().length > 0],
    [/^type:\s*ignore(?:\[[^\]]*\])?(.*)$/i, (match) => (match[1] ?? '').trim().length > 0],
    [/^shellcheck\s+disable=\S+(.*)$/i, (match) => (match[1] ?? '').replace(/^[\s#:-]+/, '').length > 0],
    [/^nolint(?::\S+)?\b(.*)$/i, (match) => (match[1] ?? '').replace(/^[\s/:.-]+/, '').length > 0],
    [/^pylint:\s*disable=\S+(.*)$/i, (match) => (match[1] ?? '').replace(/^[\s#:-]+/, '').length > 0],
  ];
  for (const [pattern, ok] of rules) {
    const match = pattern.exec(body);
    if (match) return ok(match);
  }
  if (!/@Suppress(?:Warnings)?\s*\(/i.test(`${body} ${code}`)) return undefined;
  const after = body.replace(/.*@Suppress(?:Warnings)?\s*\([^)]*\)/i, '').replace(/^[:\-\s]+/, '');
  return after.length > 0 || (/@Suppress(?:Warnings)?\s*\(/i.test(code) && body.replace(/^[:\-\s]+/, '').length > 0);
}

function leading(lines: readonly string[], comments: readonly Comment[]): readonly Comment[] {
  const at = new Map(comments.map((comment) => [comment.line, comment]));
  const out: Comment[] = [];
  let index = lines[0]?.startsWith('#!') ? 1 : 0;
  if (ENCODING.test(lines[index] ?? '') && at.get(index + 1)?.only) index += 1;
  while (index < lines.length && (lines[index] ?? '').trim() && at.get(index + 1)?.only) out.push(at.get(1 + index++)!);
  return out;
}

const git = (cwd: string, ...args: readonly string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: Infinity });

function addedLines(diff: string): Set<number> {
  const added = new Set<number>();
  let next = 0;
  for (const line of diff.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
    if (hunk) next = Number(hunk[1]);
    else if (line.startsWith('+') && !line.startsWith('+++')) added.add(next++);
    else if (line.startsWith(' ')) next += 1;
  }
  return added;
}

export function findingsIn(files: ReadonlyMap<string, { readonly content: string; readonly added: ReadonlySet<number> }>, options: Options): readonly Finding[] {
  const findings: Finding[] = [];
  for (const [path, file] of files) {
    if ([...options.excludePaths, ...options.generatedPaths].some((glob) => matchesGlob(path, glob))) continue;
    const syntax = syntaxOf(path);
    if (!syntax || file.content.includes('\0')) continue;
    const lines = file.content.split('\n');
    const comments = commentsIn(file.content, syntax);
    const head = leading(lines, comments);
    if (head.some((comment) => GENERATED.test(bodyOf(comment.text)))) continue;
    const allow = new Set<number>();
    if (lines[0]?.startsWith('#!')) allow.add(1);
    if (ENCODING.test(lines[lines[0]?.startsWith('#!') ? 1 : 0] ?? '')) allow.add(lines[0]?.startsWith('#!') ? 2 : 1);
    if (head.some((comment) => LICENSE.test(comment.text))) for (const comment of head) allow.add(comment.line);
    const byLine = new Map(comments.map((comment) => [comment.line, comment]));
    for (const line of [...file.added].sort((a, b) => a - b)) {
      const raw = lines[line - 1] ?? '';
      const comment = byLine.get(line);
      if (allow.has(line)) continue;
      if (comment ? allowedSuppression(bodyOf(comment.text), raw) !== true : /@Suppress(?:Warnings)?\s*\(/.test(raw) && allowedSuppression('', raw) !== true) {
        findings.push({ path, line, text: raw.trim() });
      }
    }
  }
  return findings;
}

export function checkRepository(cwd: string, base: string, head: string, options: Options): readonly Finding[] {
  const fork = git(cwd, 'merge-base', base, head).trim();
  const paths = git(cwd, '-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=ACMR', '-z', '--find-renames', fork, head).split('\0').filter(Boolean);
  const files = new Map<string, { content: string; added: Set<number> }>();
  for (const path of paths) {
    files.set(path, { content: git(cwd, 'show', `${head}:${path}`), added: addedLines(git(cwd, '-c', 'core.quotepath=false', 'diff', '--unified=0', '--no-color', fork, head, '--', path)) });
  }
  return findingsIn(files, options);
}

export function annotation(finding: Finding): string {
  const escape = (value: string): string => value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  return `::error file=${escape(finding.path).replaceAll(':', '%3A').replaceAll(',', '%2C')},line=${finding.line}::Added comment: ${escape(finding.text)}`;
}

