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
const TICKET = /\b([A-Z][A-Z0-9]+)-\d+\b/g;
const TITLE_TICKET = /^[A-Z][A-Z0-9]+-\d+\b/;
const TICKET_LINE = /^[ \t]*Ticket:[ \t]*([A-Z][A-Z0-9]+-\d+)[ \t]*$/gm;
const STANDARDS = 'AES CVE CWE ECMA ES GPT HTTP ISO JDK PEP RFC RSA SHA TLS UTF'.split(' ');

const FENCE = /^[ \t]*(?<fence>`{3,}|~{3,})[^`\n]*\n[\s\S]*?(?:^[ \t]*\k<fence>[`~]*[ \t]*$|(?![\s\S]))/gm;
const INLINE_CODE = /(?<!`)(?<ticks>`+)(?!`).*?(?<!`)\k<ticks>(?!`)/;
const COMMENT = /<!--[\s\S]*?(?:-->|(?![\s\S]))/;
const CODE_OR_COMMENT = new RegExp([FENCE, INLINE_CODE, COMMENT].map(({ source }) => source).join('|'), 'gm');
const FOOTER =
  /^[^\p{L}\p{N}\n]*Generated (?:with|by) \[.*$|^Co-authored-by:.*$|<div><a href="https:\/\/cursor\.com\/[\s\S]*?<\/div>/gimu;

const HEADING = /^[ \t]*#{1,6}[ \t]/;
const SECTION = /^\s*(?:#{1,6}\s+)?(?:not )?verified\s*(?::(.*))?$/i;

function writtenText(body: string): string {
  return body
    .replaceAll(/\r\n?/g, '\n')
    .replaceAll(CODE_OR_COMMENT, (match) => (match.startsWith('<!--') ? '' : match))
    .replaceAll(FOOTER, '');
}

function wordCount(lines: readonly string[]): number {
  const prose = lines.filter((line) => !HEADING.test(line)).join('\n');
  const words = prose.replaceAll(TICKET_LINE, '').replaceAll(/<\/?[a-z][^>]*>|&\w+;|https?:\/\/[^\s)>]+/gi, ' ');
  return words.split(/\s+/).filter((word) => /\p{L}/u.test(word)).length;
}

function saysWhatWasVerified(lines: readonly string[]): boolean {
  const plain = lines.map((line) => line.replaceAll(/[*_]/g, ''));
  return plain.some((line, index) => {
    const section = SECTION.exec(line);
    if (!section) {
      return false;
    }
    const rest = plain.slice(index + 1);
    const end = rest.findIndex((next) => HEADING.test(next) || SECTION.test(next));
    return wordCount([section[1] ?? '', ...rest.slice(0, end < 0 ? undefined : end)]) > 0;
  });
}

export function reviewDescription({ title, body, author }: DescribedPull, minimumWords: number): DescriptionReview {
  if (author === DEPENDABOT) {
    return { summary: 'Dependabot wrote this pull request, so its description is not checked.', problems: [] };
  }
  const text = writtenText(body ?? '');
  const lines = text.replaceAll(FENCE, '').split('\n');
  const ticket = TITLE_TICKET.exec(title)?.[0];
  const problems: string[] = [];
  if (!ticket) {
    problems.push('The title does not start with a ticket ID, such as "ABC-123: ".');
  }
  const named = [...lines.join('\n').matchAll(TICKET_LINE)].map(([, id]) => id);
  if (!ticket || !named.includes(ticket)) {
    problems.push(`The description has no "Ticket: ${ticket ?? '<TEAM>-<n>'}" line that matches the title.`);
  }
  const team = ticket?.split('-')[0];
  const others = [...text.matchAll(TICKET)]
    .filter(([id, prefix = '']) => id !== ticket && (prefix === team || !STANDARDS.includes(prefix)))
    .map(([id]) => id);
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
