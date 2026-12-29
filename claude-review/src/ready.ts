import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

import { pullState, readinessOf, requiredChecksOf } from './readiness.ts';
import { annotation } from './review.ts';
import { required, withInputs } from './signIn.ts';

const environment = withInputs(process.env);
const pull = required(environment, 'PR_NUMBER');
const minutes = Number(required(environment, 'WAIT_MINUTES'));
if (!(minutes >= 0 && minutes <= 50)) {
  throw new Error('wait-minutes must be a number from 0 to 50');
}
const deadline = Date.now() + minutes * 60_000;
const { base } = pullState(pull);
const settings = {
  base,
  head: required(environment, 'HEAD_SHA'),
  holdMarker: environment.HOLD_MARKER ?? '',
  requiredChecks: requiredChecksOf(environment.REQUIRED_CHECKS ?? '', base),
};

let readiness = readinessOf(pull, settings);
while (readiness.action === 'wait' && Date.now() < deadline) {
  console.log(readiness.reasons.join('\n'));
  await sleep(Number(environment.POLL_SECONDS || 60) * 1000);
  readiness = readinessOf(pull, settings);
}
if (readiness.action === 'flip') {
  execFileSync('gh', ['pr', 'ready', pull, '--repo', required(environment, 'GITHUB_REPOSITORY')], { stdio: 'inherit' });
  console.log(`Marked ready at ${settings.head}.`);
} else {
  console.log(annotation('notice', 'Not marked ready', readiness.reasons.join('\n')));
}
