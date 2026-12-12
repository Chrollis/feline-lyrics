import { app, net } from 'electron';
import { join } from 'node:path';

import type { ResolvedMirrorConfig } from '@felyrics/toolchain';

import { APP_ENTRY_URL } from './protocol/app-assets.js';
import { pickFile } from './shell/dialog.js';
import { pluginFrameOrigin, shellNavigationOrigins } from './shell/origins.js';
import { createShellWindows } from './shell/window.js';
import {
  registerAppScheme,
  registerPluginScheme,
  serveAppProtocol,
  servePluginProtocol,
} from './protocol/app-protocol.js';
import { hostPaths, shutdownBackend } from './backend/backend.js';
import { registerIpcMain } from './ipc.js';
import { createBoot } from './launch/start.js';
import { createQuitController } from './launch/quit.js';
import {
  parseSelfTestArgs,
  runPackagedKoffiSmoke,
} from './launch/self-test.js';
import { createPluginRuntime } from './plugin/runtime.js';

// A packaged self-test launch gets its own userData before the single-instance
// lock, so it cannot focus or join a running Felyrics and leaves nothing behind
// in the real profile.
const selfTest = parseSelfTestArgs(process.argv);

if (selfTest !== null) {
  app.setPath('userData', selfTest.dir);
}

// Before `app.whenReady()`: the scheme registry is frozen at startup. Both
// registrars share one `registerSchemesAsPrivileged` call, because Electron
// allows that call only once.
registerAppScheme();
registerPluginScheme();

// One instance owns provisioning; a second launch focuses the window that is
// already showing progress instead of racing a second `uv` run in the same venv.
const locked = app.requestSingleInstanceLock();

if (!locked) {
  app.quit();
}

/** Where the built renderer lives: `out/main/../renderer`. */
const RENDERER_ROOT = join(import.meta.dirname, '../renderer');

/** The progress and main windows, owned by the shell module. */
const windows = createShellWindows({
  rendererRoot: RENDERER_ROOT,
  preloadIndex: join(import.meta.dirname, '../preload/index.cjs'),
  preloadBootstrap: join(import.meta.dirname, '../preload/bootstrap.cjs'),
  entryUrl: APP_ENTRY_URL,
  origins: shellNavigationOrigins,
});

/** The plugin host entry, built beside this file as `out/main/utility.js`. */
const UTILITY_ENTRY = join(import.meta.dirname, 'utility.js');

// A request that never returns is worse than one that fails: the renderer shows
// a spinner forever with nothing to branch on. Probing and decoding audio are
// bounded by a few seconds in practice; a still batch can legitimately take
// minutes on a long video, so the plugin itself raises that call's budget.
const BACKEND_TIMEOUT_MS = 30_000;

let startupMirrors: ResolvedMirrorConfig | null = null;

/** The plugin subsystem: hosts, discovery and the user plugin operations. */
const plugins = createPluginRuntime({
  utilityEntry: UTILITY_ENTRY,
  backendTimeoutMs: BACKEND_TIMEOUT_MS,
  pickFile,
  mirrors: () => startupMirrors,
});

/**
 * The protocol's view of the app. `jobsRoot` starts empty because settings are
 * read just before startup and the protocol only serves requests after that.
 */
const appRoots = {
  rendererRoot: RENDERER_ROOT,
  jobsRoot: '',
  pluginIds: plugins.jobIds,
};

/** The startup attempt: the only place that starts a provision run. */
const boot = createBoot({
  windows,
  plugins,
  setJobsRoot: (dir) => {
    appRoots.jobsRoot = dir;
  },
  setMirrors: (mirrors) => {
    startupMirrors = mirrors;
  },
  shutdownBackend,
  fetchImpl: net.fetch as unknown as typeof fetch,
  userData: () => app.getPath('userData'),
  openLogPath: () => join(app.getPath('userData'), 'logs', 'provision.log'),
});

if (locked) {
  app.whenReady().then(async () => {
    if (selfTest !== null) {
      const ok = await runPackagedKoffiSmoke(selfTest.dir);

      app.exit(ok ? 0 : 1);

      return;
    }

    appRoots.jobsRoot = join(hostPaths().cacheDir, 'jobs');

    serveAppProtocol(appRoots);
    servePluginProtocol(() => plugins.packages(), {
      devOrigin: pluginFrameOrigin(app.isPackaged),
    });

    windows.createProgress();
    await boot.start();

    app.on('activate', () => {
      windows.activate();
    });
  });

  app.on('second-instance', () => {
    windows.raiseFocused();
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// The renderer channels reach the plugin runtime and the startup attempt through
// `ipc.ts`; both are module-level owners by the time a renderer asks.
registerIpcMain({ plugins, boot });

/**
 * Closing stdin is how the backend learns to stop: its read loop ends on EOF, so
 * the process exits on its own instead of being killed mid-write.
 *
 * The controller holds the first quit for at most five seconds while both halves
 * close; a second quit skips the wait, and the deadline force-closes the
 * utility children before exiting.
 */
const quitController = createQuitController({
  shutdownPlugins: () => plugins.shutdown(),
  shutdownBackend,
  forceClosePlugins: () => plugins.forceClose(),
  quit: () => app.quit(),
  exit: (code) => app.exit(code),
  log: (message, error) => {
    console.error(message, error);
  },
});

app.on('before-quit', (event) => {
  quitController.beforeQuit(event);
});
