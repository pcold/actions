import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import type { TestContext } from 'node:test';

import { signInFrom, withInputs, writeIdentityToken } from './signIn.ts';

const SUBSCRIBED = { CLAUDE_CODE_OAUTH_TOKEN: 'subscription-token' };
const FEDERATED = { REVIEW_AUTH: 'api', ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_x', ANTHROPIC_ORGANIZATION_ID: 'org' };

test('REVIEW_AUTH unset, empty or sub signs in with the subscription', () => {
  for (const REVIEW_AUTH of [undefined, '', 'sub']) {
    assert.equal(signInFrom({ ...SUBSCRIBED, REVIEW_AUTH }), 'sub');
  }
});

test('REVIEW_AUTH api signs in through federation, with the subscription token passed empty', () => {
  assert.equal(signInFrom({ ...FEDERATED, CLAUDE_CODE_OAUTH_TOKEN: '' }), 'api');
});

test('any other REVIEW_AUTH is refused by value, however close', () => {
  for (const REVIEW_AUTH of ['API', ' sub', 'api ', 'subscription']) {
    assert.throws(() => signInFrom({ ...SUBSCRIBED, REVIEW_AUTH }), {
      message: `REVIEW_AUTH is "${REVIEW_AUTH}"; it must be sub or api`,
    });
  }
});

test('a variable that may change who pays is refused on both paths, past an empty one listed first', () => {
  const overriding = [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_CUSTOM_HEADERS',
    'ANTHROPIC_PROFILE',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
    'CLAUDE_CODE_USE_MANTLE',
    'CLAUDE_CODE_USE_ANTHROPIC_AWS',
    'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  ];
  for (const name of overriding) {
    for (const signIn of [SUBSCRIBED, FEDERATED]) {
      const empty = Object.fromEntries(overriding.map((other) => [other, '']));
      assert.throws(() => signInFrom({ ...empty, ...signIn, [name]: 'x' }), new RegExp(`^Error: ${name} is set`));
    }
  }
});

test("each path refuses the other path's credentials", () => {
  assert.throws(() => signInFrom({ ...FEDERATED, ...SUBSCRIBED }), /CLAUDE_CODE_OAUTH_TOKEN is set/);
  for (const name of ['ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_ORGANIZATION_ID']) {
    assert.throws(() => signInFrom({ ...SUBSCRIBED, [name]: 'x' }), new RegExp(`${name} is set`));
  }
});

test('a path without its own credential is refused by name', () => {
  assert.throws(() => signInFrom({}), /CLAUDE_CODE_OAUTH_TOKEN is not set/);
  for (const name of ['ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_ORGANIZATION_ID']) {
    assert.throws(() => signInFrom({ ...FEDERATED, [name]: '' }), new RegExp(`${name} is not set`));
  }
});

test('an input reaches the environment under its name, and wins over what the job set', () => {
  const INPUTS = JSON.stringify({ 'max-turns': '9', 'claude-code-oauth-token': '' });
  assert.deepEqual(withInputs({ INPUTS, HOME: '/home', CLAUDE_CODE_OAUTH_TOKEN: 'from the job' }), {
    HOME: '/home',
    MAX_TURNS: '9',
    CLAUDE_CODE_OAUTH_TOKEN: '',
  });
});

function identityEnvironment(context: TestContext): Record<string, string> & { readonly directory: string } {
  const directory = mkdtempSync(join(tmpdir(), 'sign-in-test-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  context.after(() => mock.restoreAll());
  return {
    directory,
    ANTHROPIC_IDENTITY_TOKEN_FILE: join(directory, 'identity-token'),
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.example/?api-version=2.0',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token',
  };
}

test('the identity token is masked, lands in a private file, and a refresh replaces it', async (context) => {
  const environment = identityEnvironment(context);
  const file = join(environment.directory, 'identity-token');
  const tokens = ['first-jwt', 'second-jwt'];
  const fetched = mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ value: tokens.shift() })));
  const logged = mock.method(console, 'log', () => undefined);

  await writeIdentityToken(environment);
  assert.equal(readFileSync(file, 'utf8'), 'first-jwt');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  await writeIdentityToken(environment);
  assert.equal(readFileSync(file, 'utf8'), 'second-jwt');

  assert.deepEqual(readdirSync(environment.directory), ['identity-token']);
  assert.deepEqual(
    logged.mock.calls.map((call) => call.arguments),
    [['::add-mask::first-jwt'], ['::add-mask::second-jwt']],
  );
  assert.deepEqual(fetched.mock.calls[0]?.arguments, [
    'https://token.actions.example/?api-version=2.0&audience=https://api.anthropic.com',
    { headers: { authorization: 'Bearer request-token' } },
  ]);
});

test('a refused OIDC request fails with its status and leaves the current token in place', async (context) => {
  const environment = identityEnvironment(context);
  const replies = [Response.json({ value: 'first-jwt' }), new Response('no', { status: 403 })];
  mock.method(globalThis, 'fetch', () => Promise.resolve(replies.shift()));
  mock.method(console, 'log', () => undefined);

  await writeIdentityToken(environment);
  await assert.rejects(writeIdentityToken(environment), /returned 403: no/);
  assert.equal(readFileSync(join(environment.directory, 'identity-token'), 'utf8'), 'first-jwt');
});

test('a job without id-token: write is refused by the name GitHub would have set', async () => {
  await assert.rejects(writeIdentityToken({}), /ACTIONS_ID_TOKEN_REQUEST_URL is not set/);
});
