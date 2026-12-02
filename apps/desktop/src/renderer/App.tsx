import { useCallback, useEffect, useRef, useState } from 'react';

import type { FelyricsApi, IpcResult, PluginSummary } from '../preload/api.js';
import { availableStageViews } from './stage.js';
import {
  availableDockViews,
  viewsByLocation,
  type DockLocation,
  type DockState,
  type DockView,
} from './dock.js';
import { createViewBridge, type ViewBridge } from './view-bridge.js';
import type { ViewActionPlan, ViewNavigationRequest } from './view-actions.js';
import { pluginActions } from './plugin-actions.js';
import {
  activateShellView,
  applyListRefresh,
  applyViewAction,
  emptyShellState,
  findShellView,
  markViewFailed,
  type ShellState,
} from './view-shell.js';

declare global {
  interface Window {
    felyrics: FelyricsApi;
  }
}

/** The fields the iframe pane needs; stage and dock views both provide them. */
interface ShellView {
  readonly id: string;
  readonly pluginId: string;
  readonly title: string;
  readonly entry: string;
  readonly methods: readonly string[];
}

function messageOf<T>(result: IpcResult<T>): string {
  return result.ok ? '' : `${result.code}: ${result.message}`;
}

function ViewPane({
  view,
  active,
  paneClass,
  navigate,
  onFailed,
}: {
  readonly view: ShellView;
  readonly active: boolean;
  readonly paneClass: string;
  readonly navigate: (
    pluginId: string,
    request: ViewNavigationRequest,
  ) => ViewActionPlan;
  readonly onFailed: (id: string) => void;
}) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const bridgeRef = useRef<ViewBridge | null>(null);
  const methodsRef = useRef(view.methods);
  const navigateRef = useRef(navigate);
  const onFailedRef = useRef(onFailed);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>(
    'loading',
  );
  const [detail, setDetail] = useState('');
  const [src, setSrc] = useState<string | null>(null);
  const { pluginId, entry } = view;
  const viewId = view.id;

  useEffect(() => {
    methodsRef.current = view.methods;
  }, [view.methods]);

  useEffect(() => {
    navigateRef.current = navigate;
  }, [navigate]);

  useEffect(() => {
    onFailedRef.current = onFailed;
  }, [onFailed]);

  const onReady = useCallback(() => {
    setStatus('ready');
    setDetail('');
  }, []);

  const onError = useCallback(
    (message: string) => {
      bridgeRef.current?.close();
      setStatus('error');
      setDetail(message);
      onFailedRef.current(viewId);
    },
    [viewId],
  );

  useEffect(() => {
    const frame = frameRef.current;

    if (frame === null) {
      return undefined;
    }

    const bridge = createViewBridge({
      iframe: frame,
      pluginId,
      viewId,
      methods: () => methodsRef.current,
      call: (request) => window.felyrics.plugins.request(request),
      navigate: (request) => navigateRef.current(pluginId, request),
      onReady,
      onError,
    });

    // The bridge listens before the iframe is pointed at the package, so a
    // hello that arrives with the first script cannot race the handshake.
    bridgeRef.current = bridge;
    setSrc(`plugin://${pluginId}/${entry}`);

    return () => {
      bridgeRef.current = null;
      bridge.close();
    };
  }, [pluginId, viewId, entry, onReady, onError]);

  const failed = status === 'error';

  return (
    <div className={paneClass} hidden={!active}>
      {failed ? null : (
        <iframe
          ref={frameRef}
          title={view.title}
          src={src ?? undefined}
          sandbox="allow-scripts allow-same-origin"
          onError={() => {
            onError(`Could not load ${view.title}.`);
          }}
        />
      )}
      {status === 'loading' ? (
        <p className="stage-status">Starting {view.title}...</p>
      ) : null}
      {failed ? (
        <p className="stage-status stage-status-error">
          {detail === '' ? `Could not load ${view.title}.` : detail}
        </p>
      ) : null}
    </div>
  );
}

const DOCK_LABELS: Readonly<Record<DockLocation, string>> = {
  left: 'Left',
  right: 'Right',
  bottom: 'Bottom',
};

/** One dock region: its tabs, its open-view menu, and its single active pane. */
function DockPanel({
  location,
  views,
  state,
  reloads,
  navigate,
  onFailed,
  onOpen,
  onClose,
  onShow,
}: {
  readonly location: DockLocation;
  readonly views: readonly DockView[];
  readonly state: DockState;
  readonly reloads: Readonly<Record<string, number>>;
  readonly navigate: (
    pluginId: string,
    request: ViewNavigationRequest,
  ) => ViewActionPlan;
  readonly onFailed: (id: string) => void;
  readonly onOpen: (view: DockView) => void;
  readonly onClose: (id: string) => void;
  readonly onShow: (id: string) => void;
}) {
  const label = DOCK_LABELS[location];
  const byId = new Map(views.map((view) => [view.id, view]));
  const openViews = state.open.flatMap((id) => {
    const view = byId.get(id);

    return view === undefined ? [] : [view];
  });
  const unopenedViews = views.filter((view) => !state.open.includes(view.id));
  const activeId = state.activeId ?? openViews[0]?.id ?? null;

  return (
    <section className={`dock dock-${location}`} aria-label={`${label} dock`}>
      <div className="dock-bar">
        <div
          className="dock-tabs"
          role="tablist"
          aria-label={`${label} dock views`}
        >
          {openViews.map((view) => (
            <div
              key={view.id}
              className={
                view.id === activeId ? 'dock-tab dock-tab-active' : 'dock-tab'
              }
            >
              <button
                type="button"
                role="tab"
                aria-selected={view.id === activeId}
                onClick={() => {
                  onShow(view.id);
                }}
              >
                {view.title}
              </button>
              <button
                type="button"
                className="dock-tab-close"
                aria-label={`Close ${view.title}`}
                onClick={() => {
                  onClose(view.id);
                }}
              >
                x
              </button>
            </div>
          ))}
        </div>
        {unopenedViews.length === 0 ? null : (
          <select
            aria-label={`Open ${label.toLowerCase()} dock view`}
            className="dock-open"
            value=""
            onChange={(event) => {
              const view = views.find(
                (candidate) => candidate.id === event.target.value,
              );

              if (view !== undefined) {
                onOpen(view);
              }
            }}
          >
            <option value="">Open view...</option>
            {unopenedViews.map((view) => (
              <option key={view.id} value={view.id}>
                {view.title}
              </option>
            ))}
          </select>
        )}
      </div>
      {openViews.length === 0 ? (
        <p className="dock-empty">No {label.toLowerCase()} dock views open.</p>
      ) : (
        <div className="dock-body">
          {openViews.map((view) => (
            <ViewPane
              key={`${view.id}:${reloads[view.id] ?? 0}`}
              view={view}
              active={view.id === activeId}
              paneClass="dock-pane"
              navigate={navigate}
              onFailed={onFailed}
            />
          ))}
        </div>
      )}
    </section>
  );
}

export function App() {
  const [shell, setShell] = useState<ShellState>(emptyShellState);
  const [notice, setNotice] = useState('');
  const [method, setMethod] = useState('');
  const [params, setParams] = useState('{}');
  const [answer, setAnswer] = useState('');
  const shellRef = useRef(shell);

  const commit = useCallback((next: ShellState) => {
    shellRef.current = next;
    setShell(next);
  }, []);

  const markFailed = useCallback(
    (id: string) => {
      commit(markViewFailed(shellRef.current, id));
    },
    [commit],
  );

  const runAction = useCallback(
    (pluginId: string, request: ViewNavigationRequest): ViewActionPlan => {
      const transition = applyViewAction(shellRef.current, pluginId, request);

      commit(transition.state);

      return transition.plan;
    },
    [commit],
  );

  const navigate = useCallback(
    (pluginId: string, request: ViewNavigationRequest): ViewActionPlan =>
      runAction(pluginId, request),
    [runAction],
  );

  const showList = useCallback(
    (result: IpcResult<readonly PluginSummary[]>) => {
      if (result.ok) {
        commit(applyListRefresh(shellRef.current, result.value));
        setNotice('');
      } else {
        setNotice(messageOf(result));
      }
    },
    [commit],
  );

  /**
   * An uninstall removes the package, the environment and the job files; plugin
   * storage is the plugin's own data and survives a reinstall, so the
   * confirmation says so.
   */
  const uninstall = (id: string) => {
    const confirmed = window.confirm(
      `Uninstall ${id}? This deletes the plugin package, its environment, and its job files. Plugin storage is not deleted.`,
    );

    if (!confirmed) {
      return;
    }

    void window.felyrics.plugins.uninstall(id).then(showList);
  };

  const runView = (
    id: string,
    capability: ViewNavigationRequest['capability'],
  ) => {
    const view = findShellView(shellRef.current, id);

    if (view === null) {
      setNotice('The view is no longer available.');
      return;
    }

    const plan = runAction(view.pluginId, {
      capability,
      view: view.shortId,
    });

    setNotice(plan.ok ? '' : `${plan.code}: ${plan.message}`);
  };

  /**
   * A tab click activates an open view; it must not apply the protocol
   * `view.focus` rules, or a failed view's error placeholder becomes unreachable.
   */
  const activateTab = (id: string) => {
    commit(activateShellView(shellRef.current, id));
  };

  const openStageView = (id: string) => {
    runView(id, 'view.open');
  };

  const closeStageView = (id: string) => {
    runView(id, 'view.close');
  };

  const showStageView = activateTab;

  const openDock = (view: DockView) => {
    runView(view.id, 'view.open');
  };

  const closeDock = (id: string) => {
    runView(id, 'view.close');
  };

  const showDock = activateTab;

  const call = () => {
    let parsed: Record<string, unknown>;

    try {
      parsed = JSON.parse(params) as Record<string, unknown>;
    } catch {
      setAnswer('params: not JSON');
      return;
    }

    void window.felyrics.plugins
      .request({ name: method, params: parsed })
      .then((result) => {
        setAnswer(JSON.stringify(result, null, 2));
      });
  };

  useEffect(() => {
    void window.felyrics.plugins.list().then(showList);
  }, [showList]);

  const { plugins, stage, docks, reloads } = shell;
  const views = availableStageViews(plugins);
  const viewById = new Map(views.map((view) => [view.id, view]));
  const openViews = stage.open.flatMap((id) => {
    const view = viewById.get(id);

    return view === undefined ? [] : [view];
  });
  const unopenedViews = views.filter((view) => !stage.open.includes(view.id));
  const activeId = stage.activeId ?? openViews[0]?.id ?? null;
  const dockViews = availableDockViews(plugins);
  const dockByLocation = viewsByLocation(dockViews);

  return (
    <main>
      <h1>Felyrics</h1>
      <div className="workbench">
        {dockByLocation.left.length === 0 ? null : (
          <DockPanel
            location="left"
            views={dockByLocation.left}
            state={docks.left}
            reloads={reloads}
            navigate={navigate}
            onFailed={markFailed}
            onOpen={openDock}
            onClose={closeDock}
            onShow={showDock}
          />
        )}
        <div className="workbench-center">
          <section className="stage" aria-label="Stage">
            <div className="stage-bar">
              <div
                className="stage-tabs"
                role="tablist"
                aria-label="Stage views"
              >
                {openViews.map((view) => (
                  <div
                    key={view.id}
                    className={
                      view.id === activeId
                        ? 'stage-tab stage-tab-active'
                        : 'stage-tab'
                    }
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={view.id === activeId}
                      onClick={() => {
                        showStageView(view.id);
                      }}
                    >
                      {view.title}
                    </button>
                    <button
                      type="button"
                      className="stage-tab-close"
                      aria-label={`Close ${view.title}`}
                      onClick={() => {
                        closeStageView(view.id);
                      }}
                    >
                      x
                    </button>
                  </div>
                ))}
              </div>
              {unopenedViews.length === 0 ? null : (
                <select
                  aria-label="Open stage view"
                  className="stage-open"
                  value=""
                  onChange={(event) => {
                    const id = event.target.value;

                    if (id !== '') {
                      openStageView(id);
                    }
                  }}
                >
                  <option value="">Open view...</option>
                  {unopenedViews.map((view) => (
                    <option key={view.id} value={view.id}>
                      {view.title}
                    </option>
                  ))}
                </select>
              )}
            </div>
            {openViews.length === 0 ? (
              <p className="stage-empty">No stage views open.</p>
            ) : null}
            <div className="stage-body">
              {openViews.map((view) => (
                <ViewPane
                  key={`${view.id}:${reloads[view.id] ?? 0}`}
                  view={view}
                  active={view.id === activeId}
                  paneClass="stage-pane"
                  navigate={navigate}
                  onFailed={markFailed}
                />
              ))}
            </div>
          </section>
          {dockByLocation.bottom.length === 0 ? null : (
            <DockPanel
              location="bottom"
              views={dockByLocation.bottom}
              state={docks.bottom}
              reloads={reloads}
              navigate={navigate}
              onFailed={markFailed}
              onOpen={openDock}
              onClose={closeDock}
              onShow={showDock}
            />
          )}
        </div>
        {dockByLocation.right.length === 0 ? null : (
          <DockPanel
            location="right"
            views={dockByLocation.right}
            state={docks.right}
            reloads={reloads}
            navigate={navigate}
            onFailed={markFailed}
            onOpen={openDock}
            onClose={closeDock}
            onShow={showDock}
          />
        )}
      </div>
      <section>
        <h2>Plugins</h2>
        <p>
          <button
            type="button"
            onClick={() => {
              void window.felyrics.plugins.install().then(showList);
            }}
          >
            Install from folder...
          </button>{' '}
          <button
            type="button"
            onClick={() => {
              void window.felyrics.plugins.folder();
            }}
          >
            Open plugin folder
          </button>
        </p>
        {notice === '' ? null : <p className="notice">{notice}</p>}
        <ul>
          {plugins.map((plugin) => {
            const actions = pluginActions(plugin);

            return (
              <li key={plugin.id}>
                <strong>{plugin.id}</strong> <span>{plugin.state}</span>
                {plugin.builtin === true ? <em> (builtin)</em> : null}{' '}
                {actions.canDisable ? (
                  <button
                    type="button"
                    onClick={() => {
                      void window.felyrics.plugins
                        .disable(plugin.id)
                        .then(showList);
                    }}
                  >
                    Disable
                  </button>
                ) : null}
                {actions.canEnable ? (
                  <button
                    type="button"
                    onClick={() => {
                      void window.felyrics.plugins
                        .enable(plugin.id)
                        .then(showList);
                    }}
                  >
                    Enable
                  </button>
                ) : null}
                {plugin.directory === undefined ? null : (
                  <p className="plugin-directory">{plugin.directory}</p>
                )}
                {plugin.message === undefined ? null : <p>{plugin.message}</p>}
                {actions.canUninstall ? (
                  <>
                    {' '}
                    <button
                      type="button"
                      onClick={() => {
                        uninstall(plugin.id);
                      }}
                    >
                      Uninstall
                    </button>
                  </>
                ) : null}
                <p>{plugin.methods.join(', ') || 'no public methods'}</p>
              </li>
            );
          })}
        </ul>
      </section>
      <section>
        <h2>Call a method</h2>
        <p>
          <input
            aria-label="method"
            placeholder="felyrics.media/probe"
            size={32}
            value={method}
            onChange={(event) => {
              setMethod(event.target.value);
            }}
          />
        </p>
        <p>
          <textarea
            aria-label="params"
            rows={4}
            cols={60}
            value={params}
            onChange={(event) => {
              setParams(event.target.value);
            }}
          />
        </p>
        <p>
          <button type="button" onClick={call}>
            Call
          </button>
        </p>
        <pre>{answer}</pre>
      </section>
    </main>
  );
}
