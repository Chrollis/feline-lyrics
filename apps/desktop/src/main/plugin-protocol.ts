import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';

/** The scheme that serves an enabled plugin package. */
export const PLUGIN_SCHEME = 'plugin';

/** One active package the scheme may read from. */
export interface PluginPackage {
  /** The manifest id, which is also the URL host. */
  readonly id: string;
  /** Absolute package directory; it never leaves the main process. */
  readonly directory: string;
}

/** Where a plugin page may be framed from, selected by the main process. */
export interface PluginProtocolOptions {
  /**
   * The dev app's origin, or `null` in a packaged run. A dev server that did not
   * announce itself keeps the contract's catch-all origin.
   */
  readonly devOrigin: string | null;
}

/**
 * Manifest ids are lowercase kebab segments joined by exactly one dot, so the
 * host is also a valid, single-label-like origin. Rejecting anything else keeps
 * a URL from naming a package that discovery did not derive.
 */
const PLUGIN_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*\.[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * The first id segment is also a directory name, and Windows reserves these
 * device names; the manifest validators refuse them, so the scheme does too.
 */
const RESERVED_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * The types a plugin page can reference, named explicitly. The renderer's table
 * lives in `app-assets.ts`; this module is imported directly by `node --test`,
 * where a runtime `.js` import of another source file does not resolve, so the
 * two lists are kept in step by hand and `mime-parity.test.mjs` fails when they
 * diverge. `application/octet-stream` is the safe default: a script or a module
 * refused for its type fails far from the cause.
 */
export const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.flac': 'audio/flac',
};

export function contentTypeFor(file: string): string {
  return MIME_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * The policy a plugin page runs under.
 *
 * The host already answers with this header, and a plugin may add its own meta
 * policy to tighten it, but a meta tag cannot loosen what came on the wire. The
 * media and image schemes stay reachable so the page can render a job URL.
 */
export function pluginContentSecurityPolicy(devOrigin: string | null): string {
  const ancestors =
    devOrigin === null ? 'app://bundle' : `app://bundle ${devOrigin}`;

  return [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: app:",
    "media-src 'self' app:",
    "font-src 'self' data:",
    "connect-src 'self' app:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "frame-src 'none'",
    `frame-ancestors ${ancestors}`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

interface PluginRequest {
  readonly id: string;
  /** The decoded path, with `\` already treated as a separator. */
  readonly path: string;
}

/**
 * Split a `plugin://<id>/<entry>` URL into its package and its relative path.
 *
 * `new URL` leaves the host of a non-special scheme exactly as written, so an
 * uppercase id fails the pattern here instead of being silently lowercased.
 */
function parsePluginUrl(url: string): PluginRequest | null {
  let parsed: URL;

  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  if (parsed.protocol !== `${PLUGIN_SCHEME}:`) {
    return null;
  }

  if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') {
    return null;
  }

  if (!PLUGIN_ID.test(parsed.host)) {
    return null;
  }

  if (RESERVED_DEVICE.test(parsed.host.slice(0, parsed.host.indexOf('.')))) {
    return null;
  }

  let pathname: string;

  try {
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    // A broken escape is not a path, and letting the throw escape would turn one
    // bad request into an unhandled rejection in the protocol handler.
    return null;
  }

  if (pathname === '' || pathname === '/') {
    return null;
  }

  if (pathname.includes('\0')) {
    return null;
  }

  return { id: parsed.host, path: pathname.replaceAll('\\', '/') };
}

/**
 * The real file the URL names, or `null` when it is outside the package, not a
 * regular file, or unreadable.
 *
 * Both the root and the target are resolved to their real paths, so a symlink
 * inside the package that points outside it is caught by the same containment
 * check as a `..` that decodes late.
 */
async function entryFile(
  directory: string,
  pathname: string,
): Promise<string | null> {
  try {
    const root = await realpath(directory);
    const target = await realpath(resolve(root, `.${pathname}`));

    if (target !== root && !target.startsWith(root + sep)) {
      return null;
    }

    const info = await stat(target);

    return info.isFile() ? target : null;
  } catch {
    return null;
  }
}

/** Bodiless: the renderer gets no map of what the package contains. */
function notFound(): Response {
  return new Response(null, { status: 404 });
}

/**
 * Answers one `plugin://` request.
 *
 * Kept apart from the Electron registration, like `answerAppRequest`, so the
 * status codes, types and policy can be asserted without starting the app.
 * `packages` holds only plugins whose host is ACTIVE; an id that is missing is
 * unknown or disabled, and both are 404s.
 */
export async function answerPluginRequest(
  url: string,
  packages: readonly PluginPackage[],
  options: PluginProtocolOptions,
): Promise<Response> {
  const request = parsePluginUrl(url);

  if (request === null) {
    return notFound();
  }

  const plugin = packages.find((candidate) => candidate.id === request.id);

  if (plugin === undefined) {
    return notFound();
  }

  const file = await entryFile(plugin.directory, request.path);

  if (file === null) {
    return notFound();
  }

  let body: Buffer;

  try {
    body = await readFile(file);
  } catch {
    return notFound();
  }

  return new Response(new Uint8Array(body), {
    status: 200,
    headers: {
      'Content-Type': contentTypeFor(file),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': pluginContentSecurityPolicy(options.devOrigin),
    },
  });
}
