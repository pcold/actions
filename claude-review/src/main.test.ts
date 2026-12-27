import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

interface Run {
  readonly status: number | null;
  readonly output: string;
  /** Each comment body the run sent to a `gh` that finds no earlier summary and accepts every write. */
  readonly sent: readonly string[];
}

async function runMain(context: TestContext, inputs: object, environment: object = {}): Promise<Run> {
  const directory = mkdtempSync(join(tmpdir(), 'review-main-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'contract.md'), 'The contract.');
  writeFileSync(join(directory, 'sent'), '');
  writeFileSync(
    join(directory, 'gh'),
    `#!/usr/bin/env bash\ncase "$*" in *--jq*) ;; *) jq -c . >> "${directory}/sent" ;; esac\n`,
  );
  chmodSync(join(directory, 'gh'), 0o755);
  const INPUTS = JSON.stringify({
    contract: 'contract.md',
    'rule-files': '- rules.md',
    model: 'claude-sonnet-5-6',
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
      BASE_SHA: 'base-sha',
      HEAD_SHA: '0123456789abcdef0123456789abcdef01234567',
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
  return { status, output: chunks.join(''), sent: bodies.map((line) => JSON.parse(line).body) };
}

/** An Anthropic API whose model answers every request with this one content block. */
async function fakeApi(context: TestContext, block: object, delta: object): Promise<object> {
  const server = createServer((request, response) => {
    request.resume();
    if (!request.url?.startsWith('/v1/messages')) {
      response.writeHead(404).end('{}');
      return;
    }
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
  return { ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}` };
}

const RUNNING = '<!-- claude-review -->\n**Review running** at `0123456`';
const SIGN_IN = 'Review auth: `sub` (Claude subscription)';

test('a finished review replaces its running notice with the verdict its findings earn, sign-in last', async (context) => {
  const outcome = {
    findings: [
      { path: 'a.ts', line: 3, severity: 'NIT', body: 'New.', posted: false },
      { path: 'a.ts', line: 9, severity: 'DEFECT', body: 'Still open.', posted: true },
    ],
    notes: 'All read.',
  };
  const block = { type: 'tool_use', id: 't', name: 'StructuredOutput', input: {} };
  const delta = { type: 'input_json_delta', partial_json: JSON.stringify(outcome) };
  const { status, output, sent } = await runMain(context, {}, await fakeApi(context, block, delta));
  assert.equal(status, 0, output);
  const [running, comment, summary, ...more] = sent;
  assert.equal(running, RUNNING);
  assert.equal(comment, '**NIT** New.');
  assert.deepEqual(more, []);
  assert.match(summary ?? '', /^<!-- claude-review -->\nAll read\.\n\n\*\*Verdict: BLOCK\*\* at `0123456`\n/);
  assert.ok(summary?.endsWith(`\n\n${SIGN_IN}`));
  assert.ok(output.includes(SIGN_IN), output);
  assert.doesNotMatch(output, /dummy-token/);
});

test('a run that ends in prose is incomplete, and a verdict in that prose never reaches the PR', async (context) => {
  const delta = { type: 'text_delta', text: 'All good. Verdict: CLEAN' };
  const api = await fakeApi(context, { type: 'text', text: '' }, delta);
  const { status, output, sent } = await runMain(context, {}, api);
  assert.equal(status, 1, output);
  assert.match(sent.at(-1) ?? output, /\*\*Review incomplete\*\* at `0123456`: /);
  assert.doesNotMatch(sent.join('\n'), /Verdict|CLEAN/);
});

test('a run that hits its turn cap says so and fails', async (context) => {
  const block = { type: 'tool_use', id: 't', name: 'Glob', input: {} };
  const delta = { type: 'input_json_delta', partial_json: '{"pattern":"*.md"}' };
  const { status, sent } = await runMain(context, { 'max-turns': '1' }, await fakeApi(context, block, delta));
  assert.equal(status, 1);
  assert.match(sent.at(-1) ?? '', /\*\*Review incomplete\*\* at `0123456`: .*maximum number of turns \(1\)/);
});

test('a run past its timeout posts itself as incomplete, with the sign-in last, and fails', async (context) => {
  const { status, output, sent } = await runMain(context, { 'timeout-minutes': '0' });
  assert.equal(status, 1, output);
  const incomplete = '<!-- claude-review -->\n**Review incomplete** at `0123456`: it ran past 0 minutes';
  assert.deepEqual(sent, [RUNNING, `${incomplete}\n\n${SIGN_IN}`]);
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
