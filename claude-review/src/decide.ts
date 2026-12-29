import { appendFileSync } from 'node:fs';

import { lastCompletedReview, pullTips } from './review.ts';
import { required } from './signIn.ts';
import { changedSince, decideTurn } from './turn.ts';

const pull = required(process.env, 'PR_NUMBER');
const base = required(process.env, 'BASE');
const checkedOut = required(process.env, 'HEAD_SHA');
const { review, reason } = decideTurn({
  action: required(process.env, 'EVENT_ACTION'),
  checkedOut,
  readCurrentHead: () => pullTips(pull).head,
  readLastReview: () => lastCompletedReview(pull),
  changedSince: (last) => changedSince(last, base, checkedOut, process.cwd()),
});
console.log(`${review ? 'Review' : 'No review'}: ${reason}`);
appendFileSync(required(process.env, 'GITHUB_OUTPUT'), `review=${review}\n`);
