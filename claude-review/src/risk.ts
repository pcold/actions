import { execFileSync } from 'node:child_process';

export interface RiskRules {
  readonly paths: readonly string[];
  /** Files that no rule sees, size included. */
  readonly ignored: readonly string[];
  readonly content: readonly { readonly glob: string; readonly pattern: string }[];
  /** This many or more is high risk, and 0 turns the rule off. The same goes for `changedLines`. */
  readonly changedFiles: number;
  readonly changedLines: number;
}

function linesOf(value = ''): readonly string[] {
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function limitFrom(environment: NodeJS.ProcessEnv, name: string): number {
  const value = environment[name] ?? '';
  if (!/^\d+$/.test(value)) {
    throw new Error(`${name} is ${JSON.stringify(value)}; it must be a whole number, or 0 for no limit`);
  }
  return Number(value);
}

export function riskRulesFrom(environment: NodeJS.ProcessEnv): RiskRules {
  const globs = linesOf(environment.HIGH_RISK_PATHS);
  const ignored = globs.filter((line) => line.startsWith('!')).map((line) => line.slice(1).trim());
  if (ignored.includes('')) {
    throw new Error('HIGH_RISK_PATHS has a "!" without a glob, which would ignore every file');
  }
  return {
    paths: globs.filter((line) => !line.startsWith('!')),
    ignored,
    content: linesOf(environment.HIGH_RISK_CONTENT).map((line) => {
      const [, glob, pattern] = /^(\S+)\s+(.+)$/.exec(line) ?? [];
      if (!glob || !pattern) {
        throw new Error(`HIGH_RISK_CONTENT has ${JSON.stringify(line)}; each line must be a glob, then a regex`);
      }
      return { glob, pattern };
    }),
    changedFiles: limitFrom(environment, 'HIGH_RISK_CHANGED_FILES'),
    changedLines: limitFrom(environment, 'HIGH_RISK_CHANGED_LINES'),
  };
}

/** The PR author names the files, and the runner obeys a `::` command that starts a line and a `##[` one anywhere. */
function quoted(path: string): string {
  return JSON.stringify(path).replaceAll('##[', '#\\u0023[');
}

/** Why the change from the merge base of `base` and `head` to `head` is high risk, or nothing when it is standard. */
export function highRiskReasons(rules: RiskRules, base: string, head: string, cwd: string): readonly string[] {
  const git = (...args: readonly string[]): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: Infinity });
  const changes = `${base}...${head}`;
  const fork = git('merge-base', base, head).trim();
  const ignored = rules.ignored.map((glob) => `:(exclude,glob,icase)${glob}`);
  const within = (glob: string): readonly string[] => ['--', `:(glob,icase)${glob}`, ...ignored];

  // Without renames, a moved file counts under its old path too.
  const changedIn = (glob: string): readonly string[] =>
    git('diff', '--name-only', '--no-renames', '-z', changes, ...within(glob))
      .split('\0')
      .filter(Boolean);
  const matching = (sha: string, glob: string, pattern: string): readonly string[] => {
    try {
      const files = git('grep', '-lzE', '-e', pattern, sha, ...within(glob)).split('\0');
      return files.filter(Boolean).map((file) => file.slice(`${sha}:`.length));
    } catch (error) {
      if ((error as { status?: unknown }).status === 1) {
        return [];
      }
      throw error;
    }
  };

  const byPath = rules.paths.flatMap((glob) => changedIn(glob).map((path) => `${quoted(path)} matches ${glob}`));
  const byContent = rules.content.flatMap(({ glob, pattern }) => {
    // At the fork too, so a change that removes the text counts.
    const files = new Set([head, fork].flatMap((sha) => matching(sha, glob, pattern)));
    const changed = changedIn(glob).filter((path) => files.has(path));
    return changed.map((path) => `${quoted(path)} matches ${glob} containing ${pattern}`);
  });

  const rows = git('diff', '--numstat', changes, '--', ...ignored)
    .split('\n')
    .filter(Boolean);
  // A binary file's counts are both "-".
  const lines = rows
    .flatMap((row) => row.split('\t').slice(0, 2))
    .reduce((total, count) => total + (count === '-' ? 0 : Number(count)), 0);
  const sizes = [
    { count: rows.length, unit: 'files', limit: rules.changedFiles },
    { count: lines, unit: 'lines', limit: rules.changedLines },
  ];
  const bySize = sizes
    .filter(({ count, limit }) => limit > 0 && count >= limit)
    .map(({ count, unit, limit }) => `${count} changed ${unit} reach the limit of ${limit}`);
  return [...byPath, ...byContent, ...bySize];
}
