/**
 * The plugin-facing interface: the TypeScript surface a plugin is written
 * against, plus the contract values both sides have to agree on.
 *
 * This is the v0 subset the media plugin needs: identity, the api it declared,
 * the public methods it registers, a host service (the file picker), and one
 * way to reach the plugin's own backend. Workers and storage arrive with the
 * host that can enforce them; declaring them earlier would let a plugin compile
 * against something nothing can honour.
 *
 * The package is Node-free on purpose: plugin code and the utility process
 * compile it, so the source may use globals (`TextEncoder`) and never `node:`.
 */

/** The api version this host and its plugin manifest speak. */
export const PLUGIN_API = 1;

/**
 * The most one result may carry, per the plugin contract (B §4).
 *
 * The backend protocol sizes its line bound from this value, so the two sides
 * cannot disagree about when a result is too large.
 */
export const MAX_PAYLOAD_BYTES = 1024 * 1024;

/**
 * The canonical plugin id: exactly two lowercase kebab segments joined by one
 * dot, for example `felyrics.media`.
 *
 * The first segment is also a directory name, and Windows reserves these device
 * names in every directory. The lookahead refuses them inside the expression
 * itself, so a caller that only has `.test()` cannot bypass the check. Only the
 * first segment is a directory name of its own; `media.con` is a valid id.
 */
export const PLUGIN_ID =
  /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\.)[a-z0-9]+(?:-[a-z0-9]+)*\.[a-z0-9]+(?:-[a-z0-9]+)*$/;

const encoder = new TextEncoder();

/**
 * Whether one value, as JSON, is larger than the payload bound. A value that
 * cannot be serialized is not a size problem; the write path refuses it later.
 */
export function exceedsPayload(value: unknown): boolean {
  try {
    return encoder.encode(JSON.stringify(value) ?? '').length > MAX_PAYLOAD_BYTES;
  } catch {
    return false;
  }
}

/** Whether `value` is a canonical plugin id. */
export function isPluginId(value: unknown): value is string {
  return typeof value === 'string' && PLUGIN_ID.test(value);
}

/** The JSON object every method receives. */
export type PluginParams = Readonly<Record<string, unknown>>;

/** A handler registered on the plugin's public table. */
export type PluginMethod = (params: PluginParams) => unknown | Promise<unknown>;

export interface BackendCallOptions {
  /** How long the host waits for this call, in integer milliseconds. */
  readonly timeoutMs?: number;
}

/** The plugin's only route to its own backend methods. */
export interface PluginBackend {
  call(
    name: string,
    params: PluginParams,
    options?: BackendCallOptions,
  ): Promise<unknown>;
}

/** What the host may pick for the plugin; the plugin never sees the dialog. */
export interface PickFileOptions {
  /** The file kinds the picker offers. `any` shows no filter. */
  readonly kind: 'audio' | 'video' | 'any';
}

/** Services the host runs on the plugin's behalf. */
export interface PluginHostServices {
  /** The chosen path, or `null` when the user cancelled. */
  pickFile(options: PickFileOptions): Promise<string | null>;
  /**
   * The plugin's own backend, when the host routes calls for it. The plugin
   * never gets to name a plugin id: the route is bound to the caller.
   */
  backend?: PluginBackend;
}

/** What `activate(ctx)` receives. */
export interface PluginContext {
  /** The derived id, for example `felyrics.media`. */
  readonly pluginId: string;
  /** The `felyrics.api` the manifest declared. */
  readonly api: number;
  /** Registers a public method under its short name. */
  method(name: string, handler: PluginMethod): void;
  /** Runs after the last request, newest first. */
  onDispose(handler: () => unknown | Promise<unknown>): void;
  /**
   * The plugin's own backend, or `undefined` for a plugin whose manifest
   * declares no backend face. The host never synthesizes a broken one: asking
   * for a route that cannot exist is a plugin bug, not a runtime error to
   * carry.
   */
  readonly backend?: PluginBackend;
  /** Host-owned work the plugin may ask for. */
  readonly host: PluginHostServices;
}
