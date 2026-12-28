import { annotation } from './review.ts';
import { required } from './signIn.ts';
import { resolveStaleThreads } from './staleThreads.ts';

try {
  const outcome = resolveStaleThreads(required(process.env, 'PR_NUMBER'), required(process.env, 'HEAD_SHA'));
  console.log(`Stale review threads resolved: ${outcome}`);
} catch (error) {
  console.log(annotation('warning', 'Review threads left open', String(error)));
}
