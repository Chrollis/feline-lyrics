/**
 * The host side of the view bridge: one per mounted stage iframe.
 *
 * The plugin page cannot see `window.felyrics`; it asks for one public method
 * of its own plugin over the private port this file hands it. A mounted view
 * gets exactly one handshake: the first hello from the iframe is answered, and
 * every message after the init travels on the port.
 */

import type { IpcResult } from '../../preload/api.js';
import type {
  ViewActionPlan,
  ViewCapability,
  ViewNavigationRequest,
} from './view-actions.js';
// The bridge and the App shell share one capability list, so the value comes
// from the resolver's module and is re-exported for existing bridge tests.
// @ts-expect-error -- Node tests import this module directly, so the runtime
// specifier must name the .ts file.
import { VIEW_CAPABILITIES } from './view-actions.ts';

export const BRIDGE_VERSION = 1;
export const READY_TIMEOUT_MS = 5_000;
export const HELLO_TIMEOUT_MS = 5_000;
export const MAX_MESSAGE_BYTES = 1024 * 1024;

/** The view navigation capabilities this host enables, in init order. */
export { VIEW_CAPABILITIES };

/** The init envelope the iframe gets, with the one port it may use. */
export interface BridgeInit {
  readonly v: 1;
  readonly kind: 'init';
  readonly pluginId: string;
  readonly viewId: string;
  readonly token: string;
  readonly theme: {
    readonly mode: 'light';
    readonly tokens: Record<string, string>;
  };
  readonly capabilities: readonly string[];
}

/** A `plugin.call` request that survived validation. */
export interface ViewRequest {
  readonly id: number;
  readonly capability: 'plugin.call';
  readonly method: string;
  readonly params: Record<string, unknown>;
}

export interface BridgeError {
  readonly code: string;
  readonly message: string;
  readonly data?: unknown;
}

/** The host asks `window.felyrics.plugins.request` for this call. */
export interface PluginCall {
  readonly name: string;
  readonly params: Record<string, unknown>;
}

/** The window and timers the bridge uses; tests inject a fake here. */
export interface ViewBridgeEnvironment {
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent) => void,
  ): void;
  removeEventListener(
    type: 'message',
    listener: (event: MessageEvent) => void,
  ): void;
  setTimeout(handler: () => void, timeoutMs: number): number;
  clearTimeout(handle: number): void;
}

export interface ViewBridgeOptions {
  readonly iframe: HTMLIFrameElement;
  readonly pluginId: string;
  readonly viewId: string;
  /** Public method names of the plugin, read at request time. */
  readonly methods: () => readonly string[];
  readonly call: (request: PluginCall) => Promise<IpcResult<unknown>>;
  readonly onReady: () => void;
  readonly onError: (message: string) => void;
  /** Applies a `view.*` request to the shell and reports the outcome. */
  readonly navigate: (request: ViewNavigationRequest) => ViewActionPlan;
  /** Test seam; production leaves it unset and uses the renderer window. */
  readonly environment?: ViewBridgeEnvironment;
}

export interface ViewBridge {
  close(): void;
}

/** The origin a plugin package is served from. */
export function pluginOrigin(pluginId: string): string {
  return `plugin://${pluginId}`;
}

export function initEnvelope(
  pluginId: string,
  viewId: string,
  token: string,
): BridgeInit {
  return {
    v: 1,
    kind: 'init',
    pluginId,
    viewId,
    token,
    theme: { mode: 'light', tokens: {} },
    capabilities: ['plugin.call', ...VIEW_CAPABILITIES],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isHello(data: unknown): boolean {
  return isRecord(data) && data['v'] === 1 && data['kind'] === 'hello';
}

export function isReady(data: unknown, token: string): boolean {
  return (
    isRecord(data) &&
    data['v'] === 1 &&
    data['kind'] === 'ready' &&
    data['token'] === token
  );
}

/** The request id to answer, or null when the message is not a request. */
export function requestId(data: unknown): number | null {
  if (!isRecord(data) || data['v'] !== 1 || data['kind'] !== 'request') {
    return null;
  }

  const id = data['id'];

  return typeof id === 'number' && Number.isSafeInteger(id) && id >= 1
    ? id
    : null;
}

/** The whole `plugin.call` envelope, or null when any field is wrong. */
export function parseViewRequest(data: unknown): ViewRequest | null {
  if (!isRecord(data) || data['v'] !== 1 || data['kind'] !== 'request') {
    return null;
  }

  const id = data['id'];
  const capability = data['capability'];
  const method = data['method'];
  const params = data['params'];

  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) {
    return null;
  }

  if (capability !== 'plugin.call') {
    return null;
  }

  if (typeof method !== 'string' || method === '') {
    return null;
  }

  if (!isRecord(params)) {
    return null;
  }

  return { id, capability, method, params };
}

function isViewCapability(value: unknown): value is ViewCapability {
  return VIEW_CAPABILITIES.includes(value as ViewCapability);
}

/**
 * The whole `view.*` envelope, or null when any field is wrong. A view request
 * carries only `params.view`; the host resolves the short id.
 */
export function parseNavigationRequest(
  data: unknown,
): ViewNavigationRequest | null {
  if (!isRecord(data) || data['v'] !== 1 || data['kind'] !== 'request') {
    return null;
  }

  const id = data['id'];
  const capability = data['capability'];
  const params = data['params'];

  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) {
    return null;
  }

  if (!isViewCapability(capability)) {
    return null;
  }

  if ('method' in data) {
    return null;
  }

  if (!isRecord(params)) {
    return null;
  }

  const keys = Object.keys(params);

  if (keys.length !== 1 || keys[0] !== 'view') {
    return null;
  }

  const view = params['view'];

  if (typeof view !== 'string' || view === '') {
    return null;
  }

  return { capability, view };
}

/** Only `<plugin id>/<short>` names this plugin itself registered. */
export function isOwnPublicMethod(
  pluginId: string,
  method: string,
  methods: readonly string[],
): boolean {
  return methods.includes(`${pluginId}/${method}`);
}

/** The wire error for a view asking for a method its plugin does not publish. */
export function unknownMethodError(
  pluginId: string,
  method: string,
  methods: readonly string[],
): { readonly code: string; readonly message: string } | null {
  if (isOwnPublicMethod(pluginId, method, methods)) {
    return null;
  }

  return {
    code: 'protocol/unknown-method',
    message: `The plugin has no public method named ${method}.`,
  };
}

export function responseEnvelope(
  id: number,
  result: IpcResult<unknown>,
): unknown {
  if (result.ok) {
    return { v: 1, kind: 'response', id, ok: true, result: result.value };
  }

  const error: BridgeError = { code: result.code, message: result.message };

  return {
    v: 1,
    kind: 'response',
    id,
    ok: false,
    error: result.data === undefined ? error : { ...error, data: result.data },
  };
}

function exceedsLimit(data: unknown): boolean {
  try {
    const text = JSON.stringify(data);

    return (
      text !== undefined &&
      new TextEncoder().encode(text).length > MAX_MESSAGE_BYTES
    );
  } catch {
    return true;
  }
}

function rendererEnvironment(): ViewBridgeEnvironment {
  return {
    addEventListener: (type, listener) => {
      window.addEventListener(type, listener);
    },
    removeEventListener: (type, listener) => {
      window.removeEventListener(type, listener);
    },
    setTimeout: (handler, timeoutMs) => window.setTimeout(handler, timeoutMs),
    clearTimeout: (handle) => {
      window.clearTimeout(handle);
    },
  };
}

/**
 * Starts listening for the iframe's hello. The returned bridge must be closed
 * when the pane unmounts or the plugin is disabled; closing drops the port and
 * any call still in flight.
 */
export function createViewBridge(options: ViewBridgeOptions): ViewBridge {
  const { iframe, pluginId, viewId } = options;
  const environment = options.environment ?? rendererEnvironment();
  const origin = pluginOrigin(pluginId);
  const token = crypto.randomUUID();
  const inflight = new Set<number>();

  let port: MessagePort | null = null;
  let ready = false;
  let helloReceived = false;
  let closed = false;
  let timer: number | null = null;

  function clearTimer(): void {
    if (timer !== null) {
      environment.clearTimeout(timer);
      timer = null;
    }
  }

  function armTimer(handler: () => void, timeoutMs: number): void {
    clearTimer();
    timer = environment.setTimeout(handler, timeoutMs);
  }

  function send(envelope: unknown): void {
    if (closed || port === null || exceedsLimit(envelope)) {
      return;
    }

    port.postMessage(envelope);
  }

  function sendError(
    id: number,
    code: string,
    message: string,
    data?: unknown,
  ): void {
    const error: BridgeError =
      data === undefined ? { code, message } : { code, message, data };

    send({ v: 1, kind: 'response', id, ok: false, error });
  }

  function close(): void {
    if (closed) {
      return;
    }

    closed = true;
    clearTimer();
    environment.removeEventListener('message', onWindowMessage);

    if (port !== null) {
      port.onmessage = null;
      port.close();
      port = null;
    }

    inflight.clear();
  }

  function fail(message: string): void {
    close();
    options.onError(message);
  }

  async function dispatch(id: number, request: ViewRequest): Promise<void> {
    let result: IpcResult<unknown>;

    try {
      result = await options.call({
        name: `${pluginId}/${request.method}`,
        params: request.params,
      });
    } catch (error) {
      result = {
        ok: false,
        code: 'core/internal',
        message:
          error instanceof Error ? error.message : 'The plugin call failed.',
      };
    }

    const envelope = responseEnvelope(id, result);

    // The request direction already answers protocol/oversize; the result
    // direction must not go silent, or the plugin waits for a reply forever.
    if (exceedsLimit(envelope)) {
      sendError(
        id,
        'protocol/oversize',
        'The result is larger than one mebibyte.',
      );
      inflight.delete(id);
      return;
    }

    inflight.delete(id);
    send(envelope);
  }

  function onPortMessage(event: MessageEvent): void {
    if (closed) {
      return;
    }

    if (!ready) {
      if (isReady(event.data, token)) {
        ready = true;
        clearTimer();
        options.onReady();
        return;
      }

      fail('The plugin view sent an unexpected handshake reply.');
      return;
    }

    const id = requestId(event.data);

    if (id === null) {
      return;
    }

    if (inflight.has(id)) {
      sendError(
        id,
        'protocol/bad-request',
        'The request id is already in use.',
      );
      return;
    }

    if (exceedsLimit(event.data)) {
      sendError(
        id,
        'protocol/oversize',
        'The request is larger than one mebibyte.',
      );
      return;
    }

    const navigation = parseNavigationRequest(event.data);

    if (navigation !== null) {
      let plan: ViewActionPlan;

      try {
        plan = options.navigate(navigation);
      } catch (error) {
        sendError(
          id,
          'core/internal',
          error instanceof Error ? error.message : 'The view action failed.',
        );
        return;
      }

      if (!plan.ok) {
        sendError(id, plan.code, plan.message, plan.data);
        return;
      }

      // Answer first: a self-close tears the frame down right after this line.
      send({ v: 1, kind: 'response', id, ok: true, result: plan.result });

      if (plan.action === 'close' && plan.view.id === viewId) {
        close();
      }

      return;
    }

    const request = parseViewRequest(event.data);

    if (request === null) {
      sendError(id, 'protocol/bad-request', 'The request envelope is invalid.');
      return;
    }

    const unknownMethod = unknownMethodError(
      pluginId,
      request.method,
      options.methods(),
    );

    if (unknownMethod !== null) {
      sendError(id, unknownMethod.code, unknownMethod.message);
      return;
    }

    inflight.add(id);
    void dispatch(id, request);
  }

  function onWindowMessage(event: MessageEvent): void {
    if (closed || port !== null) {
      return;
    }

    if (event.source !== iframe.contentWindow) {
      return;
    }

    if (event.origin !== origin) {
      return;
    }

    if (!isHello(event.data)) {
      return;
    }

    environment.removeEventListener('message', onWindowMessage);
    helloReceived = true;
    clearTimer();

    const channel = new MessageChannel();

    port = channel.port1;
    port.onmessage = onPortMessage;
    port.start();

    iframe.contentWindow?.postMessage(
      initEnvelope(pluginId, viewId, token),
      origin,
      [channel.port2],
    );

    armTimer(() => {
      if (!ready) {
        fail('The plugin view did not become ready in time.');
      }
    }, READY_TIMEOUT_MS);
  }

  environment.addEventListener('message', onWindowMessage);
  armTimer(() => {
    if (!helloReceived) {
      fail('The plugin view did not send hello in time.');
    }
  }, HELLO_TIMEOUT_MS);

  return { close };
}
