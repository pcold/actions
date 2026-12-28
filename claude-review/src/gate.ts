import { judgeHead } from './headReview.ts';
import { annotation, lastCompletedReview, pullTips } from './review.ts';
import { forkPointOf, highRiskReasons, riskRulesFrom } from './risk.ts';
import { required, withInputs } from './signIn.ts';

const environment = withInputs(process.env);
const pull = required(environment, 'PR_NUMBER');
const { base, head } = pullTips(pull);
const checkedOut = required(environment, 'HEAD_SHA');
const { passes, message } = judgeHead({
  checkedOut,
  currentHead: head,
  forkPoint: forkPointOf(base, checkedOut, process.cwd()),
  reasons: highRiskReasons(riskRulesFrom(environment), base, checkedOut, process.cwd()),
  readLastReview: () => lastCompletedReview(pull),
});
console.log(passes ? message : annotation('error', 'No review at head', message));
process.exitCode = passes ? 0 : 1;
