import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

import { pullState, readinessOf, requiredChecksOf, returnsToDraft } from './readiness.ts';
import { annotation, latestReview } from './review.ts';
import { required, withInputs } from './signIn.ts';

const environment = withInputs(process.env);
const pull = required(environment, 'PR_NUMBER');
const minutes = Number(required(environment, 'WAIT_MINUTES'));
if (!(minutes >= 0 && minutes <= 50)) {
  throw new Error('wait-minutes must be a number from 0 to 50');
}
const deadline = Date.now() + minutes * 60_000;
const head = required(environment, 'HEAD_SHA');

function setStage(...flags: readonly string[]): void {
  const repository = required(environment, 'GITHUB_REPOSITORY');
  execFileSync('gh', ['pr', 'ready', pull, '--repo', repository, ...flags], { stdio: 'inherit' });
}

async function markReady(base: string): Promise<void> {
  const settings = {
    base,
    head,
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
    setStage();
    console.log(`Marked ready at ${head}.`);
  } else {
    console.log(annotation('notice', 'Not marked ready', readiness.reasons.join('\n')));
  }
}

const latest = latestReview(pull);
const state = pullState(pull);
if (returnsToDraft(latest, state, head)) {
  setStage('--undo');
  const message = `The review limit is reached, and no passing verdict covers ${head}. See the Review verdict check.`;
  console.log(annotation('warning', 'Returned to draft', message));
} else if (state.draft) {
  await markReady(state.base);
} else {
  console.log('It is not a draft, and nothing returns it to one.');
}
