import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const SETTINGS = join(import.meta.dirname, '../../.claude/settings.json');

test('the committed Claude settings enable pstack from the marketplace that publishes it', () => {
  const settings = JSON.parse(readFileSync(SETTINGS, 'utf8'));
  assert.deepEqual(settings.extraKnownMarketplaces?.['cursor-plugins']?.source, {
    source: 'github',
    repo: 'cursor/plugins',
  });
  assert.equal(settings.enabledPlugins?.['pstack@cursor-plugins'], true);
});
