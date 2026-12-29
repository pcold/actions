import { checkMerges } from './mergeOnly.ts';
import type { MergeCheck } from './mergeOnly.ts';
import { annotation, latestReview, pullTips, refreshSummary } from './review.ts';
import type { CompletedReview } from './review.ts';
import { forkPointOf } from './risk.ts';
import { required } from './signIn.ts';
import { threadsOf } from './staleThreads.ts';
import { carryVerdict, judgeVerdict } from './verdict.ts';

const pull = required(process.env, 'PR_NUMBER');
const head = required(process.env, 'HEAD_SHA');
const recorded = latestReview(pull);
const { baseRef, head: currentHead, requested } = pullTips(pull);
const readThreads = () => threadsOf(pull);

function readMerges({ head: reviewed, forkPoint }: CompletedReview): MergeCheck {
  const base = `refs/remotes/origin/${baseRef}`;
  const checkout = required(process.env, 'CHECKOUT');
  try {
    const check = checkMerges(reviewed, base, head, checkout);
    return check.refusal || forkPointOf(base, reviewed, checkout) === forkPoint
      ? check
      : { ...check, refusal: `The review of ${reviewed} covers its diff from ${forkPoint}, not from ${base}.` };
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
