import { BrowserWindow } from 'electron';
import { join } from 'node:path';

import type { StartupStatus } from '../launch/startup.js';
import { guardShellContents, type ShellNavigationOrigins } from './navigation-guard.js';

export interface ShellWindowsOptions {
  readonly rendererRoot: string;
  /** `out/preload/index.cjs`, beside the built main process. */
  readonly preloadIndex: string;
  /** `out/preload/bootstrap.cjs`, beside the built main process. */
  readonly preloadBootstrap: string;
  /** What the main window loads when no dev server is announced. */
  readonly entryUrl: string;
  /** The origins a shell window may stay on, resolved once per window. */
  readonly origins: () => ShellNavigationOrigins;
}

/**
 * The window owner the main process holds: the two window handles stay private
 * to this closure, so no other module can hold or reassign one.
 */
export interface ShellWindows {
  createProgress(): void;
  promote(): void;
  raiseFocused(): void;
  activate(): void;
  sendStatus(status: StartupStatus): void;
  destroyProgress(): void;
}

/** Owns the progress and main windows, and the order they are opened in. */
export function createShellWindows(options: ShellWindowsOptions): ShellWindows {
  let progressWindow: BrowserWindow | null = null;
  let mainWindow: BrowserWindow | null = null;

  /**
   * The startup window exists before any plugin does: it reports provisioning, and
   * the main window is not created until the environment verifies.
   */
  function createProgressWindow(): BrowserWindow {
    const win = new BrowserWindow({
      width: 480,
      height: 360,
      resizable: false,
      minimizable: false,
      fullscreenable: false,
      show: false,
      title: 'Felyrics',
      webPreferences: {
        preload: options.preloadBootstrap,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    guardShellContents(win.webContents, options.origins());

    win.once('ready-to-show', () => {
      win.show();
    });
    win.on('closed', () => {
      progressWindow = null;
    });

    const rendererUrl = process.env['ELECTRON_RENDERER_URL'];

    if (rendererUrl) {
      void win.loadURL(`${rendererUrl}/bootstrap.html`);
    } else {
      void win.loadFile(join(options.rendererRoot, 'bootstrap.html'));
    }

    return win;
  }

  function createWindow(): void {
    const win = new BrowserWindow({
      width: 960,
      height: 640,
      minWidth: 720,
      minHeight: 480,
      show: false,
      webPreferences: {
        preload: options.preloadIndex,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    guardShellContents(win.webContents, options.origins());

    mainWindow = win;
    win.on('closed', () => {
      mainWindow = null;
    });

    win.once('ready-to-show', () => {
      win.show();
    });

    // The preload bridge is the renderer's only door to the backend, and a broken
    // path to it fails silently: the page loads, every button throws on
    // `undefined`. Say it once in the log instead of leaving it to the first click.
    win.webContents.on('did-finish-load', () => {
      void win.webContents
        .executeJavaScript('typeof window.felyrics')
        .then((kind: unknown) => {
          if (kind !== 'object') {
            console.error(
              `the preload bridge is missing (window.felyrics is ${String(kind)})`,
            );
          }
        })
        .catch((error: unknown) => {
          console.error('could not inspect the preload bridge', error);
        });
    });

    const rendererUrl = process.env['ELECTRON_RENDERER_URL'];
    if (rendererUrl) {
      // `npm run dev`: Vite serves the page over http://localhost, where the
      // `app://` policy does not apply and HMR works. Everything else loads the
      // built page from our own origin.
      void win.loadURL(rendererUrl);
    } else {
      void win.loadURL(options.entryUrl);
    }
  }

  function destroyProgress(): void {
    progressWindow?.destroy();
  }

  function promote(): void {
    // Create the main window before closing the progress window: a gap with no
    // window would fire `window-all-closed` and quit the app mid-startup.
    if (mainWindow === null) {
      createWindow();
    }

    destroyProgress();
  }

  function raiseFocused(): void {
    const win = mainWindow ?? progressWindow;

    if (win !== null) {
      if (win.isMinimized()) {
        win.restore();
      }

      win.show();
      win.focus();
    }
  }

  function activate(): void {
    if (mainWindow === null && progressWindow === null) {
      createWindow();
    }
  }

  function sendStatus(status: StartupStatus): void {
    if (progressWindow !== null && !progressWindow.isDestroyed()) {
      progressWindow.webContents.send('bootstrap:status', status);
    }
  }

  return {
    createProgress(): void {
      progressWindow = createProgressWindow();
    },
    promote,
    raiseFocused,
    activate,
    sendStatus,
    destroyProgress,
  };
}
