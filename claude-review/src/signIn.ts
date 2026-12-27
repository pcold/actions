import { renameSync, writeFileSync } from 'node:fs';

export const PAYERS = { sub: 'Claude subscription', api: 'Console API credits' };

// Each path refuses the other's credentials, so the CLI never chooses between two sign-ins.
const CREDENTIALS = {
  sub: ['CLAUDE_CODE_OAUTH_TOKEN'],
  api: ['ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_ORGANIZATION_ID'],
};
// Any of these may change who pays. The wildcard refuses harmless switches too, so a new provider needs no edit.
const OVERRIDING = /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|CUSTOM_HEADERS|PROFILE)|CLAUDE_CODE_USE_\w+)$/;

/** Adds each action input under its environment name, such as MAX_TURNS for max-turns. */
export function withInputs({ INPUTS, ...environment }: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const inputs: Record<string, string> = JSON.parse(INPUTS ?? '{}');
  const named = Object.entries(inputs).map(([name, value]) => [name.toUpperCase().replaceAll('-', '_'), value]);
  return { ...environment, ...Object.fromEntries(named) };
}

export function required(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name];
  if (!value) {
    throw new Error(`${name} is not set`);
  }
  return value;
}

export function signInFrom(environment: NodeJS.ProcessEnv): keyof typeof PAYERS {
  const path = environment.REVIEW_AUTH || 'sub';
  if (path !== 'sub' && path !== 'api') {
    throw new Error(`REVIEW_AUTH is ${JSON.stringify(path)}; it must be sub or api`);
  }
  const others = CREDENTIALS[path === 'sub' ? 'api' : 'sub'];
  const set = Object.keys(environment).filter((name) => environment[name]);
  const refused = set.find((name) => OVERRIDING.test(name) || others.includes(name));
  if (refused) {
    throw new Error(`${refused} is set, and REVIEW_AUTH ${path} must not run beside it`);
  }
  CREDENTIALS[path].forEach((name) => required(environment, name));
  return path;
}

/** Writes GitHub's identity token where the CLI reads it, on every exchange for an Anthropic one. */
export async function writeIdentityToken(environment: NodeJS.ProcessEnv): Promise<void> {
  const url = `${required(environment, 'ACTIONS_ID_TOKEN_REQUEST_URL')}&audience=https://api.anthropic.com`;
  const headers = { authorization: `Bearer ${required(environment, 'ACTIONS_ID_TOKEN_REQUEST_TOKEN')}` };
  const response = await fetch(url, { headers });
  if (!response.ok) {
    throw new Error(`GitHub's OIDC endpoint returned ${response.status}: ${await response.text()}`);
  }
  const { value } = (await response.json()) as { value: string };
  console.log(`::add-mask::${value}`);
  // Renamed into place, so the CLI never reads a half-written token.
  const file = required(environment, 'ANTHROPIC_IDENTITY_TOKEN_FILE');
  writeFileSync(`${file}.next`, value, { mode: 0o600 });
  renameSync(`${file}.next`, file);
}
