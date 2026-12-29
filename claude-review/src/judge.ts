import { annotation, latestReview, pullTips } from './review.ts';
import { required } from './signIn.ts';
import { threadsOf } from './staleThreads.ts';
import { judgeVerdict } from './verdict.ts';

const pull = required(process.env, 'PR_NUMBER');
const { passes, message } = judgeVerdict({
  head: required(process.env, 'HEAD_SHA'),
  latest: latestReview(pull),
  currentHead: pullTips(pull).head,
  readThreads: () => threadsOf(pull),
});
console.log(passes ? message : annotation('error', 'No passing verdict at head', message));
process.exitCode = passes ? 0 : 1;
