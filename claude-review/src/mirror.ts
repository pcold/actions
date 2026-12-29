import { checksAt, failsVerdict, isReviewing } from './readiness.ts';
import { gh, latestReview, pullTips, verdictAt } from './review.ts';
import { required, withInputs } from './signIn.ts';
import { passesAt, VERDICT_STATUS } from './verdict.ts';

const environment = withInputs(process.env);
const pull = required(environment, 'PR_NUMBER');
const head = required(environment, 'HEAD_SHA');
const run = `${required(environment, 'GITHUB_REPOSITORY')}/actions/runs/${required(environment, 'GITHUB_RUN_ID')}`;
const target_url = `${required(environment, 'GITHUB_SERVER_URL')}/${run}`;
const at = head.slice(0, 7);
const pending = { state: 'pending', description: `Waiting for the review of ${at}` };

function statusNow(): typeof pending {
  const latest = latestReview(pull);
  const checks = checksAt(head);
  if (pullTips(pull).requested || isReviewing(checks)) {
    return pending;
  }
  const { carried } = latest;
  if (carried?.to === head && failsVerdict(checks)) {
    return { state: 'failure', description: `No review verdict carries to ${at}` };
  }
  const origin = carried?.to === head ? ` (carried from ${carried.from.slice(0, 7)})` : '';
  const description = `${verdictAt(latest, head) ?? 'No review verdict'}${origin} at ${at}`;
  return { state: passesAt(latest, head) ? 'success' : 'failure', description };
}

function post(status: typeof pending): void {
  gh(`statuses/${head}`, ['--method', 'POST', '--silent'], { ...status, context: VERDICT_STATUS, target_url });
  console.log(`${VERDICT_STATUS}: ${status.state}, ${status.description}`);
}

const status = String(environment.STARTING) === 'true' ? pending : statusNow();
post(status);
if (status.state === 'success' && statusNow().state !== 'success') {
  post(pending);
}
