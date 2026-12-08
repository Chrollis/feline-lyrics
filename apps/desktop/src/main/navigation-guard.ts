import type { WebContents } from 'electron';

/**
 * The origins a shell window may stay on: the packaged `app://bundle` page and,
 * in a dev run, the Vite renderer origin.
 */
export interface ShellNavigationOrigins {
  readonly appOrigin: string;
  readonly devOrigin: string | null;
}

function sameOrigin(url: URL, allowed: string): boolean {
  let base: URL;

  try {
    base = new URL(allowed);
  } catch {
    return false;
  }

  return (
    url.protocol === base.protocol &&
    url.host === base.host &&
    url.username === '' &&
    url.password === ''
  );
}

/**
 * True only for a top-level navigation that stays on the packaged shell origin
 * or on the configured renderer dev origin. Parsing is done here, so an
 * unparsable URL is rejected rather than treated as a match.
 */
export function isAllowedShellNavigation(
  url: string,
  origins: ShellNavigationOrigins,
): boolean {
  let parsed: URL;

  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (sameOrigin(parsed, origins.appOrigin)) {
    return true;
  }

  return origins.devOrigin !== null && sameOrigin(parsed, origins.devOrigin);
}

/**
 * Defense in depth for the shell and progress windows: no popups, and no
 * top-level navigation away from the allowed origins. Plugin pages live in
 * `plugin://` iframes and are not affected by this window guard.
 */
export function guardShellContents(
  contents: WebContents,
  origins: ShellNavigationOrigins,
): void {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));

  contents.on('will-navigate', (event, url) => {
    if (!isAllowedShellNavigation(url, origins)) {
      event.preventDefault();
    }
  });
}
