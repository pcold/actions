import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { delimiter, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { defaultInputs, historyLine, recordLine, repository } from './fixtures.ts';
import { patchOf } from './mergeOnly.ts';
import type { Progress } from './review.ts';

interface Run {
  readonly status: number | null;
  readonly output: string;
  /** The head's short SHA. */
  readonly head: string;
  readonly recordOf: (standingPaths: readonly string[], blocking?: boolean) => string;
  readonly historyOf: (reviews: number, defects: number, progress?: Progress) => string;
  /** Each comment body the run sent to a `gh` that finds no earlier summary and accepts every write. */
  readonly sent: readonly string[];
  readonly messages: unknown;
}

/** Reviews a pull request that adds the file `added`. */
async function runMain(
  context: TestContext,
  inputs: object,
  environment: object = {},
  added = 'src/a.ts',
  files: Record<string, string> = {},
): Promise<Run> {
  const { directory, git, commit } = repository(context);
  const fork = commit({ 'contract.md': 'The contract.' });
  const BASE_SHA = git('commit-tree', `${fork}^{tree}`, '-p', fork, '-m', 'Later');
  const HEAD_SHA = commit({ [added]: 'x\n' });
  writeFileSync(join(directory, 'sent'), '');
  for (const [name, content] of Object.entries({ earlier: '', threads: '', comments: '', ...files })) {
    writeFileSync(join(directory, name), content, { mode: 0o755 });
  }
  writeFileSync(
    join(directory, 'gh'),
    `#!/usr/bin/env bash
cd "${directory}"
case "$*" in
  *reviewThreads*) jq -r "\${@: -1}" threads ;;
  *DEFECT*--jq* | *--jq*DEFECT*) jq -r "\${@: -1}" comments ;;
  *--jq*) cat earlier ;;
  *) jq -c . >> sent ;;
esac
`,
  );
  chmodSync(join(directory, 'gh'), 0o755);
  const INPUTS = JSON.stringify({
    ...defaultInputs(),
    contract: 'contract.md',
    'rule-files': '- rules.md',
    'max-turns': '5',
    'timeout-minutes': '1',
    'claude-code-oauth-token': 'dummy-token',
    ...inputs,
  });
  const run = spawn(process.execPath, [join(import.meta.dirname, 'main.ts')], {
    cwd: directory,
    env: {
      PATH: `${directory}${delimiter}${process.env.PATH}`,
      HOME: directory,
      RUNNER_TEMP: directory,
      GITHUB_REPOSITORY: 'o/r',
      PR_NUMBER: '7',
      BASE_SHA,
      HEAD_SHA,
      CHANGES_FILE: join(directory, 'changes.txt'),
      INPUTS,
      ...environment,
    },
  });
  const chunks: string[] = [];
  run.stdout.on('data', (chunk) => chunks.push(String(chunk)));
  run.stderr.on('data', (chunk) => chunks.push(String(chunk)));
  const [status] = await once(run, 'close');
  const bodies = readFileSync(join(directory, 'sent'), 'utf8').split('\n').filter(Boolean);
  const sent = bodies.map((line) => JSON.parse(line).body);
  return {
    status,
    output: chunks.join(''),
    head: HEAD_SHA.slice(0, 7),
    recordOf: (standingPaths, blocking) => recordLine(HEAD_SHA, fork, standingPaths, blocking),
    historyOf: (reviews, defects, progress = 'progress') =>
      historyLine(reviews, defects, patchOf(BASE_SHA, HEAD_SHA, directory), progress),
    sent,
    messages: existsSync(join(directory, 'claude-review-messages.json'))
      ? JSON.parse(readFileSync(join(directory, 'claude-review-messages.json'), 'utf8'))
      : [],
  };
}

interface FakeApi {
  readonly environment: object;
  /** The model each request named. */
  readonly models: readonly string[];
  readonly requests: readonly string[];
}

/** An Anthropic API whose model answers every request with this one content block. */
async function fakeApi(context: TestContext, block: object, delta: object): Promise<FakeApi> {
  const models: string[] = [];
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    const body = await text(request);
    if (!request.url?.startsWith('/v1/messages')) {
      response.writeHead(404).end('{}');
      return;
    }
    models.push(JSON.parse(body).model);
    requests.push(body);
    const usage = { input_tokens: 1, output_tokens: 1 };
    const message = { id: 'm', type: 'message', role: 'assistant', model: 'claude-sonnet-5-6', content: [], usage };
    const stop_reason = 'text' in block ? 'end_turn' : 'tool_use';
    const events = [
      { type: 'message_start', message: { ...message, stop_reason: null, stop_sequence: null } },
      { type: 'content_block_start', index: 0, content_block: block },
      { type: 'content_block_delta', index: 0, delta },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage },
      { type: 'message_stop' },
    ];
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return { environment: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}` }, models, requests };
}

const running = (head: string): string => `<!-- claude-review -->\n**Review running** at \`${head}\``;
const SIGN_IN = 'Review auth: `sub` (Claude subscription)';

test('a finished review replaces its running notice with the verdict its findings earn, sign-in last', async (context) => {
  const outcome = {
    findings: [
      { path: 'a.ts', line: 3, severity: 'NIT', body: 'New.', posted: false, category: 'style', repeated: false },
      { path: 'b.ts', line: 9, severity: 'DEFECT', body: 'Still open.', posted: true, category: '', repeated: true },
      { path: 'b.ts', line: 12, severity: 'NIT', body: 'Still open too.', posted: true, category: 'docs', repeated: false },
    ],
    notes: 'All read.',
  };
  const block = { type: 'tool_use', id: 't', name: 'StructuredOutput', input: {} };
  const delta = { type: 'input_json_delta', partial_json: JSON.stringify(outcome) };
  const { environment } = await fakeApi(context, block, delta);
  const { status, output, head, recordOf, historyOf, sent } = await runMain(context, {}, environment);
  assert.equal(status, 0, output);
  const [notice, comment, summary, ...more] = sent;
  assert.equal(notice, running(head));
  assert.equal(comment, '**NIT** [style] New.');
  assert.deepEqual(more, []);
  const verdict = `### Verdict: BLOCK at \`${head}\`\n\nAll read.\n\n**Verdict: BLOCK** at \`${head}\`\n`;
  assert.ok(summary?.startsWith(`<!-- claude-review -->\n${recordOf(['b.ts'], true)}\n${historyOf(1, 1)}\n${verdict}`), summary);
  assert.ok(summary?.endsWith(`\n\n${SIGN_IN}`));
  assert.ok(output.includes(SIGN_IN), output);
  assert.doesNotMatch(output, /dummy-token/);
});

async function reviewOutcome(
  context: TestContext,
  findings: readonly object[],
  inputs: object = {},
): Promise<Awaited<ReturnType<typeof runMain>>> {
  const block = { type: 'tool_use', id: 't', name: 'StructuredOutput', input: {} };
  const delta = { type: 'input_json_delta', partial_json: JSON.stringify({ findings, notes: 'All read.' }) };
  const { environment } = await fakeApi(context, block, delta);
  return runMain(context, inputs, environment);
}

function nit(line: number, category: string, posted = false): object {
  return { path: 'a.ts', line, severity: 'NIT', body: `Nit ${line}.`, posted, category, repeated: false };
}

test('a NIT-only review is CLEAN, records that it does not block, and tags each NIT', async (context) => {
  const { status, output, head, recordOf, sent, messages } = await reviewOutcome(context, [
    nit(3, 'style'),
    nit(4, 'docs'),
  ]);
  assert.equal(status, 0, output);
  const [, first, second, summary] = sent;
  assert.equal(first, '**NIT** [style] Nit 3.');
  assert.equal(second, '**NIT** [docs] Nit 4.');
  assert.ok(summary?.includes(`**Verdict: CLEAN** at \`${head}\``), summary ?? '');
  assert.ok(summary?.includes(recordOf([], false)), summary ?? '');
  const result = (messages as { type: string; structured_output?: { findings: { category: string }[] } }[]).find(
    (message) => message.type === 'result',
  );
  assert.deepEqual(
    result?.structured_output?.findings.map(({ category }) => category),
    ['style', 'docs'],
  );
});

test('a defect plus NITs is BLOCK and records that the review blocks', async (context) => {
  const { status, output, head, recordOf, sent } = await reviewOutcome(context, [
    { path: 'a.ts', line: 3, severity: 'DEFECT', body: 'Wrong.', posted: false, category: '', repeated: false },
    nit(4, 'style'),
  ]);
  assert.equal(status, 0, output);
  const summary = sent.at(-1);
  assert.ok(summary?.includes(`**Verdict: BLOCK** at \`${head}\``), summary ?? '');
  assert.ok(summary?.includes(recordOf([], true)), summary ?? '');
});

for (const [name, history, progress] of [
  ['with the DEFECT count', `\n${historyLine(1, 1, 'c'.repeat(40), 'progress')}`, 'progress'],
  ['with no DEFECT', `\n${historyLine(1, 0, 'c'.repeat(40), 'progress')}`, 'no-progress'],
  ['from before histories', '', 'progress'],
] as const) {
  test(`a review after a record ${name} counts one more, records ${progress}, and counts only a DEFECT`, async (context) => {
    const block = { type: 'tool_use', id: 't', name: 'StructuredOutput', input: {} };
    const finding = { path: 'a.ts', line: 3, severity: 'NEEDS JUSTIFICATION', body: 'Why?', posted: false };
    const findings = [{ ...finding, category: '', repeated: false }];
    const delta = { type: 'input_json_delta', partial_json: JSON.stringify({ findings, notes: 'All read.' }) };
    const { environment } = await fakeApi(context, block, delta);
    const record = recordLine('a'.repeat(40), 'f'.repeat(40), [], true);
    const earlier = JSON.stringify({ id: 3, body: `<!-- claude-review -->\n${record}${history}\nOld.` });
    const { status, output, recordOf, historyOf, sent } = await runMain(context, {}, environment, 'src/a.ts', { earlier });
    assert.equal(status, 0, output);
    assert.ok(sent[0]?.includes(`${record}${history}\n**Review running**`), sent[0] ?? '');
    assert.ok(sent.at(-1)?.includes(`${recordOf([], true)}\n${historyOf(2, 0, progress)}\n`), sent.at(-1) ?? '');
  });
}

function threadNode(login: string, body: string, isResolved: boolean): object {
  return { id: 'T', isResolved, path: 'a.ts', comments: { nodes: [{ author: { login }, body, originalCommit: null }] } };
}

test('a review gets every DEFECT of the earlier ones, and one that comes back is recorded as repeated', async (context) => {
  const block = { type: 'tool_use', id: 't', name: 'StructuredOutput', input: {} };
  const finding = { path: 'a.ts', line: 3, severity: 'DEFECT', body: 'Back again.', category: '' };
  const findings = [{ ...finding, posted: false, repeated: true }];
  const delta = { type: 'input_json_delta', partial_json: JSON.stringify({ findings, notes: 'All read.' }) };
  const { environment, requests } = await fakeApi(context, block, delta);
  const nodes = [
    threadNode('github-actions', '**DEFECT** Open one.', false),
    threadNode('github-actions', '**DEFECT** Resolved one.', true),
    threadNode('github-actions', '**NIT** [style] Thread nit.', false),
    threadNode('someone', '**DEFECT** From a person.', false),
  ];
  const bot = { login: 'github-actions[bot]' };
  const comments = [
    { user: bot, body: '`b.ts:9` **DEFECT** Outside the diff.' },
    { user: bot, body: '`b.ts:9` **NIT** [style] Outside nit.' },
    { user: { login: 'someone' }, body: '`b.ts:9` **DEFECT** Quoted by a person.' },
  ];
  const record = recordLine('a'.repeat(40), 'f'.repeat(40), [], true);
  const history = historyLine(1, 3, 'c'.repeat(40), 'progress');
  const { status, output, historyOf, sent } = await runMain(context, {}, environment, 'src/a.ts', {
    earlier: JSON.stringify({ id: 3, body: `<!-- claude-review -->\n${record}\n${history}\nOld.` }),
    threads: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes } } } } }),
    comments: JSON.stringify(comments),
  });
  assert.equal(status, 0, output);
  const prompt = requests.join('\n').replaceAll('\\', '');
  for (const expected of [
    '{"resolved":false,"text":"`a.ts` **DEFECT** Open one."}',
    '{"resolved":true,"text":"`a.ts` **DEFECT** Resolved one."}',
    '{"resolved":false,"text":"`b.ts:9` **DEFECT** Outside the diff."}',
  ]) {
    assert.ok(prompt.includes(expected), expected);
  }
  assert.doesNotMatch(prompt, /Thread nit|From a person|Outside nit|Quoted by a person/);
  assert.ok(sent.at(-1)?.includes(historyOf(2, 1, 'repeated-defect')), sent.at(-1) ?? '');
});

test('a review gets a DEFECT of a review that did not finish, and still counts as the first', async (context) => {
  const block = { type: 'tool_use', id: 't', name: 'StructuredOutput', input: {} };
  const delta = { type: 'input_json_delta', partial_json: '{"findings":[],"notes":"None."}' };
  const { environment, requests } = await fakeApi(context, block, delta);
  const nodes = [threadNode('github-actions', '**DEFECT** Posted before the end.', false)];
  const { status, output, historyOf, sent } = await runMain(context, {}, environment, 'src/a.ts', {
    threads: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes } } } } }),
  });
  assert.equal(status, 0, output);
  assert.ok(requests.join('\n').includes('**DEFECT** Posted before the end.'));
  assert.ok(sent.at(-1)?.includes(historyOf(1, 0)), sent.at(-1) ?? '');
});

test('a git that cannot make the patch ID costs the review a warning, not its verdict', async (context) => {
  const block = { type: 'tool_use', id: 't', name: 'StructuredOutput', input: {} };
  const delta = { type: 'input_json_delta', partial_json: '{"findings":[],"notes":"None."}' };
  const { environment } = await fakeApi(context, block, delta);
  const git = '#!/usr/bin/env bash\n[ "$1" != patch-id ] || exit 129\nexport PATH="${PATH#*:}"\nexec git "$@"\n';
  const { status, output, recordOf, sent } = await runMain(context, {}, environment, 'src/a.ts', { git });
  assert.equal(status, 0, output);
  assert.match(output, /::warning title=No patch ID recorded::/);
  assert.ok(sent.at(-1)?.includes(`${recordOf([], false)}\n${historyLine(1, 0, '', 'progress')}\n### Verdict: CLEAN`), sent.at(-1) ?? '');
});

test('nits-block true makes a NIT-only review BLOCK and record that it blocks', async (context) => {
  const { status, output, head, recordOf, sent } = await reviewOutcome(context, [nit(3, 'clarity')], {
    'nits-block': 'true',
  });
  assert.equal(status, 0, output);
  const summary = sent.at(-1);
  assert.ok(summary?.includes(`**Verdict: BLOCK** at \`${head}\``), summary ?? '');
  assert.ok(summary?.includes(recordOf([], true)), summary ?? '');
});

test('a posted NIT after three new ones stays in the standing paths', async (context) => {
  const { status, output, recordOf, sent } = await reviewOutcome(context, [
    nit(1, 'naming'),
    nit(2, 'style'),
    nit(3, 'docs'),
    { path: 'b.ts', line: 4, severity: 'NIT', body: 'Still open.', posted: true, category: 'clarity', repeated: false },
  ]);
  assert.equal(status, 0, output);
  assert.ok(sent.at(-1)?.includes(recordOf(['b.ts'], false)), sent.at(-1) ?? '');
});

test('more than three NITs are capped, and each kept NIT keeps its category in the messages', async (context) => {
  const findings = [nit(1, 'naming'), nit(2, 'style'), nit(3, 'docs'), nit(4, 'tests'), nit(5, 'clarity')];
  const { status, output, sent, messages } = await reviewOutcome(context, findings);
  assert.equal(status, 0, output);
  const comments = sent.filter((body) => body.startsWith('**NIT**'));
  assert.deepEqual(comments, ['**NIT** [naming] Nit 1.', '**NIT** [style] Nit 2.', '**NIT** [docs] Nit 3.']);
  const result = (messages as { type: string; structured_output?: { findings: { category: string }[] } }[]).find(
    (message) => message.type === 'result',
  );
  assert.deepEqual(
    result?.structured_output?.findings.map(({ category }) => category),
    ['naming', 'style', 'docs'],
  );
});

test('an omitted nits-block keeps NITs from blocking, as a caller of main does today', async (context) => {
  const { status, sent, recordOf } = await reviewOutcome(context, [nit(3, 'other')], { 'nits-block': undefined });
  assert.equal(status, 0);
  assert.ok(sent.at(-1)?.includes(recordOf([], false)));
});

test('a nits-block that is neither true nor false fails before anything reaches GitHub', async (context) => {
  const { status, output, sent } = await runMain(context, { 'nits-block': 'yes' });
  assert.equal(status, 1);
  assert.match(output, /NITS_BLOCK is "yes"/);
  assert.deepEqual(sent, []);
});

test('a run that ends in prose is incomplete, and a verdict in that prose never reaches the PR', async (context) => {
  const delta = { type: 'text_delta', text: 'All good. Verdict: CLEAN' };
  const { environment } = await fakeApi(context, { type: 'text', text: '' }, delta);
  const { status, output, head, sent } = await runMain(context, {}, environment);
  assert.equal(status, 1, output);
  assert.ok(sent.at(-1)?.includes(`**Review incomplete** at \`${head}\`: `), output);
  assert.doesNotMatch(sent.join('\n'), /Verdict|CLEAN/);
});

test('a run that hits its turn cap says so and fails', async (context) => {
  const block = { type: 'tool_use', id: 't', name: 'Glob', input: {} };
  const delta = { type: 'input_json_delta', partial_json: '{"pattern":"*.md"}' };
  const { environment } = await fakeApi(context, block, delta);
  const { status, head, sent } = await runMain(context, { 'max-turns': '1' }, environment);
  assert.equal(status, 1);
  const incomplete = `\\*\\*Review incomplete\\*\\* at \`${head}\`: .*maximum number of turns \\(1\\)`;
  assert.match(sent.at(-1) ?? '', new RegExp(incomplete));
});

test('a run past its timeout posts itself as incomplete, with no record, and fails', async (context) => {
  const { status, output, head, sent } = await runMain(context, { 'timeout-minutes': '0' });
  assert.equal(status, 1, output);
  const incomplete = `<!-- claude-review -->\n**Review incomplete** at \`${head}\`: it ran past 0 minutes`;
  assert.deepEqual(sent, [running(head), `${incomplete}\n\n${SIGN_IN}`]);
});

test('a refused sign-in fails before anything reaches GitHub', async (context) => {
  const { status, output, sent } = await runMain(context, {}, { ANTHROPIC_API_KEY: 'sk-dummy' });
  assert.equal(status, 1);
  assert.match(output, /ANTHROPIC_API_KEY is set/);
  assert.doesNotMatch(output, /sk-dummy/);
  assert.deepEqual(sent, []);
});

test('a contract that is not in the checkout fails before anything reaches GitHub', async (context) => {
  const { status, output, sent } = await runMain(context, { contract: 'moved.md' });
  assert.equal(status, 1);
  assert.match(output, /moved\.md/);
  assert.deepEqual(sent, []);
});

test('a high-risk rule that cannot be read fails before anything reaches GitHub', async (context) => {
  const { status, output, sent } = await runMain(context, { 'high-risk-changed-files': 'many' });
  assert.equal(status, 1);
  assert.match(output, /HIGH_RISK_CHANGED_FILES is "many"/);
  assert.deepEqual(sent, []);
});

const CUSTOM_MODELS = { 'standard-model': 'claude-custom-small', 'high-risk-model': 'claude-custom-large' };
const STANDARD = '(standard: no high-risk rule matched)\n';
const HIGH_RISK = '(high risk)\n- "src/auth/a.ts" matches **/auth/**\n';

for (const { inputs, added, model, logged } of [
  { inputs: {}, added: 'src/a.ts', model: 'claude-sonnet-5-6', logged: STANDARD },
  { inputs: {}, added: 'src/auth/a.ts', model: 'claude-opus-5-6', logged: HIGH_RISK },
  { inputs: CUSTOM_MODELS, added: 'src/a.ts', model: 'claude-custom-small', logged: STANDARD },
  { inputs: CUSTOM_MODELS, added: 'src/auth/a.ts', model: 'claude-custom-large', logged: HIGH_RISK },
]) {
  test(`a change to ${added} is reviewed by ${model}, and the log says why beside the sign-in`, async (context) => {
    const block = { type: 'tool_use', id: 't', name: 'StructuredOutput', input: {} };
    const delta = { type: 'input_json_delta', partial_json: '{"findings":[],"notes":"None."}' };
    const { environment, models } = await fakeApi(context, block, delta);
    const { status, output } = await runMain(context, inputs, environment, added);
    assert.equal(status, 0, output);
    assert.deepEqual([...new Set(models)], [model]);
    assert.ok(output.startsWith(`${SIGN_IN}\nReview model: \`${model}\` ${logged}`), output);
  });
}
