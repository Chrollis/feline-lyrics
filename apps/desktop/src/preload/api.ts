/**
 * The bridge's contract, in one place.
 *
 * Preload builds this object, the main process answers it and the renderer calls
 * it. Electron gives no static link between those three, so a hand-copied shape
 * on either side can drift silently -- a renamed method still type-checks and
 * only fails at runtime as "is not a function". Both sides import this file, so
 * the compiler sees one shape.
 *
 * Plugin answers are `unknown` on purpose: the host routes JSON and cannot know
 * a plugin's method types.
 */

import type { PluginState } from '@felyrics/plugin-lifecycle';

/** What a handler returns. A rejection would reach the renderer as a plain string. */
export type IpcResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      /** Context the error carried, e.g. the code a plugin error was replaced with. */
      readonly data?: unknown;
    };

/**
 * One stage view a plugin declares. `id` is already `<plugin id>/<short>`, like
 * a public method name, so the renderer never assembles one; `entry` stays
 * package-relative.
 */
export interface PluginStageView {
  readonly id: string;
  readonly title: string;
  readonly entry: string;
}

/**
 * One dock view a plugin declares. `id` is already `<plugin id>/<short>`, like a
 * public method name; `entry` stays package-relative.
 */
export interface PluginDockView {
  readonly id: string;
  readonly title: string;
  readonly entry: string;
  readonly defaultLocation: 'left' | 'right' | 'bottom';
}

/**
 * One plugin as the host reports it. `state` is the lifecycle state from
 * `@felyrics/plugin-lifecycle` (`PENDING`/`LOADING`/`ACTIVE`/`FAILED`/
 * `UNLOADING`/`DISPOSED`); `methods` are public names, `<id>/<short>`, so the
 * renderer never assembles one.
 */
export interface PluginSummary {
  readonly id: string;
  readonly state: PluginState;
  readonly methods: readonly string[];
  /** Stage views this plugin contributes; empty when it declares none. */
  readonly stageViews: readonly PluginStageView[];
  /** Dock views this plugin contributes; empty when it declares none. */
  readonly dockViews: readonly PluginDockView[];
  /** True for a plugin that ships with the app; it cannot be uninstalled. */
  readonly builtin?: boolean;
  /**
   * True only for a discovered user plugin with a package on disk. A builtin
   * row or a discovery failure is not uninstallable, so the UI never offers a
   * button that cannot work.
   */
  readonly uninstallable: boolean;
  /** The directory discovery read, for a failed row; absent on a live row. */
  readonly directory?: string;
  /** Present when the plugin failed before it could register. */
  readonly message?: string;
}

/** What the renderer may ask a plugin. `params` is the method's JSON object. */
export interface PluginRequest {
  readonly name: string;
  readonly params?: Record<string, unknown>;
  readonly timeoutMs?: number;
}

export interface FelyricsApi {
  ping(): Promise<string>;
  backendPing(): Promise<IpcResult<{ readonly pong: boolean }>>;
  plugins: {
    /** Every discovered plugin, active or not, with its public method names. */
    list(): Promise<IpcResult<readonly PluginSummary[]>>;
    request(request: PluginRequest): Promise<IpcResult<unknown>>;
    /** Provisions a user plugin's environment, then enables it. */
    enable(id: string): Promise<IpcResult<readonly PluginSummary[]>>;
    /** Stops the plugin's hosts and its backend process. */
    disable(id: string): Promise<IpcResult<readonly PluginSummary[]>>;
    /**
     * Disables the plugin, then removes its environment, job files and package.
     * Plugin storage is the plugin's data and is left in place.
     */
    uninstall(id: string): Promise<IpcResult<readonly PluginSummary[]>>;
    /** Opens the user plugin directory in the file manager. */
    folder(): Promise<IpcResult<string>>;
    /** Copies a picked plugin package into the user root; it starts PENDING. */
    install(): Promise<IpcResult<readonly PluginSummary[]>>;
  };
}
