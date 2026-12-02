import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const preloadUrl = new URL('../src/preload/index.ts', import.meta.url);
const mainUrl = new URL('../src/main/index.ts', import.meta.url);

async function source(url) {
  return readFile(url, 'utf8');
}

/**
 * The uninstall IPC seam is one channel name and one envelope. Electron's
 * `ipcMain`/`contextBridge` cannot be exercised outside the app, so this pins
 * the two registrations as source text: a renamed channel or a dropped `{ id }`
 * envelope fails here instead of only in a manual run.
 */
test('preload sends the uninstall id in an id envelope', async () => {
  const text = await source(preloadUrl);

  assert.ok(
    text.includes("uninstall: (id) => ipcRenderer.invoke('plugin:uninstall', { id })"),
    'preload exposes plugins.uninstall on the plugin:uninstall channel',
  );
});

test('main registers plugin:uninstall on the adapter handler', async () => {
  const text = await source(mainUrl);
  const start = text.indexOf("ipcMain.handle('plugin:uninstall'");

  assert.notEqual(start, -1, 'main registers the plugin:uninstall channel');

  const end = text.indexOf('\n);', start);
  assert.notEqual(end, -1, 'the registration is a closed call');

  const registration = text.slice(start, end);

  assert.ok(
    registration.includes('asResult(() => uninstallUserPluginRequest(request))'),
    'the registration runs the adapter through asResult',
  );
});
