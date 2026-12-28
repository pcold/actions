import { execFileSync } from 'node:child_process';

export interface Finding {
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

export interface Options {
  readonly generatedPaths: readonly string[];
  readonly excludePaths: readonly string[];
}

interface Comment {
  readonly line: number;
  readonly text: string;
  readonly only: boolean;
}

interface Syntax {
  readonly line: readonly string[];
  readonly block: readonly (readonly [string, string])[];
  readonly strings: readonly string[];
  readonly hashSpace?: boolean;
  readonly dollar?: boolean;
  readonly regex?: boolean;
  readonly html?: boolean;
  readonly rust?: boolean;
  readonly cssUrl?: boolean;
}

const PROSE = new Set(['md', 'markdown', 'txt', 'rst', 'adoc']);
const C: Syntax = { line: ['//'], block: [['/*', '*/']], strings: ['"', "'", '`'] };
const JS: Syntax = { ...C, regex: true };
const HASH: Syntax = { line: ['#'], block: [], strings: ['"', "'"] };
const SHELL: Syntax = { ...HASH, hashSpace: true, dollar: true };
const YAML: Syntax = { ...HASH, hashSpace: true };
const SQL: Syntax = { line: ['--'], block: [['/*', '*/']], strings: ['"', "'"] };
const HTML: Syntax = { line: [], block: [['<!--', '-->']], strings: ['"', "'"], html: true };
const CSS: Syntax = { line: [], block: [['/*', '*/']], strings: ['"', "'"], cssUrl: true };
const BY_EXT: Record<string, Syntax> = {
  ...Object.fromEntries('js jsx mjs cjs ts tsx mts cts'.split(' ').map((ext) => [ext, JS])),
  ...Object.fromEntries('java kt kts scala groovy c h cc cpp hpp cs go swift dart gradle'.split(' ').map((ext) => [ext, C])),
  rs: { ...C, strings: ['"'], rust: true },
  css: CSS,
  scss: { ...C, cssUrl: true },
  less: { ...C, cssUrl: true },
  php: { line: ['//', '#'], block: C.block, strings: C.strings },
  ...Object.fromEntries('py pyi rb r pl tf cmake ps1 toml'.split(' ').map((ext) => [ext, HASH])),
  ...Object.fromEntries('sh bash zsh'.split(' ').map((ext) => [ext, SHELL])),
  ...Object.fromEntries('yml yaml'.split(' ').map((ext) => [ext, YAML])),
  ...Object.fromEntries('sql lua hs elm adb ads'.split(' ').map((ext) => [ext, SQL])),
  ...Object.fromEntries('html htm xml svg xhtml'.split(' ').map((ext) => [ext, HTML])),
  vue: { line: C.line, block: [...C.block, ...HTML.block], strings: C.strings },
};

const LICENSE = /copyright|license|SPDX-License-Identifier|all rights reserved/i;
const ENCODING = /coding[:=]\s*[-\w.]+/i;
const GENERATED = /^(?:@generated\b|Code generated\b.*\bDO NOT EDIT\b|This file was automatically generated\b)/i;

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
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += /[.+^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
  }
  return new RegExp(`^${source}$`, 'i').test(path);
}

function syntaxOf(path: string): Syntax | undefined {
  const base = path.split('/').pop() ?? path;
  const dot = base.lastIndexOf('.');
  const ext = dot <= 0 ? '' : base.slice(dot + 1).toLowerCase();
  return !ext || PROSE.has(ext) ? undefined : BY_EXT[ext];
}

function regexAhead(line: string, col: number, prev: string): boolean {
  if (line[col] !== '/' || line[col + 1] === '/' || line[col + 1] === '*') return false;
  return prev === '' || /[=(:,!&|?{};[~^%+\-*<]$/.test(prev) || /\b(?:return|case|throw|else|in|of|typeof|void|await)$/.test(prev);
}

export function commentsIn(content: string, syntax: Syntax): readonly Comment[] {
  const found: Comment[] = [];
  let block: string | undefined;
  let quote: string | undefined;
  let interpolate = 0;
  let dollar = 0;
  let tag = false;
  let prev = '';
  content.split('\n').forEach((line, row) => {
    let col = 0;
    let text = '';
    let only = true;
    let seen = Boolean(block);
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
        const char = line[col]!;
        if (char === '\\' && quote !== '`') col += 2;
        else if (quote === '`' && char === '$' && line[col + 1] === '{') {
          interpolate += 1;
          quote = undefined;
          only = false;
          col += 2;
        } else if (line.startsWith(quote, col)) {
          col += quote.length;
          quote = undefined;
        } else col += 1;
        continue;
      }
      if (interpolate > 0 && line[col] === '}') {
        interpolate -= 1;
        quote = '`';
        col += 1;
        continue;
      }
      if (syntax.dollar && line.startsWith('${', col)) {
        dollar += 1;
        only = false;
        col += 2;
        continue;
      }
      if (dollar > 0 && line[col] === '}') {
        dollar -= 1;
        col += 1;
        continue;
      }
      if (syntax.html) {
        if (line[col] === '<') tag = true;
        if (line[col] === '>') tag = false;
      }
      if (syntax.cssUrl && line.startsWith('url(', col) && !quote) {
        const end = line.indexOf(')', col);
        col = end === -1 ? line.length : end + 1;
        only = false;
        continue;
      }
      const triple =
        syntax.strings.includes("'") && (line.startsWith("'''", col) || line.startsWith('"""', col))
          ? line.slice(col, col + 3)
          : '';
      if (triple) {
        quote = triple;
        only = false;
        col += 3;
        continue;
      }
      if (syntax.rust && line[col] === "'") {
        const life = /^'[A-Za-z_][A-Za-z0-9_]*/.exec(line.slice(col));
        if (life && line[col + life[0].length] !== "'") {
          only = false;
          col += life[0].length;
          continue;
        }
      }
      const canQuote = syntax.strings.includes(line[col]!) && (!syntax.html || tag);
      if (canQuote) {
        quote = line[col]!;
        only = false;
        col += 1;
        continue;
      }
      if (syntax.regex && regexAhead(line, col, prev)) {
        col += 1;
        while (col < line.length) {
          if (line[col] === '\\') col += 2;
          else if (line[col] === '/') {
            col += 1;
            break;
          } else col += 1;
        }
        only = false;
        prev = '/';
        continue;
      }
      const opened = syntax.block.find(([start]) => line.startsWith(start, col));
      if (opened) {
        seen = true;
        text += opened[0];
        block = opened[1];
        col += opened[0].length;
        continue;
      }
      const lineToken = syntax.line.find((token) => line.startsWith(token, col));
      if (lineToken) {
        const hashComment =
          lineToken !== '#' || !syntax.hashSpace || ((col === 0 || /\s/.test(line[col - 1]!)) && dollar === 0);
        if (hashComment) {
          seen = true;
          text += line.slice(col);
          break;
        }
      }
      if (!/\s/.test(line[col]!)) {
        only = false;
        prev = line.slice(0, col + 1).trimEnd();
      }
      col += 1;
    }
    if (quote && quote.length === 1 && quote !== '`') quote = undefined;
    if (seen) found.push({ line: row + 1, text: text || line, only });
  });
  return found;
}

function bodyOf(text: string): string {
  return text
    .replace(/^\s*(?:\/\/|\/\*+|<!--|#|--|\*+)/, '')
    .replace(/(?:\*\/|-->)\s*$/, '')
    .trim();
}

function suppressionAllowed(body: string, code: string): boolean | undefined {
  const eslint = /^eslint-disable(?:-next-line|-line)?\b(.*)$/i.exec(body);
  if (eslint) return /--\s*\S/.test(eslint[1] ?? '');
  const ts = /^@ts-(?:expect-error|ignore)\b(.*)$/i.exec(body);
  if (ts) return (ts[1] ?? '').trim().length > 0;
  const noqa = /^noqa\b(?::\s*[A-Z]+\d+(?:[,\s]+[A-Z]+\d+)*)?\s*(.*)$/i.exec(body);
  if (noqa) return (noqa[1] ?? '').trim().length > 0;
  const ignore = /^type:\s*ignore(?:\[[^\]]*\])?(.*)$/i.exec(body);
  if (ignore) return (ignore[1] ?? '').trim().length > 0;
  const shell = /^shellcheck\s+disable=\S+(.*)$/i.exec(body);
  if (shell) return (shell[1] ?? '').replace(/^[\s#:-]+/, '').length > 0;
  const nolint = /^nolint(?::\S+)?\b(.*)$/i.exec(body);
  if (nolint) return (nolint[1] ?? '').replace(/^[\s/:.-]+/, '').length > 0;
  const pylint = /^pylint:\s*disable=\S+(.*)$/i.exec(body);
  if (pylint) return (pylint[1] ?? '').replace(/^[\s#:-]+/, '').length > 0;
  if (/@Suppress(?:Warnings)?\s*\(/i.test(`${body} ${code}`)) {
    const after = body.replace(/.*@Suppress(?:Warnings)?\s*\([^)]*\)/i, '').replace(/^[:\-\s]+/, '');
    return after.length > 0 || (/@Suppress(?:Warnings)?\s*\(/i.test(code) && body.replace(/^[:\-\s]+/, '').length > 0);
  }
  return undefined;
}

function leadingComments(lines: readonly string[], comments: readonly Comment[]): readonly Comment[] {
  const commentAt = new Map(comments.map((comment) => [comment.line, comment]));
  const leading: Comment[] = [];
  let index = 0;
  if (lines[0]?.startsWith('#!')) index = 1;
  if (ENCODING.test(lines[index] ?? '') && commentAt.get(index + 1)?.only) index += 1;
  while (index < lines.length) {
    if (!(lines[index] ?? '').trim()) break;
    const comment = commentAt.get(index + 1);
    if (!comment?.only) break;
    leading.push(comment);
    index += 1;
  }
  return leading;
}

function headerLines(lines: readonly string[], comments: readonly Comment[]): ReadonlySet<number> {
  const allowed = new Set<number>();
  if (lines[0]?.startsWith('#!')) allowed.add(1);
  const encodingAt = lines[0]?.startsWith('#!') ? 2 : 1;
  if (ENCODING.test(lines[encodingAt - 1] ?? '')) allowed.add(encodingAt);
  const leading = leadingComments(lines, comments);
  if (leading.some((comment) => LICENSE.test(comment.text))) {
    for (const comment of leading) allowed.add(comment.line);
  }
  return allowed;
}

function generatedFile(lines: readonly string[], comments: readonly Comment[]): boolean {
  return leadingComments(lines, comments).some((comment) => GENERATED.test(bodyOf(comment.text)));
}

function git(cwd: string, ...args: readonly string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: Infinity });
}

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

export function findingsIn(
  files: ReadonlyMap<string, { readonly content: string; readonly added: ReadonlySet<number> }>,
  options: Options,
): readonly Finding[] {
  const findings: Finding[] = [];
  for (const [path, file] of files) {
    if (options.excludePaths.some((glob) => matchesGlob(path, glob))) continue;
    if (options.generatedPaths.some((glob) => matchesGlob(path, glob))) continue;
    const syntax = syntaxOf(path);
    if (!syntax || file.content.includes('\0')) continue;
    const lines = file.content.split('\n');
    const comments = commentsIn(file.content, syntax);
    if (generatedFile(lines, comments)) continue;
    const header = headerLines(lines, comments);
    const byLine = new Map(comments.map((comment) => [comment.line, comment]));
    for (const line of [...file.added].sort((a, b) => a - b)) {
      const raw = lines[line - 1] ?? '';
      const comment = byLine.get(line);
      if (header.has(line)) continue;
      if (comment) {
        if (suppressionAllowed(bodyOf(comment.text), raw) === true) continue;
        findings.push({ path, line, text: raw.trim() });
        continue;
      }
      if (/@Suppress(?:Warnings)?\s*\(/.test(raw) && suppressionAllowed('', raw) !== true) {
        findings.push({ path, line, text: raw.trim() });
      }
    }
  }
  return findings;
}

export function checkRepository(cwd: string, base: string, head: string, options: Options): readonly Finding[] {
  const fork = git(cwd, 'merge-base', base, head).trim();
  const paths = git(cwd, '-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=ACMR', '-z', '--find-renames', fork, head)
    .split('\0')
    .filter(Boolean);
  const files = new Map<string, { content: string; added: Set<number> }>();
  for (const path of paths) {
    const added = addedLines(git(cwd, '-c', 'core.quotepath=false', 'diff', '--unified=0', '--no-color', fork, head, '--', path));
    files.set(path, { content: git(cwd, 'show', `${head}:${path}`), added });
  }
  return findingsIn(files, options);
}

export function annotation(finding: Finding): string {
  const escape = (value: string): string => value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  const property = (value: string): string => escape(value).replaceAll(':', '%3A').replaceAll(',', '%2C');
  return `::error file=${property(finding.path)},line=${finding.line}::Added comment: ${escape(finding.text)}`;
}
