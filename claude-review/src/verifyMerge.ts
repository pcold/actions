import { checkMerge } from './mergeOnly.ts';

const [base, head, ...more] = process.argv.slice(2);
try {
  if (!base || !head || more.length > 0) {
    throw new Error('usage: node verifyMerge.ts <base> <head>');
  }
  const { parent, refusal } = checkMerge(base, head, process.cwd());
  console.log(refusal ?? `merge-only, first parent ${parent}`);
  process.exitCode = refusal ? 1 : 0;
} catch (error) {
  console.error(String(error));
  process.exitCode = 2;
}
