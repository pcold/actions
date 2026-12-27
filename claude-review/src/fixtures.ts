import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';

import { parse } from 'yaml';

export function readYaml(path: string): any {
  return parse(readFileSync(join(import.meta.dirname, path), 'utf8'));
}

/** What the action gets from a caller that sets nothing. */
export function defaultInputs(): Record<string, string> {
  const inputs: Record<string, { default?: string }> = readYaml('../action.yml').inputs;
  return Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, input.default ?? '']));
}

/** Content by path, where null deletes the file. */
export type Files = Record<string, string | null>;

export interface Repository {
  readonly directory: string;
  readonly git: (...args: readonly string[]) => string;
  /** Returns the new commit's SHA. */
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
