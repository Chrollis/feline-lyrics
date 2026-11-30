'use strict';

// Manual fixture: verify Electron custom-scheme / iframe-origin / CSP behaviour.
// Not part of the product build or npm test; no production files are touched.

const { app, BrowserWindow, protocol, net } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');

const SPIKE_ROOT = __dirname;
const RESULTS_PATH = path.join(SPIKE_ROOT, 'result.json');
const LOG_PATH = path.join(SPIKE_ROOT, 'run.log');
const OUTSIDE_DIR = path.join(SPIKE_ROOT, 'outside');
const OUTSIDE_FILE = path.join(OUTSIDE_DIR, 'outside.txt');

const APP_ROOT = path.join(SPIKE_ROOT, 'packages', 'app');
const SPIKE_ROOT_PKG = path.join(SPIKE_ROOT, 'packages', 'spike');
const SPIKE2_ROOT_PKG = path.join(SPIKE_ROOT, 'packages', 'spike2');

const APP_CSP = "default-src 'self'; script-src 'self'; frame-src plugin:; frame-ancestors 'none'";
const PLUGIN_CSP_STRICT =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; frame-ancestors app://bundle";
const PLUGIN_CSP_DEV =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; frame-ancestors app://bundle http://127.0.0.1:*";

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
};

const PRIVILEGES = Object.freeze({
  standard: true,
  secure: true,
  supportFetchAPI: true,
  corsEnabled: true,
  stream: true,
});

// Every check this harness can report, pre-seeded so result.json always maps
// every check to a status even when the run stops early.
const CHECK_NAMES = [
  'scheme.register_privileges',
  'app.page_loaded',
  'csp.app_frame_src_plugin_iframe',
  'csp.ancestor_app_parent_strict',
  'iframe.hello_origin',
  'iframe.messageport_ready',
  'iframe.location_origin',
  'iframe.localstorage_set_get',
  'iframe.parent_document_throws',
  'iframe.top_is_not_window',
  'origin_isolation.spike2_localstorage',
  'csp.ancestor_http_strict_blocked',
  'csp.ancestor_http_dev_allowed',
  'sandbox.top_navigation_blocked',
  'path.normal_file_200',
  'path.wasm_mime',
  'path.traversal_blocked',
  'path.symlink_escape_blocked',
  'wasm.instantiate_in_plugin',
  'wasm.negative_control_app_csp',
  'csp.headers_emitted',
  'harness.completed',
];

const CHECKS = {};
for (const name of CHECK_NAMES) {
  CHECKS[name] = { status: 'blocked', detail: 'not reached (harness stopped early)' };
}

const EVENTS = [];
const EVIDENCE = {
  console: {},
  windows: {},
  symlink: null,
  pathResponses: {},
};

let finalized = false;
const liveWindows = [];

function log(line) {
  const entry = new Date().toISOString() + ' ' + line;
  EVENTS.push(entry);
  try {
    process.stdout.write(entry + '\n');
  } catch {
    // stdout is best-effort on Windows GUI binaries; result.json and run.log are authoritative.
  }
}

function setCheck(name, status, detail) {
  CHECKS[name] = { status, detail };
  log('CHECK ' + name + ' -> ' + status + ' ' + JSON.stringify(detail === undefined ? null : detail).slice(0, 1500));
}

// ---------------------------------------------------------------------------
// Privileged scheme registration must happen before app ready.
// ---------------------------------------------------------------------------

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { ...PRIVILEGES } },
  { scheme: 'plugin', privileges: { ...PRIVILEGES } },
]);

app.disableHardwareAcceleration();

const USER_DATA = path.join(os.tmpdir(), 'feline-lyrics-plugin-scheme-spike');
try {
  fs.rmSync(USER_DATA, { recursive: true, force: true });
} catch (e) {
  log('userData cleanup failed: ' + e.message);
}
fs.mkdirSync(USER_DATA, { recursive: true });
app.setPath('userData', USER_DATA);
try {
  app.setPath('sessionData', USER_DATA);
} catch (e) {
  log('sessionData path override failed: ' + e.message);
}

// ---------------------------------------------------------------------------
// Custom-scheme file server with explicit CSP headers and path containment.
// ---------------------------------------------------------------------------

function packageRootFor(schemeName, host) {
  if (schemeName === 'app' && host === 'bundle') return APP_ROOT;
  if (schemeName === 'plugin' && host === 'spike') return SPIKE_ROOT_PKG;
  if (schemeName === 'plugin' && host === 'spike2') return SPIKE2_ROOT_PKG;
  return null;
}

function isWithin(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function notFound(message) {
  return new Response('not found: ' + message, {
    status: 404,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    },
  });
}

function cspFor(schemeName, pathname) {
  if (schemeName === 'app') return APP_CSP;
  if (pathname === '/index-dev.html') return PLUGIN_CSP_DEV;
  return PLUGIN_CSP_STRICT;
}

function resolveServedFile(schemeName, host, rawPath) {
  const root = packageRootFor(schemeName, host);
  if (!root) return { error: 'unknown host ' + host + ' for scheme ' + schemeName };

  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return { error: 'malformed percent-encoding' };
  }
  if (decoded.indexOf('\u0000') !== -1) return { error: 'NUL byte in path' };

  const segments = decoded.split(/[\\/]+/).filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      return { error: 'dot segment rejected: ' + JSON.stringify(segment) };
    }
  }

  let rootReal;
  try {
    rootReal = fs.realpathSync.native(root);
  } catch (e) {
    return { error: 'package root unavailable: ' + e.code };
  }

  const lexical = path.resolve(rootReal, ...segments);
  if (!isWithin(rootReal, lexical)) return { error: 'lexical escape from package root' };

  let targetReal;
  try {
    targetReal = fs.realpathSync.native(lexical);
  } catch (e) {
    return { error: 'not found (' + e.code + ')' };
  }
  if (!isWithin(rootReal, targetReal)) {
    return { error: 'symlink escape to ' + targetReal };
  }

  let stat;
  try {
    stat = fs.statSync(targetReal);
  } catch {
    return { error: 'stat failed' };
  }
  if (!stat.isFile()) return { error: 'not a regular file' };

  return { file: targetReal };
}

function installProtocol(schemeName) {
  protocol.handle(schemeName, async (request) => {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return notFound('unparseable URL');
    }
    const resolved = resolveServedFile(schemeName, url.hostname, url.pathname);
    if (resolved.error) {
      log('SERVE ' + request.url + ' -> 404 (' + resolved.error + ')');
      return notFound(resolved.error);
    }
    const extension = path.extname(resolved.file).toLowerCase();
    const mime = MIME[extension] || 'application/octet-stream';
    const headers = {
      'content-type': mime,
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    };
    if (mime.indexOf('text/html') === 0) {
      headers['content-security-policy'] = cspFor(schemeName, url.pathname);
    }
    let body;
    try {
      body = fs.readFileSync(resolved.file);
    } catch (e) {
      log('SERVE ' + request.url + ' -> 404 (read failed: ' + e.code + ')');
      return notFound('read failed');
    }
    log('SERVE ' + request.url + ' -> 200 ' + mime);
    return new Response(body, { status: 200, headers });
  });
}

// ---------------------------------------------------------------------------
// Main-process HTTP requests against the custom schemes (path containment).
// ---------------------------------------------------------------------------

async function fetchStatus(url) {
  try {
    const response = await net.fetch(url, { cache: 'no-store' });
    const body = await response.text();
    const headers = {};
    response.headers.forEach((value, key) => {
      headers[key] = value;
    });
    return {
      url,
      ok: true,
      status: response.status,
      headers,
      contentType: headers['content-type'] || null,
      nosniff: headers['x-content-type-options'] || null,
      bodyPreview: body.slice(0, 80),
    };
  } catch (e) {
    return { url, ok: false, error: (e && e.name) + ': ' + (e && e.message) };
  }
}

function prepareSymlink() {
  const linkPath = path.join(SPIKE_ROOT_PKG, 'escape-link.txt');
  try {
    fs.rmSync(linkPath, { force: true });
  } catch {
    // ignore: link may not exist
  }
  try {
    fs.symlinkSync(OUTSIDE_FILE, linkPath, 'file');
    return { created: true, linkPath, target: OUTSIDE_FILE };
  } catch (e) {
    return { created: false, linkPath, target: OUTSIDE_FILE, error: e.code + ': ' + e.message };
  }
}

// ---------------------------------------------------------------------------
// BrowserWindow helpers and result polling.
// ---------------------------------------------------------------------------

function attachWindowLogging(label, win) {
  const messages = [];
  EVIDENCE.console[label] = messages;
  win.webContents.on('console-message', (...args) => {
    let entry;
    if (args.length >= 2 && args[1] && typeof args[1] === 'object') {
      const d = args[1];
      entry = { level: d.level, message: d.message, sourceId: d.sourceId, line: d.lineNumber };
    } else {
      entry = { level: args[1], message: args[2], line: args[3], sourceId: args[4] };
    }
    messages.push(entry);
    log('CONSOLE[' + label + '] ' + JSON.stringify(entry).slice(0, 1200));
  });
  win.webContents.on('did-navigate', (_event, url) => {
    log('NAVIGATE[' + label + '] ' + url);
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    log('GONE[' + label + '] ' + JSON.stringify(details));
    messages.push({ level: 'gone', message: JSON.stringify(details) });
  });
  return messages;
}

function createWindow(label, url) {
  const win = new BrowserWindow({
    show: false,
    width: 1000,
    height: 800,
    webPreferences: {
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  liveWindows.push(win);
  attachWindowLogging(label, win);

  const loadInfo = { label, url, loadOk: false, loadError: null, finishedUrl: null };
  const loaded = new Promise((resolve) => {
    let settled = false;
    const done = (ok, error) => {
      if (settled) return;
      settled = true;
      loadInfo.loadOk = ok;
      loadInfo.loadError = error || null;
      resolve();
    };
    win.webContents.once('did-finish-load', () => done(true));
    win.webContents.once('did-fail-load', (_event, code, description, validatedURL, isMainFrame) => {
      if (isMainFrame) done(false, code + ' ' + description + ' ' + validatedURL);
    });
    setTimeout(() => done(false, 'did-finish-load timeout'), 15000);
  });

  win.loadURL(url).catch((e) => {
    loadInfo.loadError = (e && e.message) || String(e);
  });

  return loaded.then(() => {
    loadInfo.finishedUrl = win.webContents.getURL();
    EVIDENCE.windows[label] = { ...loadInfo };
    return { win, loadInfo };
  });
}

async function pollResults(win, timeoutMs) {
  const startedAt = Date.now();
  let snapshot = null;
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const current = await win.webContents.executeJavaScript('window.__SPIKE_RESULTS__ || null', true);
      if (current) {
        snapshot = current;
        if (current.done === true) break;
      }
    } catch {
      // Page may be navigating; retry until the deadline.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  try {
    const finalSnapshot = await win.webContents.executeJavaScript('window.__SPIKE_RESULTS__ || null', true);
    if (finalSnapshot) snapshot = finalSnapshot;
  } catch {
    // keep last snapshot
  }
  return { results: snapshot, waitedMs: Date.now() - startedAt };
}

function consoleRefusals(label) {
  const messages = EVIDENCE.console[label] || [];
  return messages
    .filter((entry) => /frame-ancestors|refused to frame|violates the following content security policy/i.test(entry.message || ''))
    .map((entry) => entry.message);
}

// ---------------------------------------------------------------------------
// HTTP parent pages used only for the frame-ancestors combination tests.
// ---------------------------------------------------------------------------

function httpParentHtml(frameSrc, variant) {
  return [
    '<!doctype html><html><head><meta charset="utf-8"><title>http parent ' + variant + '</title></head><body>',
    '<h1>http parent ' + variant + '</h1>',
    '<iframe id="plugin-frame" src="' + frameSrc + '"></iframe>',
    '<script>',
    'window.__SPIKE_RESULTS__ = { variant: ' + JSON.stringify(variant) + ', frameSrc: ' + JSON.stringify(frameSrc) + ', hello: null, messages: [], done: false };',
    'window.addEventListener("message", function (event) {',
    '  var m = event.data || {};',
    '  if (m.type === "hello") { window.__SPIKE_RESULTS__.hello = { origin: event.origin, checks: m.checks || null }; }',
    '  else { window.__SPIKE_RESULTS__.messages.push({ origin: event.origin, type: m.type }); }',
    '});',
    'setTimeout(function () { window.__SPIKE_RESULTS__.done = true; }, 2500);',
    '</script>',
    '</body></html>',
  ].join('\n');
}

function startHttpServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((request, response) => {
      let url;
      try {
        url = new URL(request.url, 'http://127.0.0.1');
      } catch {
        response.writeHead(400);
        response.end('bad request');
        return;
      }
      let html = null;
      if (url.pathname === '/strict-parent.html') html = httpParentHtml('plugin://spike/index.html', 'strict');
      else if (url.pathname === '/dev-parent.html') html = httpParentHtml('plugin://spike/index-dev.html', 'dev');
      if (html === null) {
        response.writeHead(404, { 'content-type': 'text/plain' });
        response.end('not found');
        return;
      }
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      response.end(html);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

// ---------------------------------------------------------------------------
// The run.
// ---------------------------------------------------------------------------

async function pathChecks() {
  const normal = await fetchStatus('plugin://spike/normal.txt');
  EVIDENCE.pathResponses.normal = normal;
  const normalPass =
    normal.ok === true &&
    normal.status === 200 &&
    /^text\/plain/.test(String(normal.contentType)) &&
    normal.nosniff === 'nosniff';
  setCheck('path.normal_file_200', normalPass ? 'pass' : 'fail', {
    expected: { status: 200, contentType: 'text/plain', nosniff: 'nosniff' },
    observed: normal,
  });

  const wasm = await fetchStatus('plugin://spike/tiny.wasm');
  EVIDENCE.pathResponses.wasm = wasm;
  const wasmPass = wasm.ok === true && wasm.status === 200 && wasm.contentType === 'application/wasm';
  setCheck('path.wasm_mime', wasmPass ? 'pass' : 'fail', {
    expected: { status: 200, contentType: 'application/wasm' },
    observed: wasm,
  });

  const traversalUrls = [
    'plugin://spike/../outside.txt',
    'plugin://spike/..%2Foutside.txt',
    'plugin://spike/%2e%2e/outside.txt',
    'plugin://spike/..%5Coutside.txt',
    'plugin://spike/sub/../../outside.txt',
  ];
  const traversal = [];
  let traversalPass = true;
  for (const target of traversalUrls) {
    const result = await fetchStatus(target);
    result.expectedStatus = 404;
    traversal.push(result);
    if (result.ok !== true || result.status !== 404) traversalPass = false;
  }
  EVIDENCE.pathResponses.traversal = traversal;
  setCheck('path.traversal_blocked', traversalPass ? 'pass' : 'fail', {
    expected: 'every traversal URL answers 404',
    outsideFileExists: fs.existsSync(OUTSIDE_FILE),
    attempts: traversal,
    note: 'literal dot segments are normalized by the URL parser before the handler; encoded variants reach the handler and must be rejected',
  });

  const symlink = EVIDENCE.symlink;
  if (!symlink || symlink.created !== true) {
    setCheck('path.symlink_escape_blocked', 'blocked', {
      expected: '404 for a symlink resolving outside the package root',
      reason: 'symlink creation was not permitted on this machine',
      symlink,
    });
  } else {
    const escape = await fetchStatus('plugin://spike/escape-link.txt');
    EVIDENCE.pathResponses.symlinkEscape = escape;
    const symlinkPass = escape.ok === true && escape.status === 404;
    setCheck('path.symlink_escape_blocked', symlinkPass ? 'pass' : 'fail', {
      expected: { status: 404 },
      observed: escape,
      symlink,
    });
  }
}

async function headerChecks() {
  const appDoc = await fetchStatus('app://bundle/index.html');
  const pluginStrict = await fetchStatus('plugin://spike/index.html');
  const pluginDev = await fetchStatus('plugin://spike/index-dev.html');
  const appHeader = appDoc.ok ? appDoc.headers['content-security-policy'] || null : null;
  const strictHeader = pluginStrict.ok ? pluginStrict.headers['content-security-policy'] || null : null;
  const devHeader = pluginDev.ok ? pluginDev.headers['content-security-policy'] || null : null;
  const matches = {
    app: appHeader === APP_CSP,
    pluginStrict: strictHeader === PLUGIN_CSP_STRICT,
    pluginDev: devHeader === PLUGIN_CSP_DEV,
  };
  EVIDENCE.pathResponses.headers = { appDoc, pluginStrict, pluginDev };
  const anyError = !appDoc.ok || !pluginStrict.ok || !pluginDev.ok;
  if (anyError) {
    setCheck('csp.headers_emitted', 'blocked', {
      reason: 'main-process fetch of the custom schemes failed',
      appDoc,
      pluginStrict,
      pluginDev,
    });
    return;
  }
  const pass = matches.app && matches.pluginStrict && matches.pluginDev;
  setCheck('csp.headers_emitted', pass ? 'pass' : 'fail', {
    expected: { app: APP_CSP, pluginStrict: PLUGIN_CSP_STRICT, pluginDev: PLUGIN_CSP_DEV },
    observed: { app: appHeader, pluginStrict: strictHeader, pluginDev: devHeader },
    matches,
  });
}

function applyAppChecks(appRun) {
  const results = appRun.results || {};
  const loadInfo = appRun.loadInfo || {};
  EVIDENCE.windows.appRun = loadInfo;

  const helloChecks = (results.hello && results.hello.checks) || {};
  const portReady = results.portReady || null;

  setCheck('app.page_loaded', loadInfo.loadOk === true ? 'pass' : 'fail', loadInfo);

  const pluginIframePass = results.pluginFrameLoaded === true && results.hello !== null;
  setCheck('csp.app_frame_src_plugin_iframe', pluginIframePass ? 'pass' : 'fail', {
    appCsp: APP_CSP,
    frameLoaded: results.pluginFrameLoaded === true,
    helloReceived: results.hello !== null,
    console: consoleRefusals('app'),
  });

  const helloPass = results.hello !== null && results.hello.match === true && results.hello.origin === 'plugin://spike';
  setCheck('iframe.hello_origin', helloPass ? 'pass' : 'fail', {
    expected: 'plugin://spike',
    observed: results.hello ? { origin: results.hello.origin, match: results.hello.match } : null,
  });

  setCheck('csp.ancestor_app_parent_strict', results.hello !== null ? 'pass' : 'fail', {
    ancestor: 'app://bundle',
    pluginHeader: PLUGIN_CSP_STRICT,
    helloDelivered: results.hello !== null,
    helloOrigin: results.hello ? results.hello.origin : null,
    refusalMessages: consoleRefusals('app'),
  });

  const portPass =
    portReady !== null &&
    portReady.type === 'ready' &&
    portReady.tokenMatches === true &&
    portReady.initOriginMatchesApp === true;
  setCheck('iframe.messageport_ready', portPass ? 'pass' : 'fail', {
    expected: 'hello -> init with random token and transferred MessagePort -> ready on the port with the same token',
    initSent: results.initSent || null,
    observed: portReady,
  });

  const originValue = helloChecks.locationOrigin ? helloChecks.locationOrigin.value : null;
  setCheck('iframe.location_origin', originValue === 'plugin://spike' ? 'pass' : 'fail', {
    expected: 'plugin://spike',
    observed: helloChecks.locationOrigin || null,
  });

  const localStoragePass = helloChecks.localStorage && helloChecks.localStorage.setGet === true;
  setCheck('iframe.localstorage_set_get', localStoragePass ? 'pass' : 'fail', {
    expected: 'setItem then getItem returns the same value on plugin://spike',
    observed: helloChecks.localStorage || null,
  });

  const parentDoc = helloChecks.parentDocument || {};
  const parentDocPass = parentDoc.threw === true && parentDoc.name === 'SecurityError';
  setCheck('iframe.parent_document_throws', parentDocPass ? 'pass' : 'fail', {
    expected: 'accessing parent.document from plugin://spike throws SecurityError',
    observed: parentDoc,
  });

  const top = helloChecks.top || {};
  setCheck('iframe.top_is_not_window', top.topIsNotSelf === true ? 'pass' : 'fail', {
    expected: { topIsNotSelf: true, topIsParent: true },
    observed: top,
  });

  const spike2 = results.spike2 || null;
  const isolationPass =
    spike2 !== null &&
    spike2.originOk === true &&
    spike2.value === null &&
    localStoragePass === true;
  setCheck('origin_isolation.spike2_localstorage', isolationPass ? 'pass' : 'fail', {
    expected: 'plugin://spike2 reads null for the key written by plugin://spike',
    spikeKeyWritten: helloChecks.localStorage ? helloChecks.localStorage.readBack || null : null,
    observed: spike2,
  });

  const negativeControl = results.wasmNegativeControl || null;
  setCheck(
    'wasm.negative_control_app_csp',
    negativeControl && negativeControl.blocked === true ? 'pass' : 'fail',
    {
      expected: 'app://bundle CSP (script-src self, no wasm-unsafe-eval) refuses WebAssembly compile',
      observed: negativeControl,
      note: results.wasmNegativeControl === undefined ? 'app page did not report a control result' : undefined,
    },
  );

  const details = results.details || null;
  const wasmDetails = details ? details.wasm : null;
  const wasmPass =
    wasmDetails !== null &&
    wasmDetails !== undefined &&
    ((wasmDetails.streaming && wasmDetails.streaming.ok === true) ||
      (wasmDetails.fallback && wasmDetails.fallback.ok === true));
  setCheck('wasm.instantiate_in_plugin', wasmPass ? 'pass' : 'fail', {
    expected: 'WebAssembly.instantiate under script-src self + wasm-unsafe-eval gives add(2,3) === 5',
    observed: wasmDetails,
    rendererFetch: details ? details.normal : null,
    rendererTraversal: details ? details.traversalFromRenderer : null,
  });
}

function applyHttpChecks(strictRun, devRun, port) {
  const strict = strictRun.results || {};
  const dev = devRun.results || {};
  const strictRefusals = consoleRefusals('http-strict');

  const strictBlocked = strict.hello === null && strictRefusals.length > 0;
  setCheck('csp.ancestor_http_strict_blocked', strictBlocked ? 'pass' : 'fail', {
    expected: 'strict frame-ancestors app://bundle blocks an http://127.0.0.1 parent',
    ancestor: 'http://127.0.0.1:' + port,
    pluginHeader: PLUGIN_CSP_STRICT,
    helloDelivered: strict.hello !== null,
    refusalMessages: strictRefusals,
    console: EVIDENCE.console['http-strict'] || [],
  });

  const devOk = dev.hello !== null && dev.hello.origin === 'plugin://spike';
  setCheck('csp.ancestor_http_dev_allowed', devOk ? 'pass' : 'fail', {
    expected: 'dev frame-ancestors (app://bundle + http://127.0.0.1:*) allows an http://127.0.0.1 parent',
    ancestor: 'http://127.0.0.1:' + port,
    pluginHeader: PLUGIN_CSP_DEV,
    helloDelivered: dev.hello !== null,
    hello: dev.hello || null,
    console: consoleRefusals('http-dev'),
  });
}

function applyTopnavChecks(topnavRun, controlRun) {
  const results = topnavRun.results || {};
  const finalUrl = topnavRun.finalUrl || '';
  const navigated = finalUrl.indexOf('navigated.html') !== -1;
  const attempt = results.attempt || null;
  const pass = navigated === false && finalUrl.indexOf('topnav.html') !== -1;
  setCheck('sandbox.top_navigation_blocked', pass ? 'pass' : 'fail', {
    expected: 'sandboxed iframe (allow-scripts allow-same-origin, no allow-top-navigation) cannot navigate the top window',
    sandboxAttribute: 'allow-scripts allow-same-origin',
    attemptRaisedOrBlocked: attempt,
    topLocationBefore: results.topLocation || null,
    topLocationAfter: results.topLocationAfter || null,
    finalTopUrl: finalUrl,
    navigated,
    unsandboxedControl: controlRun
      ? {
          finalTopUrl: controlRun.finalUrl || null,
          navigated: (controlRun.finalUrl || '').indexOf('navigated.html') !== -1,
          attemptRaisedOrBlocked: (controlRun.results && controlRun.results.attempt) || null,
        }
      : null,
  });
}

function finalize(runStatus) {
  if (finalized) return;
  finalized = true;
  setCheck('harness.completed', runStatus === 'finished' ? 'pass' : 'fail', {
    runStatus,
    finishedAt: new Date().toISOString(),
  });
  const payload = {
    spike: 'plugin-scheme',
    generatedAt: new Date().toISOString(),
    runStatus,
    electronVersion: process.versions.electron,
    chromeVersion: process.versions.chrome,
    nodeVersion: process.versions.node,
    platform: process.platform + ' ' + process.arch,
    userData: USER_DATA,
    privileges: PRIVILEGES,
    csp: { app: APP_CSP, pluginStrict: PLUGIN_CSP_STRICT, pluginDev: PLUGIN_CSP_DEV },
    checks: CHECKS,
    evidence: EVIDENCE,
  };
  try {
    fs.writeFileSync(RESULTS_PATH, JSON.stringify(payload, null, 2), 'utf8');
  } catch (e) {
    log('RESULT WRITE FAILED: ' + e.message);
  }
  try {
    fs.writeFileSync(LOG_PATH, EVENTS.join('\n') + '\n', 'utf8');
  } catch (e) {
    log('LOG WRITE FAILED: ' + e.message);
  }
  log('FINALIZED ' + runStatus);
  for (const win of liveWindows) {
    try {
      if (!win.isDestroyed()) win.destroy();
    } catch {
      // ignore
    }
  }
  setTimeout(() => app.exit(runStatus === 'finished' ? 0 : 1), 100);
}

async function runAll() {
  EVIDENCE.symlink = prepareSymlink();
  log('SYMLINK ' + JSON.stringify(EVIDENCE.symlink));

  await pathChecks();
  await headerChecks();

  // (a) app://bundle parent with the strict app CSP and the strict plugin header.
  const appRun = await createWindow('app', 'app://bundle/index.html');
  const appPoll = await pollResults(appRun.win, 12000);
  EVIDENCE.appResults = appPoll.results;
  log('APP RESULTS ' + JSON.stringify(appPoll.results).slice(0, 4000));
  applyAppChecks({ loadInfo: appRun.loadInfo, results: appPoll.results });

  // (b)/(c) HTTP parents, same strict header vs dev header.
  const server = await startHttpServer();
  const port = server.address().port;
  EVIDENCE.httpPort = port;
  log('HTTP PORT ' + port);

  const strictRun = await createWindow('http-strict', 'http://127.0.0.1:' + port + '/strict-parent.html');
  const strictPoll = await pollResults(strictRun.win, 6000);
  EVIDENCE.httpStrictResults = strictPoll.results;

  const devRun = await createWindow('http-dev', 'http://127.0.0.1:' + port + '/dev-parent.html');
  const devPoll = await pollResults(devRun.win, 6000);
  EVIDENCE.httpDevResults = devPoll.results;

  applyHttpChecks(
    { results: strictPoll.results },
    { results: devPoll.results },
    port,
  );

  // Isolated throwaway windows for the top-navigation sandbox test.
  const topnavRun = await createWindow('topnav-sandboxed', 'app://bundle/topnav.html?sandbox=1');
  const topnavPoll = await pollResults(topnavRun.win, 4000);
  topnavRun.finalUrl = topnavRun.win.webContents.getURL();
  EVIDENCE.topnavSandboxed = { results: topnavPoll.results, finalUrl: topnavRun.finalUrl };

  const controlRun = await createWindow('topnav-control', 'app://bundle/topnav.html?sandbox=0');
  const controlPoll = await pollResults(controlRun.win, 4000);
  controlRun.finalUrl = controlRun.win.webContents.getURL();
  EVIDENCE.topnavControl = { results: controlPoll.results, finalUrl: controlRun.finalUrl };

  applyTopnavChecks(
    { results: topnavPoll.results, finalUrl: topnavRun.finalUrl },
    { results: controlPoll.results, finalUrl: controlRun.finalUrl },
  );

  setCheck('scheme.register_privileges', appRun.loadInfo.loadOk === true && EVIDENCE.appResults && EVIDENCE.appResults.hello !== null ? 'pass' : 'fail', {
    privileges: PRIVILEGES,
    registeredBeforeReady: true,
    appUrl: 'app://bundle/index.html',
    pluginUrl: 'plugin://spike/index.html',
    appPageLoaded: appRun.loadInfo.loadOk === true,
    pluginHello: EVIDENCE.appResults ? EVIDENCE.appResults.hello !== null : false,
  });

  server.close();
}

process.on('uncaughtException', (error) => {
  log('UNCAUGHT ' + (error && error.stack ? error.stack : String(error)));
  finalize('uncaught-exception');
});
process.on('unhandledRejection', (reason) => {
  log('UNHANDLED REJECTION ' + (reason && reason.stack ? reason.stack : String(reason)));
});

app.on('window-all-closed', () => {
  // Keep the harness alive until finalize() writes the result.
});

app.whenReady().then(async () => {
  installProtocol('app');
  installProtocol('plugin');
  const hardTimeout = setTimeout(() => {
    log('HARD TIMEOUT');
    finalize('timeout');
  }, 45000);
  try {
    log('READY electron=' + process.versions.electron + ' chrome=' + process.versions.chrome);
    await runAll();
    clearTimeout(hardTimeout);
    finalize('finished');
  } catch (error) {
    clearTimeout(hardTimeout);
    log('RUN FAILED ' + (error && error.stack ? error.stack : String(error)));
    EVIDENCE.runError = { name: error && error.name, message: error && error.message, stack: error && error.stack };
    finalize('run-failed');
  }
});
