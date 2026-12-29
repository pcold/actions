export interface DescribedPull {
  readonly title: string;
  readonly body: string | null;
  readonly author: string;
}

export interface DescriptionReview {
  readonly summary: string;
  readonly problems: readonly string[];
}

const DEPENDABOT = 'dependabot[bot]';
const ANY_CASE_TICKET = /\b([A-Z][A-Z0-9]+)-\d+\b/gi;
const TITLE_TICKET = /^[A-Z][A-Z0-9]+-\d+\b/;
const TICKET_LINE = /^[ \t]*Ticket:[ \t]*([A-Z][A-Z0-9]+-\d+)[ \t]*$/gm;
const STANDARDS = 'AES CVE CWE ECMA ES GPT HMAC HTTP ISO JDK JEP JSR PEP PKCS RFC RSA SHA TLS UTF'.split(' ');

const FENCE_START = /^((?:[ \t>]|(?:[-+*]|\d+[.)])[ \t]|\[[ xX]\][ \t])*)(`{3,}(?=[^`]*$)|~{3,})/;
const COMMENT_START = /^[ \t]*<!--/;
const CURSOR_SUMMARY = /<!-- CURSOR_SUMMARY -->[\s\S]*?<!-- \/CURSOR_SUMMARY -->/g;
const INLINE_CODE = /(?<!`)(?<ticks>`+)(?!`).*?(?<!`)\k<ticks>(?!`)/;
const COMMENT_BLOCK = /^[ \t]*<!--[\s\S]*?-->|^ {0,3}<!--[\s\S]*/;
const INLINE_COMMENT = /<!--(?:(?!\n[ \t]*\n)[\s\S])*?-->/;
const CODE_OR_COMMENT = new RegExp(
  [INLINE_CODE, COMMENT_BLOCK, INLINE_COMMENT].map(({ source }) => source).join('|'),
  'gm',
);
const TOOL_LINE =
  /^[^\p{L}\p{N}\n]*(?:Generated|Made) (?:with|by) \[?(?:Claude Code|Cursor)(?:\]\([^)\n]*\))?[^\p{L}\p{N}\n]*$/gimu;
const TRAILER = /^(?:Co-authored-by|Claude-Session):.*$/gim;
const CURSOR_LINKS = /<div><a href="https:\/\/cursor\.com\/[\s\S]*?<\/div>/g;

const TAG =
  /<\/?[a-z][a-z0-9-]*(?:\s+(?:open|checked|disabled|controls|hidden)\b|\s+[\w:-]+=(?:"[^"]*"|'[^']*'|[^\s"'<>]+))*\s*\/?>/gi;
const ENTITY_OR_URL = /&\w+;|https?:\/\/[^\s)>]+/gi;
const HEADING = /^[ \t]*(#{1,6})[ \t]/;
const SECTION = /^\s*(?:(?:#{1,6}|[-+*]|\d+[.)])\s+(?:\[[ x]\]\s+)?)?(?:not )?verified\s*(?::(.*))?$/i;

interface Fence {
  readonly mark: string;
  readonly quote: RegExp;
  readonly indent: number;
  readonly inListItem: boolean;
}

function fenceStartingAt(line: string): Fence | undefined {
  const [, prefix = '', mark] = FENCE_START.exec(line) ?? [];
  if (!mark) {
    return undefined;
  }
  const quotes = prefix.split('>');
  const lead = quotes.at(-1) ?? '';
  const quote = new RegExp(`^(?:[ \\t]*>){${quotes.length - 1}}`);
  return { mark, quote, indent: lead.length, inListItem: /\S/.test(lead) };
}

function placeIn({ mark, quote, indent, inListItem }: Fence, line: string): 'inside' | 'end' | 'outside' {
  const content = line.replace(quote, '').trimEnd();
  const text = content.trimStart();
  const spaces = content.length - text.length;
  if (!quote.test(line) || (inListItem && text && spaces === 0)) {
    return 'outside';
  }
  const closes = text.startsWith(mark) && text === mark.charAt(0).repeat(text.length);
  return closes && spaces < indent + 4 ? 'end' : 'inside';
}

function splitFences(text: string): { readonly prose: string; readonly code: string } {
  const prose: string[] = [];
  const code: string[] = [];
  let fence: Fence | undefined;
  let inComment = false;
  for (const line of text.split('\n')) {
    const place = fence ? placeIn(fence, line) : 'outside';
    if (place === 'outside') {
      fence = inComment ? undefined : fenceStartingAt(line);
      prose.push(fence ? '' : line);
      inComment = !fence && (inComment || COMMENT_START.test(line)) && !line.includes('-->');
    }
    if (place !== 'outside' || fence) {
      code.push(line);
    }
    if (place === 'end') {
      fence = undefined;
    }
  }
  return { prose: prose.join('\n'), code: code.join('\n') };
}

function withoutToolText(prose: string): string {
  return prose
    .replaceAll(CODE_OR_COMMENT, (match) => (match.trimStart().startsWith('<!--') ? '' : match))
    .replaceAll(TOOL_LINE, '')
    .replaceAll(TRAILER, '')
    .replaceAll(CURSOR_LINKS, '');
}

function wordCount(lines: readonly string[]): number {
  const prose = lines.filter((line) => !HEADING.test(line)).join('\n');
  const words = prose.replaceAll(TICKET_LINE, '').replaceAll(TAG, ' ').replaceAll(ENTITY_OR_URL, ' ');
  return words.split(/\s+/).filter((word) => /\p{L}/u.test(word)).length;
}

function headingLevel(line: string): number | undefined {
  return HEADING.exec(line)?.[1]?.length;
}

function saysWhatWasVerified(lines: readonly string[]): boolean {
  const plain = lines.map((line) => line.replaceAll(/[*_]+(?=\S)|(?<=\S)[*_]+/g, ''));
  return plain.some((line, index) => {
    const section = SECTION.exec(line);
    if (!section) {
      return false;
    }
    const level = headingLevel(line) ?? 6;
    const rest = plain.slice(index + 1);
    const end = rest.findIndex((next) => SECTION.test(next) || (headingLevel(next) ?? 7) <= level);
    return wordCount([section[1] ?? '', ...rest.slice(0, end < 0 ? undefined : end)]) > 0;
  });
}

export function reviewDescription({ title, body, author }: DescribedPull, minimumWords: number): DescriptionReview {
  if (author === DEPENDABOT) {
    return { summary: 'Dependabot wrote this pull request, so its description is not checked.', problems: [] };
  }
  const { prose, code } = splitFences((body ?? '').replaceAll(/\r\n?/g, '\n').replaceAll(CURSOR_SUMMARY, ''));
  const written = withoutToolText(prose);
  const lines = written.split('\n');
  const ticket = TITLE_TICKET.exec(title)?.[0];
  const problems: string[] = [];
  if (!ticket) {
    problems.push('The title does not start with a ticket ID, such as "ABC-123: ".');
  }
  const named = [...written.matchAll(TICKET_LINE)].map(([, id]) => id);
  if (!ticket || !named.includes(ticket)) {
    problems.push(`The description has no "Ticket: ${ticket ?? '<TEAM>-<n>'}" line that matches the title.`);
  }
  const team = ticket?.split('-')[0];
  const others = [...`${written}\n${code}`.matchAll(ANY_CASE_TICKET)]
    .filter(([, prefix = '']) => {
      const capitals = prefix.toUpperCase();
      return capitals === team || (prefix === capitals && !STANDARDS.includes(prefix));
    })
    .map(([id]) => id.toUpperCase())
    .filter((id) => id !== ticket);
  if (ticket && others.length > 0) {
    problems.push(`The description names another ticket: ${[...new Set(others)].join(', ')}.`);
  }
  const words = wordCount(lines);
  if (words < minimumWords) {
    problems.push(`The description has ${words} words of prose, and it needs at least ${minimumWords}.`);
  }
  if (!saysWhatWasVerified(lines)) {
    problems.push('The description has no "Verified" or "Not verified" section that says what was and was not run.');
  }
  return { summary: 'The description has everything it needs.', problems };
}
