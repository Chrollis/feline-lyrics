import assert from 'node:assert/strict';
import { test } from 'node:test';

import { pluginActions } from '../../../src/renderer/view/plugin-actions.ts';

function row(overrides = {}) {
  return {
    state: 'ACTIVE',
    builtin: false,
    uninstallable: false,
    ...overrides,
  };
}

test('a builtin plugin offers no actions', () => {
  assert.deepEqual(pluginActions(row({ builtin: true })), {
    canEnable: false,
    canDisable: false,
    canUninstall: false,
  });
});

test('a failed live user row can still be uninstalled', () => {
  assert.deepEqual(
    pluginActions(row({ state: 'FAILED', uninstallable: true })),
    {
      canEnable: false,
      canDisable: false,
      canUninstall: true,
    },
  );
});
