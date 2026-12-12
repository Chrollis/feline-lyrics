import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';

import { readRequirements } from '@felyrics/toolchain';

const projectFile = fileURLToPath(
  new URL('../../../backend/pyproject.toml', import.meta.url),
);
const mediaBackend = fileURLToPath(
  new URL('../../../../../plugins/felyrics.media/backend', import.meta.url),
);

function projectDependencies(): string[] {
  const text = readFileSync(projectFile, 'utf8');
  const project = /\[project\]([\s\S]*?)(?=\n\[|$)/.exec(text)?.[1];

  assert.notEqual(project, undefined, 'pyproject.toml has no [project] table');

  const body = /^dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(project)?.[1];

  assert.notEqual(body, undefined, '[project] has no dependencies array');

  return [...body.matchAll(/"([^"]+)"/g)].map((match) => match[1] as string);
}

test('the builtin Python project tracks media requirements', () => {
  assert.deepEqual(projectDependencies(), readRequirements(mediaBackend));
});
