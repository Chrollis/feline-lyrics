import { protocol } from 'electron';

import {
  APP_SCHEME,
  CONTENT_SECURITY_POLICY,
  contentTypeFor,
  resolveAssetPath,
} from './app-assets.js';
import { answerAppRequest, type AppRoots } from './app-response.js';
import {
  answerPluginRequest,
  PLUGIN_SCHEME,
  type PluginPackage,
  type PluginProtocolOptions,
} from './plugin-protocol.js';

export type { AppRoots };

/**
 * Both host schemes need the same privileges, and Electron allows
 * `registerSchemesAsPrivileged` to be called only once before `ready`, so the
 * two entries are registered together by whichever registrar runs first.
 *
 * `standard` gives the URL normal rules (an origin, relative paths, `..`
 * collapsing); `secure` puts it on the same footing as https for the APIs that
 * refuse to run on an insecure origin; `stream` is what lets `<audio>`/`<video>`
 * play a resource from this scheme -- without it Chromium refuses to stream
 * media over a custom protocol, which looks like a silent, unplayable track
 * while images from the same origin load fine.
 */
const PRIVILEGES = {
  standard: true,
  secure: true,
  supportFetchAPI: true,
  corsEnabled: true,
  stream: true,
} as const;

let schemesRegistered = false;

function registerHostSchemes(): void {
  if (schemesRegistered) {
    return;
  }

  schemesRegistered = true;

  protocol.registerSchemesAsPrivileged([
    { scheme: APP_SCHEME, privileges: { ...PRIVILEGES } },
    { scheme: PLUGIN_SCHEME, privileges: { ...PRIVILEGES } },
  ]);
}

/** Must run before `app.whenReady()`; registers both host schemes. */
export function registerAppScheme(): void {
  registerHostSchemes();
}

/** Must run before `app.whenReady()`; the same one-shot registration. */
export function registerPluginScheme(): void {
  registerHostSchemes();
}

const ASSETS = {
  resolveAssetPath,
  contentTypeFor,
  contentSecurityPolicy: CONTENT_SECURITY_POLICY,
};

/**
 * Serve both roots over the `app` scheme: `app://bundle/` for the page and its
 * assets, `app://job/<plugin>/<job>/<file>` for the files the host allocates.
 *
 * The file is read in `answerAppRequest` and handed back with an explicit
 * `Content-Type` plus the policy header. Letting `net.fetch(file://...)` do it
 * would be shorter, but a `.js` answered as `application/octet-stream` makes
 * `<script type="module">` fail with a mime error that points nowhere near the
 * cause.
 */
export function serveAppProtocol(roots: AppRoots): void {
  protocol.handle(APP_SCHEME, (request) =>
    answerAppRequest(roots, request.url, ASSETS),
  );
}

/**
 * Serves `plugin://<plugin id>/<package-relative entry>` from the packages whose
 * hosts are ACTIVE.
 *
 * The provider is a function, not a snapshot: plugins finish starting after this
 * handler is installed, and a package that stops being active must stop being
 * readable immediately.
 */
export function servePluginProtocol(
  getPackages: () => readonly PluginPackage[],
  options: PluginProtocolOptions,
): void {
  protocol.handle(PLUGIN_SCHEME, (request) =>
    answerPluginRequest(request.url, getPackages(), options),
  );
}
