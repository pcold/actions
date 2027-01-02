export interface Code {
  readonly kind: 'inline' | 'shell' | 'other';
  readonly text: string;
}

export interface Section {
  readonly heading: string;
  readonly code: readonly Code[];
  readonly rows: readonly Readonly<Record<string, string>>[];
}

export interface Input {
  readonly default?: string | number | boolean;
  readonly required?: boolean;
}

export interface CallerInterface {
  readonly inputs: Readonly<Record<string, Input | null>>;
  readonly names: readonly string[];
}

const QUOTE = /^\s*(?:>\s?)+/;
const FENCE = /^(?:\s*(?:[-*+]|\d+[.)])\s)*\s*(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const HEADING = /^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/;
const SHELLS = ['', 'sh', 'bash', 'shell', 'zsh', 'console'];

function inlineCode(text: string): string[] {
  return [...text.matchAll(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g)].map(([, , code = '']) => code.trim());
}

function cellsOf(row: string): string[] {
  const cells = row
    .trim()
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '');
  return cells.split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll('\\|', '|'));
}

export function sectionsOf(markdown: string): Section[] {
  const start = (heading: string) => ({ heading, code: [] as Code[], rows: [] as Record<string, string>[] });
  let section = start('');
  const sections = [section];
  let fence:
    | { readonly marker: string; readonly kind: Code['kind']; readonly quoted: boolean; readonly lines: string[] }
    | undefined;
  let columns: readonly string[] | undefined;
  const closeFence = (): void => {
    if (fence) {
      section.code.push({ kind: fence.kind, text: fence.lines.join('\n') });
    }
    fence = undefined;
  };
  for (const raw of markdown.split(/\r?\n/)) {
    const quote = QUOTE.exec(raw)?.[0] ?? '';
    if (fence?.quoted && !quote) {
      closeFence();
    }
    const line = fence && !fence.quoted ? raw : raw.slice(quote.length);
    if (fence) {
      const end = line.trim();
      if (end.startsWith(fence.marker) && end === end.charAt(0).repeat(end.length)) {
        closeFence();
      } else {
        fence.lines.push(line);
      }
      continue;
    }
    const [, marker, language = ''] = FENCE.exec(line) ?? [];
    if (marker) {
      const kind = SHELLS.includes(language.toLowerCase()) ? 'shell' : 'other';
      fence = { marker, kind, quoted: quote !== '', lines: [] };
      columns = undefined;
      continue;
    }
    const heading = HEADING.exec(line)?.[1];
    if (heading !== undefined) {
      section = start(heading);
      sections.push(section);
    }
    section.code.push(...inlineCode(line).map((text) => ({ kind: 'inline', text }) as const));
    if (!line.trim().startsWith('|')) {
      columns = undefined;
    } else if (!columns) {
      columns = cellsOf(line);
    } else if (!/^[\s|:-]+$/.test(line)) {
      const cells = cellsOf(line);
      section.rows.push(Object.fromEntries(columns.map((column, index) => [column, cells[index] ?? ''])));
    }
  }
  closeFence();
  return sections;
}

export function interfaceOf(file: any): CallerInterface {
  const { inputs, secrets, outputs } = (file?.on ? file.on.workflow_call : file) ?? {};
  return { inputs: inputs ?? {}, names: [inputs, secrets, outputs].flatMap((named) => Object.keys(named ?? {})) };
}

export function unnamed(sections: readonly Section[], names: readonly string[]): string[] {
  const words = new Set(sections.flatMap(({ code }) => code.flatMap(({ text }) => text.match(/[\w-]+/g) ?? [])));
  return names.filter((name) => !words.has(name));
}

export function repositoryPaths(sections: readonly Section[], directories: readonly string[]): string[] {
  const names = directories.map((name) => name.replaceAll(/[^\w-]/g, '\\$&')).join('|');
  const path = new RegExp(`(?<![\\w./-])(?:\\./)?(?:${names})(?![\\w.-])(?:/[\\w./-]*)?`, 'g');
  const isCommand = ({ kind, text }: Code): boolean => kind === 'shell' || (kind === 'inline' && /\s/.test(text));
  const commands = sections.flatMap(({ code }) => code.filter(isCommand));
  return directories.length === 0 ? [] : commands.flatMap(({ text }) => text.match(path) ?? []);
}

function linesOf(text: string): string[] {
  return text.split('\n').flatMap((line) => line.trim() || []);
}

function slugOf(heading: string): string {
  return heading
    .toLowerCase()
    .replaceAll(/[^\w\s-]/g, '')
    .replaceAll(' ', '-');
}

function showsDefault(cell: string, value: string, sections: readonly Section[]): boolean {
  if (value === '') {
    return /^empty\b/.test(cell);
  }
  const anchor = /\]\(#([^)]+)\)/.exec(cell)?.[1];
  const linked = sections.find(({ heading }) => slugOf(heading) === anchor)?.code.find(({ kind }) => kind !== 'inline');
  const shown = anchor === undefined ? inlineCode(cell) : linesOf(linked?.text ?? '');
  return JSON.stringify(shown) === JSON.stringify(linesOf(value));
}

export function inputProblems(
  rows: Section['rows'],
  inputs: CallerInterface['inputs'],
  sections: readonly Section[],
): string[] {
  const nameIn = ({ Input = '' }: Section['rows'][number]): string => inlineCode(Input)[0] ?? Input;
  const documented = new Set(rows.map(nameIn));
  const missing = Object.keys(inputs).filter((name) => !documented.has(name));
  const wrong = rows.flatMap((row) => {
    const name = nameIn(row);
    if (!Object.hasOwn(inputs, name)) {
      return [`\`${name}\` is not an input`];
    }
    const { required = false, default: value } = inputs[name] ?? {};
    const { Required = 'no', Default = '' } = row;
    const problems = (Required === 'yes') === required ? [] : [`\`${name}\` is ${required ? 'required' : 'optional'}`];
    if (required && value === undefined) {
      return Default === '' ? problems : [...problems, `\`${name}\` has no default`];
    }
    const text = String(value ?? '');
    return showsDefault(Default, text, sections)
      ? problems
      : [...problems, `\`${name}\` has the default ${JSON.stringify(text)}`];
  });
  return [...missing.map((name) => `\`${name}\` has no row`), ...wrong];
}
