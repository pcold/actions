import { appendFileSync } from 'node:fs';

import { settlesConflict } from './mergeOnly.ts';
import { lastCompletedReview, pullTips } from './review.ts';
import { required } from './signIn.ts';
import { changedSince, decideTurn } from './turn.ts';

const pull = required(process.env, 'PR_NUMBER');
const base = required(process.env, 'BASE');
const head = required(process.env, 'HEAD_SHA');
const { decision, reason } = decideTurn({
  forced: required(process.env, 'FORCED') === 'true',
  reopened: required(process.env, 'EVENT_ACTION') === 'reopened',
  head,
  currentHead: pullTips(pull).head,
  readLastReview: () => lastCompletedReview(pull),
  changedSince: (last) => changedSince(last, base, head, process.cwd()),
  settlesConflict: (last) => settlesConflict(last.head, base, head, process.cwd()),
});
console.log(`Decision: ${decision}, because ${reason}`);
appendFileSync(required(process.env, 'GITHUB_OUTPUT'), `decision=${decision}\n`);
