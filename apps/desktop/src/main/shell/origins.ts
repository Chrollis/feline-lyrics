import { APP_ORIGIN } from '../protocol/app-assets.js';
import type { ShellNavigationOrigins } from './navigation-guard.js';

/**
 * The Vite renderer origin announced by the dev server, or `null` when this run
 * has none. Electron sets the variable only for `npm run dev`; a malformed value
 * is treated as absent rather than handed to a window guard as an origin.
 */
export function rendererDevOrigin(): string | null {
  const rendererUrl = process.env['ELECTRON_RENDERER_URL'];

  if (rendererUrl === undefined || rendererUrl === '') {
    return null;
  }

  try {
    return new URL(rendererUrl).origin;
  } catch {
    return null;
  }
}

/**
 * The origins a shell window may stay on: the packaged page, plus the Vite dev
 * origin when one is announced. `null` means this run has no dev origin.
 */
export function shellNavigationOrigins(): ShellNavigationOrigins {
  return { appOrigin: APP_ORIGIN, devOrigin: rendererDevOrigin() };
}

/**
 * The origin a plugin page may be framed from: `null` when packaged, the dev
 * server's origin otherwise. A dev run that never announced its URL keeps the
 * wildcard-port form the contract allows.
 */
export function pluginFrameOrigin(packaged: boolean): string | null {
  if (packaged) {
    return null;
  }

  return rendererDevOrigin() ?? 'http://localhost:*';
}
