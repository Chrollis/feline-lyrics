import assert from 'node:assert/strict';
import { test } from 'node:test';

import { pluginActions } from '../src/renderer/plugin-actions.ts';

function row(overrides = {}) {
  return {
    state: 'ACTIVE',
    builtin: false,
    uninstallable: false,
    ...overrides,
  };
}

test('an active user plugin offers Disable and Uninstall', () => {
  assert.deepEqual(pluginActions(row({ uninstallable: true })), {
    canEnable: false,
    canDisable: true,
    canUninstall: true,
  });
});

test('a pending user plugin offers Enable', () => {
  assert.deepEqual(pluginActions(row({ state: 'PENDING' })), {
    canEnable: true,
    canDisable: false,
    canUninstall: false,
  });
});

test('a builtin plugin offers no actions', () => {
  assert.deepEqual(pluginActions(row({ builtin: true })), {
    canEnable: false,
    canDisable: false,
    canUninstall: false,
  });
});

test('a failed discovery row offers no actions even when it names a directory', () => {
  assert.deepEqual(
    pluginActions(row({ state: 'FAILED', uninstallable: false })),
    {
      canEnable: false,
      canDisable: false,
      canUninstall: false,
    },
  );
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

test('Uninstall follows the flag, not the lifecycle state', () => {
  assert.equal(
    pluginActions(row({ state: 'PENDING', uninstallable: true })).canUninstall,
    true,
  );
});
