import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { TestContext } from 'node:test';

import { parse } from 'yaml';

import type { Progress } from './review.ts';

export function readYaml(path: string): any {
  return parse(readFileSync(join(import.meta.dirname, path), 'utf8'));
}

export function defaultInputs(): Record<string, string> {
  const inputs: Record<string, { default?: string }> = readYaml('../action.yml').inputs;
  return Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, input.default ?? '']));
}

export function historyLine(reviews: number, defects: number | boolean, patch: string, progress?: Progress): string {
  return `<!-- claude-review-history: ${reviews} ${Number(defects)} ${patch}${progress ? ` ${progress}` : ''} -->`;
}

export function recordLine(head: string, forkPoint: string, standingPaths: unknown = [], blocking?: boolean): string {
  const encoded = Buffer.from(JSON.stringify(standingPaths)).toString('base64');
  const flag = blocking === undefined ? '' : ` ${blocking ? 1 : 0}`;
  return `<!-- claude-review-head: ${head} ${forkPoint} ${encoded}${flag} -->`;
}

/** Content by path, where null deletes the file. */
export type Files = Record<string, string | null>;

export interface Repository {
  readonly directory: string;
  readonly git: (...args: readonly string[]) => string;
  readonly commit: (files: Files) => string;
}

export function repository(context: TestContext): Repository {
  const directory = mkdtempSync(join(tmpdir(), 'review-repo-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
  const git = (...args: readonly string[]): string =>
    execFileSync('git', [...identity, ...args], { cwd: directory, encoding: 'utf8' }).trim();
  const commit = (files: Files): string => {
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

export interface EntryRun {
  readonly status: number | null;
  readonly output: string;
  readonly log: string;
}

export function runWithoutPackages(
  context: TestContext,
  entry: string,
  { gh, files, environment, cwd }: { gh: string; files: Record<string, unknown>; environment: object; cwd?: string },
): EntryRun {
  const directory = mkdtempSync(join(tmpdir(), 'review-entry-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  cpSync(import.meta.dirname, join(directory, 'action/src'), { recursive: true });
  cpSync(join(import.meta.dirname, '../package.json'), join(directory, 'action/package.json'));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(directory, name), JSON.stringify(content));
  }
  writeFileSync(join(directory, 'log'), '');
  writeFileSync(join(directory, 'gh'), `#!/usr/bin/env bash\ncd "${directory}"\n${gh}`);
  chmodSync(join(directory, 'gh'), 0o755);
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(directory, 'action/src', entry)], {
    cwd: cwd ?? directory,
    env: {
      PATH: `${directory}${delimiter}${process.env.PATH}`,
      GITHUB_REPOSITORY: 'o/r',
      PR_NUMBER: '7',
      ...environment,
    },
    encoding: 'utf8',
  });
  return { status, output: stdout + stderr, log: readFileSync(join(directory, 'log'), 'utf8') };
}
