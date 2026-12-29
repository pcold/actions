import assert from 'node:assert/strict';
import { accessSync, writeFileSync } from 'node:fs';

import { query } from '@anthropic-ai/claude-agent-sdk';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

import { patchOf } from './mergeOnly.ts';
import {
  annotation,
  composeSummary,
  findingsBlock,
  historyOf,
  lastCompletedReview,
  nitsBlockFrom,
  postFinding,
  prepareFindings,
  reviewOptions,
  reviewPrompt,
  upsertSummary,
} from './review.ts';
import type { CompletedReview, Outcome } from './review.ts';
import { forkPointOf, highRiskReasons, riskRulesFrom } from './risk.ts';
import { PAYERS, required, signInFrom, withInputs, writeIdentityToken } from './signIn.ts';

const environment = withInputs(process.env);
const signIn = signInFrom(environment);
const signInLine = `Review auth: \`${signIn}\` (${PAYERS[signIn]})`;
console.log(signInLine);

accessSync(required(environment, 'CONTRACT'));
const nitsBlock = nitsBlockFrom(environment);

const base = required(environment, 'BASE_SHA');
const head = required(environment, 'HEAD_SHA');
const standardModel = required(environment, 'STANDARD_MODEL');
const highRiskModel = required(environment, 'HIGH_RISK_MODEL');
const reasons = highRiskReasons(riskRulesFrom(environment), base, head, process.cwd());
const [model, tier] = reasons.length
  ? [highRiskModel, 'high risk']
  : [standardModel, 'standard: no high-risk rule matched'];
console.log([`Review model: \`${model}\` (${tier})`, ...reasons.map((reason) => `- ${reason}`)].join('\n'));

if (signIn === 'api') {
  await writeIdentityToken(environment);
  const warn = (error: unknown): void => console.log(`::warning::Refreshing the OIDC token failed: ${String(error)}`);
  // GitHub's tokens last minutes.
  setInterval(() => void writeIdentityToken(environment).catch(warn), 4 * 60_000).unref();
}

const minutes = Number(required(environment, 'TIMEOUT_MINUTES'));
const abortController = new AbortController();
setTimeout(() => abortController.abort(), minutes * 60_000).unref();
const options = { ...reviewOptions(environment, model), abortController };
const messages: SDKMessage[] = [];

async function review(): Promise<Outcome> {
  // Throws the reason after an error result, such as the turn cap.
  for await (const message of query({ prompt: reviewPrompt(environment), options })) {
    messages.push(message);
  }
  const result = messages.find((message) => message.type === 'result');
  // Not the prose it ended on, which may name a verdict.
  assert(result?.subtype === 'success' && result.structured_output, 'the run returned no findings');
  return result.structured_output as Outcome;
}

function patchOrNone(): string {
  try {
    return patchOf(base, head, process.cwd());
  } catch (error) {
    console.log(annotation('warning', 'No patch ID recorded', String(error)));
    return '';
  }
}

const pull = required(environment, 'PR_NUMBER');
const earlier = lastCompletedReview(pull);
// Clears the last verdict: a PR watcher wakes only when the verdict changes, and this run may be cancelled.
upsertSummary(pull, `**Review running** at \`${head.slice(0, 7)}\``);
let summary: string;
let completed: CompletedReview | undefined;
try {
  const outcome = await review();
  const findings = prepareFindings(outcome.findings);
  const result = messages.find((message) => message.type === 'result');
  if (result && 'structured_output' in result) {
    result.structured_output = { findings, notes: outcome.notes };
  }
  findings.filter(({ posted }) => !posted).forEach((finding) => postFinding(pull, head, finding));
  summary = composeSummary({ findings, notes: outcome.notes }, head, nitsBlock);
  const standing = new Set(findings.filter(({ posted }) => posted).map(({ path }) => path));
  completed = {
    head,
    forkPoint: forkPointOf(base, head, process.cwd()),
    standingPaths: [...standing],
    blocking: findingsBlock(findings, nitsBlock),
    history: {
      reviews: (earlier ? historyOf(earlier).reviews : 0) + 1,
      defect: findings.some(({ severity }) => severity === 'DEFECT'),
      patch: patchOrNone(),
    },
  };
} catch (error) {
  const reason = abortController.signal.aborted ? `it ran past ${minutes} minutes` : String(error);
  summary = `**Review incomplete** at \`${head.slice(0, 7)}\`: ${reason}`;
  process.exitCode = 1;
}
upsertSummary(pull, `${summary}\n\n${signInLine}`, completed);
writeFileSync(`${required(environment, 'RUNNER_TEMP')}/claude-review-messages.json`, JSON.stringify(messages));
