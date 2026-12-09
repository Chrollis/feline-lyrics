/**
 * Compile-time pin for the `plugin:list` row contract.
 *
 * `mergePluginList` is the only place the main process builds the rows the
 * renderer sees, and `typecheck` is the only check that links those rows to the
 * preload and lifecycle contracts. This file is included by
 * `apps/desktop/tsconfig.json` and is never executed: a broken assignment here
 * fails `npm run typecheck` before a row can drift at runtime.
 */

import type { PluginState } from '@felyrics/plugin-lifecycle';
import type { PluginSummary } from '../../../src/preload/api.js';
import type {
  HostPluginSummary,
  mergePluginList,
} from '../../../src/main/plugin/list.js';

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type Expect<T extends true> = T;

type Row = ReturnType<typeof mergePluginList>[number];

/** The row `mergePluginList` returns is exactly the preload row. */
export type RowIsThePreloadRow = Expect<Equal<Row, PluginSummary>>;

/** The state half of that row is the lifecycle union, not a copy. */
export type RowStateIsTheLifecycleUnion = Expect<
  Equal<Row['state'], PluginState>
>;

/** A live host row is the preload row minus the two app-owned flags. */
export type HostRowIsAPluginSummary = Expect<
  Equal<HostPluginSummary, Omit<PluginSummary, 'builtin' | 'uninstallable'>>
>;

/** Every host field exists on the preload row, and no others. */
export type HostFieldsAreAPluginSummarySubset = Expect<
  Equal<
    keyof HostPluginSummary,
    Exclude<keyof PluginSummary, 'builtin' | 'uninstallable'>
  >
>;

/** The state domain is still exactly the six lifecycle values. */
export type StateIsOneOfSix = Expect<
  Equal<
    PluginState,
    'PENDING' | 'LOADING' | 'ACTIVE' | 'FAILED' | 'UNLOADING' | 'DISPOSED'
  >
>;
