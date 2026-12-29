import { annotation, latestReview, pullTips, refreshSummary } from './review.ts';
import { required } from './signIn.ts';
import { threadsOf } from './staleThreads.ts';
import { judgeVerdict } from './verdict.ts';

const pull = required(process.env, 'PR_NUMBER');
const head = required(process.env, 'HEAD_SHA');
const latest = latestReview(pull);
const { head: currentHead, requested } = pullTips(pull);
const readThreads = () => threadsOf(pull);
const { passes, message } = judgeVerdict({ head, currentHead, requested, latest, readThreads });
console.log(passes ? message : annotation('error', 'No passing verdict at head', message));
process.exitCode = passes ? 0 : 1;
if (currentHead === head) {
  try {
    refreshSummary(pull, head);
  } catch (error) {
    console.log(annotation('warning', 'Summary comment not refreshed', String(error)));
  }
}
