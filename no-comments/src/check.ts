import { execFileSync } from 'node:child_process';

export interface Finding { readonly path: string; readonly line: number; readonly text: string }
export interface Options { readonly generatedPaths: readonly string[]; readonly excludePaths: readonly string[] }
interface Comment { readonly line: number; readonly text: string; readonly block: boolean; readonly closed: boolean }
interface Syntax { readonly line: readonly string[]; readonly block: readonly (readonly [string, string])[]; readonly kind: string }

const C: Syntax = { line: ['//'], block: [['/*', '*/']], kind: '' };
const HASH: Syntax = { line: ['#'], block: [], kind: '' };
const BY_EXT: Record<string, Syntax> = {
  js: C, jsx: C, mjs: C, cjs: C, ts: C, tsx: C, mts: C, cts: C,
  java: C, kt: C, kts: C, c: C, h: C, cc: C, cpp: C, hpp: C, cs: C, go: C, swift: C, rs: C,
  css: { line: [], block: C.block, kind: '' }, scss: C, less: C,
  py: { ...HASH, kind: 'py' }, pyi: { ...HASH, kind: 'py' }, rb: HASH,
  sh: { ...HASH, kind: 'sh' }, bash: { ...HASH, kind: 'sh' }, zsh: { ...HASH, kind: 'sh' },
  yml: { ...HASH, kind: 'yaml' }, yaml: { ...HASH, kind: 'yaml' },
  sql: { line: ['--'], block: C.block, kind: '' },
  html: { line: [], block: [['<!--', '-->']], kind: '' }, htm: { line: [], block: [['<!--', '-->']], kind: '' }, xml: { line: [], block: [['<!--', '-->']], kind: '' },
};
const LICENSE = /SPDX-License-Identifier|Copyright\s+(?:\(c\)|\d{4})/i;
const ENCODING = /^#.*?coding[:=]\s*[-\w.]+/i;
const GENERATED = /^(?:@generated\b|Code generated\b.*\bDO NOT EDIT\b|This file was automatically generated\b)/i;
const PROSE = new Set(['md', 'markdown', 'txt', 'rst', 'adoc']);
const SUPPRESS = new Set(['java', 'kt', 'kts']);
const DECL = /^(?:<\?xml\b|<!DOCTYPE\b)/i;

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

const indentOf = (line: string): number => line.match(/^\s*/)?.[0].length ?? 0;

export function commentsIn(content: string, syntax: Syntax): readonly Comment[] {
  const found: Comment[] = [];
  let block: string | undefined, heredoc: string | undefined, dash = false, py: string | undefined, yaml: number | undefined;
  content.split('\n').forEach((line, row) => {
    const trimmed = line.trimStart();
    if (heredoc) {
      if ((dash ? line.replace(/^\t+/, '') : line) === heredoc) heredoc = undefined;
      return;
    }
    if (py) {
      if (line.includes(py)) py = undefined;
      return;
    }
    if (yaml !== undefined) {
      if (!trimmed || indentOf(line) > yaml) return;
      yaml = undefined;
    }
    if (block) {
      const closed = line.includes(block);
      found.push({ line: row + 1, text: line, block: true, closed });
      if (closed) block = undefined;
      return;
    }
    if (syntax.kind === 'sh') {
      const here = /<<(-)?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_]\w*))/.exec(line);
      if (here) { dash = Boolean(here[1]); heredoc = here[2] ?? here[3] ?? here[4]; }
    }
    if (syntax.kind === 'py') {
      for (const mark of ['"""', "'''"] as const) {
        const count = line.split(mark).length - 1;
        if (count % 2 === 1) py = mark;
      }
      if (py || /"""|'''/.test(line)) return;
    }
    if (syntax.kind === 'yaml' && /:\s*[|>][+-]?\d*\s*$/.test(line)) yaml = indentOf(line);
    const opened = syntax.block.find(([start]) => trimmed.startsWith(start));
    if (opened) {
      const closed = trimmed.slice(opened[0].length).includes(opened[1]);
      found.push({ line: row + 1, text: line, block: true, closed });
      if (!closed) block = opened[1];
      return;
    }
    if (syntax.line.some((token) => trimmed.startsWith(token))) found.push({ line: row + 1, text: line, block: false, closed: true });
  });
  return found;
}

const bodyOf = (text: string): string => text.replace(/^\s*(?:\/\/|\/\*+|<!--|#|--|\*+)/, '').replace(/(?:\*\/|-->)\s*$/, '').trim();
const reasonOf = (text: string): string => text.replace(/^[\s:.,;!?/#*_-]+/, '').replace(/[\s:.,;!?/#*_-]+$/, '');
const reasoned = (rest: string): boolean => {
  const match = /(?:\s--\s+|:\s+|\bbecause\b\s+)/i.exec(rest);
  return Boolean(match && reasonOf(rest.slice(match.index + match[0].length)).length > 0);
};

function allowedSuppression(body: string): boolean | undefined {
  const rules: readonly [RegExp, (match: RegExpExecArray) => string][] = [
    [/^eslint-disable(?:-next-line|-line)?\b(.*)$/i, (match) => match[1] ?? ''],
    [/^@ts-(?:expect-error|ignore)\b(.*)$/i, (match) => match[1] ?? ''],
    [/^noqa\b(?::\s*[A-Z]+\d+(?:\s*,\s*[A-Z]+\d+)*)?(.*)$/i, (match) => match[1] ?? ''],
    [/^type:\s*ignore(?:\[[^\]]*\])?(.*)$/i, (match) => match[1] ?? ''],
    [/^shellcheck\s+disable=\s*[\w-]+(?:\s*,\s*[\w-]+)*(.*)$/i, (match) => match[1] ?? ''],
    [/^nolint(?::\s*[\w-]+(?:\s*,\s*[\w-]+)*)?\b(.*)$/i, (match) => match[1] ?? ''],
    [/^pylint:\s*disable=\s*[\w-]+(?:\s*,\s*[\w-]+)*(.*)$/i, (match) => match[1] ?? ''],
  ];
  for (const [pattern, rest] of rules) {
    const match = pattern.exec(body);
    if (match) return reasoned(rest(match));
  }
  return undefined;
}

function slashReason(line: string): boolean {
  const at = line.indexOf('//');
  return at >= 0 && reasonOf(line.slice(at + 2)).length > 0;
}

function closesBareSuppress(lines: readonly string[], lineNo: number): boolean {
  let depth = 0, open = false;
  for (let i = 0; i < lineNo; i++) {
    const line = lines[i] ?? '';
    if (!open && /@Suppress(?:Warnings)?\s*\(/.test(line)) open = true;
    if (!open) continue;
    for (const char of line) depth += char === '(' ? 1 : char === ')' ? -1 : 0;
    if (depth <= 0) {
      if (i + 1 === lineNo) return !slashReason(line);
      open = false;
      depth = 0;
    }
  }
  return false;
}

function preamble(lines: readonly string[], comments: readonly Comment[]): readonly Comment[] {
  const at = new Map(comments.map((comment) => [comment.line, comment]));
  const out: Comment[] = [];
  let index = 0;
  while (index < lines.length) {
    const raw = lines[index] ?? '';
    if (!raw.trim() || raw.startsWith('#!') || DECL.test(raw.trim()) || ENCODING.test(raw.trimStart())) { index += 1; continue; }
    const comment = at.get(index + 1);
    if (!comment) break;
    out.push(comment);
    index += 1;
  }
  return out;
}

function leading(lines: readonly string[], comments: readonly Comment[]): readonly Comment[] {
  const at = new Map(comments.map((comment) => [comment.line, comment]));
  const out: Comment[] = [];
  let index = 0, open = false, started = false;
  while (index < lines.length) {
    const raw = lines[index] ?? '';
    if (!started && (!raw.trim() || raw.startsWith('#!') || DECL.test(raw.trim()) || ENCODING.test(raw.trimStart()))) { index += 1; continue; }
    const comment = at.get(index + 1);
    if (!raw.trim()) {
      if (!open) break;
      index += 1;
      continue;
    }
    if (!comment) break;
    started = true;
    out.push(comment);
    open = comment.block && !comment.closed;
    index += 1;
  }
  return out;
}

const git = (cwd: string, ...args: readonly string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: Infinity });

function addedLines(diff: string): Set<number> {
  const added = new Set<number>();
  let next = 0, hunk = false;
  for (const line of diff.split('\n')) {
    const mark = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
    if (mark) { hunk = true; next = Number(mark[1]); continue; }
    if (!hunk) continue;
    if (line.startsWith('+')) added.add(next++);
    else if (line.startsWith(' ')) next += 1;
  }
  return added;
}

function changedPaths(status: string): readonly (readonly [string, string])[] {
  const parts = status.split('\0');
  const out: (readonly [string, string])[] = [];
  for (let i = 0; i < parts.length && parts[i]; ) {
    const code = parts[i]!;
    if (code.startsWith('R') || code.startsWith('C')) { out.push([parts[i + 1]!, parts[i + 2]!]); i += 3; }
    else { out.push([parts[i + 1]!, parts[i + 1]!]); i += 2; }
  }
  return out;
}

export function findingsIn(files: ReadonlyMap<string, { readonly content: string; readonly added: ReadonlySet<number> }>, options: Options): readonly Finding[] {
  const findings: Finding[] = [];
  for (const [path, file] of files) {
    if ([...options.excludePaths, ...options.generatedPaths].some((glob) => matchesGlob(path, glob))) continue;
    const syntax = syntaxOf(path);
    if (!syntax || file.content.includes('\0')) continue;
    const lines = file.content.split('\n');
    const comments = commentsIn(file.content, syntax);
    if (preamble(lines, comments).some((comment) => GENERATED.test(bodyOf(comment.text)))) continue;
    const head = leading(lines, comments);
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
      const bare = !comment && SUPPRESS.has(extOf(path)) && closesBareSuppress(lines, line);
      if ((comment && allowedSuppression(bodyOf(comment.text)) !== true) || bare) findings.push({ path, line, text: raw.trim() });
    }
  }
  return findings;
}

export function checkRepository(cwd: string, base: string, head: string, options: Options): readonly Finding[] {
  const fork = git(cwd, 'merge-base', base, head).trim();
  const paths = changedPaths(git(cwd, '--literal-pathspecs', '-c', 'core.quotepath=false', 'diff', '--name-status', '-z', '--find-renames', '--diff-filter=ACMR', '--ignore-submodules=all', fork, head));
  const files = new Map<string, { content: string; added: Set<number> }>();
  for (const [from, path] of paths) {
    if (!syntaxOf(path)) continue;
    if ([...options.excludePaths, ...options.generatedPaths].some((glob) => matchesGlob(path, glob))) continue;
    if (git(cwd, 'ls-tree', head, '--', path).startsWith('160000')) continue;
    const added = addedLines(git(cwd, '--literal-pathspecs', '-c', 'core.quotepath=false', 'diff', '--text', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=0', '--find-renames', fork, head, '--', from, path));
    if (added.size === 0) continue;
    files.set(path, { content: git(cwd, 'show', `${head}:${path}`), added });
  }
  return findingsIn(files, options);
}

export function annotation(finding: Finding): string {
  const escape = (value: string): string => value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  const path = escape(finding.path).replaceAll(':', '%3A').replaceAll(',', '%2C');
  return `::error file=${path},line=${finding.line}::Added comment at ${path}:${finding.line}: ${escape(finding.text)}`;
}
