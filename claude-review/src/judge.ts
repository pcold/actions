import { checkMerges } from './mergeOnly.ts';
import type { MergeCheck } from './mergeOnly.ts';
import { annotation, latestReview, pullTips, refreshSummary } from './review.ts';
import { required } from './signIn.ts';
import { threadsOf } from './staleThreads.ts';
import { carryVerdict, judgeVerdict } from './verdict.ts';

const pull = required(process.env, 'PR_NUMBER');
const head = required(process.env, 'HEAD_SHA');
const recorded = latestReview(pull);
const { head: currentHead, requested } = pullTips(pull);
const readThreads = () => threadsOf(pull);

function readMerges(reviewed: string): MergeCheck {
  try {
    return checkMerges(reviewed, required(process.env, 'BASE'), head, required(process.env, 'CHECKOUT'));
  } catch (error) {
    return { parent: '', refusal: `The check for a merge-only head failed: ${error}` };
  }
}

const settled = currentHead === head && !requested;
const carry = settled ? carryVerdict(recorded, head, readMerges, readThreads) : { latest: recorded };
const { passes, message } = judgeVerdict({ head, currentHead, requested, readThreads, ...carry });
console.log(passes ? message : annotation('error', 'No passing verdict at head', message));
process.exitCode = passes ? 0 : 1;
if (currentHead === head) {
  try {
    refreshSummary(pull, head, carry.latest.carried);
  } catch (error) {
    console.log(annotation('warning', 'Summary comment not refreshed', String(error)));
  }
}
