import { annotation } from './review.ts';
import { required } from './signIn.ts';
import { resolveStaleThreads } from './staleThreads.ts';

// GitHub empties an output that looks like a secret, and without the list a finding that stands would be lost.
function standingPathsFrom(environment: NodeJS.ProcessEnv): readonly string[] {
  const paths: unknown = JSON.parse(required(environment, 'STANDING_PATHS'));
  if (!Array.isArray(paths) || !paths.every((path) => typeof path === 'string')) {
    throw new Error('STANDING_PATHS is not a JSON array of strings');
  }
  return paths;
}

// The review stands without this, so a failure must not turn the pull request red.
try {
  const pull = required(process.env, 'PR_NUMBER');
  const count = resolveStaleThreads(pull, required(process.env, 'HEAD_SHA'), standingPathsFrom(process.env));
  console.log(`Stale review threads resolved: ${count}`);
} catch (error) {
  console.log(annotation('warning', 'Review threads left open', String(error)));
}
