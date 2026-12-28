import { execFileSync } from 'node:child_process';

export interface Finding { readonly path: string; readonly line: number; readonly text: string }
export interface Options { readonly generatedPaths: readonly string[]; readonly excludePaths: readonly string[] }
interface Comment { readonly line: number; readonly text: string; readonly block: boolean }
interface Syntax { readonly line: readonly string[]; readonly block: readonly (readonly [string, string])[] }

const C: Syntax = { line: ['//'], block: [['/*', '*/']] };
const HASH: Syntax = { line: ['#'], block: [] };
const BY_EXT: Record<string, Syntax> = {
  js: C, jsx: C, mjs: C, cjs: C, ts: C, tsx: C, mts: C, cts: C,
  java: C, kt: C, kts: C, c: C, h: C, cc: C, cpp: C, hpp: C, cs: C, go: C, swift: C, rs: C,
  css: { line: [], block: C.block }, scss: C, less: C,
  py: HASH, pyi: HASH, rb: HASH, sh: HASH, bash: HASH, zsh: HASH, yml: HASH, yaml: HASH,
  sql: { line: ['--'], block: C.block },
  html: { line: [], block: [['<!--', '-->']] }, htm: { line: [], block: [['<!--', '-->']] }, xml: { line: [], block: [['<!--', '-->']] },
};
const LICENSE = /SPDX-License-Identifier|Copyright\s+(?:\(c\)|\d{4})/i;
const ENCODING = /^#.*?coding[:=]\s*[-\w.]+/i;
const GENERATED = /^(?:@generated\b|Code generated\b.*\bDO NOT EDIT\b|This file was automatically generated\b)/i;
const PROSE = new Set(['md', 'markdown', 'txt', 'rst', 'adoc']);
const SUPPRESS = new Set(['java', 'kt', 'kts']);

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

function extOf(path: string): string {
  const name = path.split('/').pop() ?? path;
  return name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
}
const syntaxOf = (path: string): Syntax | undefined => {
  const ext = extOf(path);
  return !ext || PROSE.has(ext) ? undefined : BY_EXT[ext];
};

export function commentsIn(content: string, syntax: Syntax): readonly Comment[] {
  const found: Comment[] = [];
  let block: string | undefined;
  content.split('\n').forEach((line, row) => {
    const trimmed = line.trimStart();
    if (block) {
      found.push({ line: row + 1, text: line, block: true });
      if (line.includes(block)) block = undefined;
      return;
    }
    const opened = syntax.block.find(([start]) => trimmed.startsWith(start));
    if (opened) {
      found.push({ line: row + 1, text: line, block: true });
      if (!trimmed.slice(opened[0].length).includes(opened[1])) block = opened[1];
      return;
    }
    if (syntax.line.some((token) => trimmed.startsWith(token))) found.push({ line: row + 1, text: line, block: false });
  });
  return found;
}

const bodyOf = (text: string): string => text.replace(/^\s*(?:\/\/|\/\*+|<!--|#|--|\*+)/, '').replace(/(?:\*\/|-->)\s*$/, '').trim();
const reasonOf = (text: string): string => text.replace(/^[\s:.,;!?/#*_-]+/, '').replace(/[\s:.,;!?/#*_-]+$/, '');

function allowedSuppression(body: string): boolean | undefined {
  const rules: readonly [RegExp, (match: RegExpExecArray) => boolean][] = [
    [/^eslint-disable(?:-next-line|-line)?\b(.*)$/i, (match) => /--\s*\S/.test(match[1] ?? '') && reasonOf((match[1] ?? '').replace(/^.*?--/, '')).length > 0],
    [/^@ts-(?:expect-error|ignore)\b(.*)$/i, (match) => reasonOf(match[1] ?? '').length > 0],
    [/^noqa\b(?::\s*[A-Z]+\d+(?:[,\s]+[A-Z]+\d+)*)?\s*(.*)$/i, (match) => reasonOf(match[1] ?? '').length > 0],
    [/^type:\s*ignore(?:\[[^\]]*\])?(.*)$/i, (match) => reasonOf(match[1] ?? '').length > 0],
    [/^shellcheck\s+disable=\S+(.*)$/i, (match) => reasonOf(match[1] ?? '').length > 0],
    [/^nolint(?::\S+)?\b(.*)$/i, (match) => reasonOf(match[1] ?? '').length > 0],
    [/^pylint:\s*disable=\S+(.*)$/i, (match) => reasonOf(match[1] ?? '').length > 0],
  ];
  for (const [pattern, ok] of rules) {
    const match = pattern.exec(body);
    if (match) return ok(match);
  }
  return undefined;
}

function leading(lines: readonly string[], comments: readonly Comment[]): readonly Comment[] {
  const at = new Map(comments.map((comment) => [comment.line, comment]));
  const out: Comment[] = [];
  let index = lines[0]?.startsWith('#!') ? 1 : 0;
  if (index < 2 && ENCODING.test((lines[index] ?? '').trimStart()) && at.get(index + 1)) index += 1;
  let open = false;
  while (index < lines.length) {
    const raw = lines[index] ?? '';
    const comment = at.get(index + 1);
    if (!raw.trim()) {
      if (!open) break;
      index += 1;
      continue;
    }
    if (!comment) break;
    out.push(comment);
    open = comment.block && !raw.includes(comment.text.trimStart().startsWith('<!--') ? '-->' : '*/');
    index += 1;
  }
  return out;
}

const git = (cwd: string, ...args: readonly string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: Infinity });

function addedByPath(diff: string): Map<string, Set<number>> {
  const files = new Map<string, Set<number>>();
  let path: string | undefined, next = 0, hunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) { path = undefined; hunk = false; continue; }
    if (!hunk && line.startsWith('+++ ')) {
      const raw = line.slice(4).replace(/\t$/, '');
      path = raw === '/dev/null' ? undefined : raw.startsWith('b/') ? raw.slice(2) : raw;
      if (path) files.set(path, files.get(path) ?? new Set());
      continue;
    }
    const mark = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
    if (mark) { hunk = true; next = Number(mark[1]); continue; }
    if (!path || !hunk) continue;
    if (line.startsWith('+')) files.get(path)!.add(next++);
    else if (line.startsWith(' ')) next += 1;
  }
  return files;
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
    if (['py', 'pyi'].includes(extOf(path)) && ENCODING.test((lines[0] ?? '').trimStart())) allow.add(1);
    if (['py', 'pyi'].includes(extOf(path)) && ENCODING.test((lines[1] ?? '').trimStart())) allow.add(2);
    if (head.some((comment) => LICENSE.test(comment.text))) for (const comment of head) allow.add(comment.line);
    const byLine = new Map(comments.map((comment) => [comment.line, comment]));
    for (const line of [...file.added].sort((a, b) => a - b)) {
      const raw = lines[line - 1] ?? '';
      const comment = byLine.get(line);
      if (allow.has(line)) continue;
      const bare = !comment && SUPPRESS.has(extOf(path)) && /@Suppress(?:Warnings)?\s*\(/.test(raw) && reasonOf(raw.replace(/.*@Suppress(?:Warnings)?\s*\([^)]*\)/, '')).length === 0;
      if ((comment && allowedSuppression(bodyOf(comment.text)) !== true) || bare) findings.push({ path, line, text: raw.trim() });
    }
  }
  return findings;
}

export function checkRepository(cwd: string, base: string, head: string, options: Options): readonly Finding[] {
  const fork = git(cwd, 'merge-base', base, head).trim();
  const added = addedByPath(git(cwd, '--literal-pathspecs', '-c', 'core.quotepath=false', 'diff', '--text', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=0', '--find-renames', '--ignore-submodules=all', fork, head));
  const files = new Map<string, { content: string; added: Set<number> }>();
  for (const [path, lines] of added) {
    if (lines.size === 0 || !syntaxOf(path)) continue;
    if ([...options.excludePaths, ...options.generatedPaths].some((glob) => matchesGlob(path, glob))) continue;
    if (git(cwd, 'ls-tree', head, '--', path).startsWith('160000')) continue;
    files.set(path, { content: git(cwd, 'show', `${head}:${path}`), added: lines });
  }
  return findingsIn(files, options);
}

export function annotation(finding: Finding): string {
  const escape = (value: string): string => value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  return `::error file=${escape(finding.path).replaceAll(':', '%3A').replaceAll(',', '%2C')},line=${finding.line}::Added comment: ${escape(finding.text)}`;
}
