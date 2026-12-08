import { app, ipcMain, shell } from 'electron';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { mirrorConfigPath } from '@felyrics/toolchain';

import { hostPaths, pingBackend } from './backend/backend.js';
import type { Boot } from './launch/start.js';
import { asResult } from './plugin/ipc.js';
import type { PluginRuntime } from './plugin/runtime.js';

/** The two owners the renderer's channels reach. */
export interface IpcDependencies {
  readonly plugins: PluginRuntime;
  readonly boot: Boot;
}

/**
 * Registers every renderer channel once, at module scope: the table is complete
 * before `whenReady` and before any window exists, exactly as it was when it
 * lived in `index.ts`.
 */
export function registerIpcMain(deps: IpcDependencies): void {
  const { plugins, boot } = deps;

  ipcMain.handle('ping', () => 'pong');

  ipcMain.handle('backend:ping', () => asResult(() => pingBackend()));

  ipcMain.handle('plugin:list', () => asResult(async () => plugins.list()));

  ipcMain.handle('plugin:request', (_event, request: unknown) =>
    asResult(() => plugins.request(request)),
  );

  ipcMain.handle('plugin:enable', (_event, request: unknown) =>
    asResult(() => plugins.enable(request)),
  );

  ipcMain.handle('plugin:disable', (_event, request: unknown) =>
    asResult(() => plugins.disable(request)),
  );

  ipcMain.handle('plugin:uninstall', (_event, request: unknown) =>
    asResult(() => plugins.uninstall(request)),
  );

  ipcMain.handle('plugin:folder', () =>
    asResult(async () => {
      const root = hostPaths().userPluginsRoot;

      await mkdir(root, { recursive: true });

      return shell.openPath(root);
    }),
  );

  ipcMain.handle('plugin:install', () => asResult(() => plugins.install()));

  // The startup window asks for the latest status after it subscribes, because
  // the run may have started before its page finished loading. The renderer that
  // asked is the progress window, so the answer goes back on its own sender.
  ipcMain.on('bootstrap:ready', (event) => {
    const status = boot.latest();

    if (status !== null) {
      event.sender.send('bootstrap:status', status);
    }
  });

  ipcMain.handle('bootstrap:retry', () => boot.start(false));
  ipcMain.handle('bootstrap:rebuild', () => boot.start(true));
  ipcMain.handle('bootstrap:quit', () => {
    app.quit();
  });
  ipcMain.handle('bootstrap:open-log', async () => {
    await shell.openPath(join(app.getPath('userData'), 'logs', 'provision.log'));
  });
  ipcMain.handle('bootstrap:open-config', async () => {
    const target =
      boot.latest()?.configPath ?? mirrorConfigPath(app.getPath('userData'));

    await shell.openPath(target);
  });
}
