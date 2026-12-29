import { reviewDescription } from './description.ts';
import { annotation, describedPull } from './review.ts';
import { required, withInputs } from './signIn.ts';

const environment = withInputs(process.env);
const minimumWords = required(environment, 'MINIMUM_WORDS');
if (!/^\d+$/.test(minimumWords)) {
  throw new Error(`minimum-words is ${JSON.stringify(minimumWords)}; it must be a whole number`);
}
const pull = describedPull(required(environment, 'PR_NUMBER'));
const { summary, problems } = reviewDescription(pull, Number(minimumWords));
const failures = problems.map((problem) => annotation('error', 'Pull request description', problem));
console.log(failures.length > 0 ? failures.join('\n') : summary);
process.exitCode = failures.length > 0 ? 1 : 0;
