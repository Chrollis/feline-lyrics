import { useCallback, useEffect, useRef, useState } from 'react';

import type { FelyricsApi, IpcResult, PluginSummary } from '../preload/api.js';
import {
  activateView,
  availableStageViews,
  closeView,
  nextActive,
  openView,
  reconcileOpenViews,
} from './stage.js';
import {
  availableDockViews,
  closeDockView,
  emptyDockStates,
  openDockView,
  reconcileDockStates,
  showDockView,
  viewsByLocation,
  type DockLocation,
  type DockState,
  type DockStates,
  type DockView,
} from './dock.js';
import { createViewBridge, type ViewBridge } from './view-bridge.js';
import {
  resolveViewAction,
  type ViewActionPlan,
  type ViewNavigationRequest,
} from './view-actions.js';

declare global {
  interface Window {
    felyrics: FelyricsApi;
  }
}

interface StageState {
  readonly open: readonly string[];
  readonly activeId: string | null;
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
  const [plugins, setPlugins] = useState<readonly PluginSummary[]>([]);
  const [stage, setStage] = useState<StageState>({
    open: [],
    activeId: null,
  });
  const [docks, setDocks] = useState<DockStates>(emptyDockStates);
  const [notice, setNotice] = useState('');
  const [method, setMethod] = useState('');
  const [params, setParams] = useState('{}');
  const [answer, setAnswer] = useState('');
  const [failedViews, setFailedViews] = useState<readonly string[]>([]);
  const [reloads, setReloads] = useState<Readonly<Record<string, number>>>({});

  const pluginsRef = useRef(plugins);
  const stageRef = useRef(stage);
  const docksRef = useRef(docks);
  const failedViewsRef = useRef(failedViews);

  useEffect(() => {
    pluginsRef.current = plugins;
    stageRef.current = stage;
    docksRef.current = docks;
    failedViewsRef.current = failedViews;
  }, [plugins, stage, docks, failedViews]);

  const markFailed = useCallback((id: string) => {
    setFailedViews((previous) =>
      previous.includes(id) ? previous : [...previous, id],
    );
  }, []);

  const forgetFailed = useCallback((id: string) => {
    setFailedViews((previous) => previous.filter((item) => item !== id));
  }, []);

  const navigate = useCallback(
    (pluginId: string, request: ViewNavigationRequest): ViewActionPlan => {
      const plugin = pluginsRef.current.find(
        (candidate) => candidate.id === pluginId,
      );

      if (plugin === undefined) {
        return {
          ok: false,
          code: 'core/not-ready',
          message: 'The plugin is no longer installed.',
          data: { state: 'DISPOSED' },
        };
      }

      const plan = resolveViewAction(
        plugin,
        {
          stage: stageRef.current,
          docks: docksRef.current,
          failed: failedViewsRef.current,
        },
        request,
      );

      if (!plan.ok) {
        return plan;
      }

      const { view } = plan;
      const id = view.id;

      if (plan.action === 'open') {
        forgetFailed(id);

        if (failedViewsRef.current.includes(id)) {
          setReloads((previous) => ({
            ...previous,
            [id]: (previous[id] ?? 0) + 1,
          }));
        }

        if (view.location === 'stage') {
          setStage((previous) => {
            const open = openView(previous.open, id);

            return { open, activeId: activateView(open, id) };
          });
        } else {
          const location = view.location;

          setDocks((previous) =>
            openDockView(previous, {
              id,
              pluginId: view.pluginId,
              title: view.title,
              entry: view.entry,
              defaultLocation: location,
              methods: view.methods,
            }),
          );
        }
      } else if (plan.action === 'focus') {
        if (view.location === 'stage') {
          setStage((previous) => ({
            open: previous.open,
            activeId: id,
          }));
        } else {
          const location = view.location;

          setDocks((previous) => showDockView(previous, location, id));
        }
      } else {
        forgetFailed(id);

        if (view.location === 'stage') {
          setStage((previous) => {
            const open = closeView(previous.open, id);
            const activeId =
              previous.activeId === id
                ? nextActive(previous.open, id)
                : activateView(open, previous.activeId);

            return { open, activeId };
          });
        } else {
          const location = view.location;

          setDocks((previous) => closeDockView(previous, location, id));
        }
      }

      return plan;
    },
    [forgetFailed],
  );

  const showList = (result: IpcResult<readonly PluginSummary[]>) => {
    if (result.ok) {
      const views = availableStageViews(result.value);
      const dockViews = availableDockViews(result.value);
      const available = new Set(
        [...views, ...dockViews].map((view) => view.id),
      );

      setPlugins(result.value);
      setFailedViews((previous) => previous.filter((id) => available.has(id)));
      setStage((previous) => {
        const open = reconcileOpenViews(previous.open, views);

        return { open, activeId: activateView(open, previous.activeId) };
      });
      setDocks((previous) => reconcileDockStates(previous, dockViews));
      setNotice('');
    } else {
      setNotice(messageOf(result));
    }
  };

  const openStageView = (id: string) => {
    forgetFailed(id);
    setStage((previous) => {
      const open = openView(previous.open, id);

      return { open, activeId: activateView(open, id) };
    });
  };

  const closeStageView = (id: string) => {
    forgetFailed(id);
    setStage((previous) => {
      const open = closeView(previous.open, id);
      const activeId =
        previous.activeId === id
          ? nextActive(previous.open, id)
          : activateView(open, previous.activeId);

      return { open, activeId };
    });
  };

  const showStageView = (id: string) => {
    setStage((previous) => ({
      open: previous.open,
      activeId: activateView(previous.open, id),
    }));
  };

  const openDock = (view: DockView) => {
    forgetFailed(view.id);
    setDocks((previous) => openDockView(previous, view));
  };

  const closeDock = (location: DockLocation, id: string) => {
    forgetFailed(id);
    setDocks((previous) => closeDockView(previous, location, id));
  };

  const showDock = (location: DockLocation, id: string) => {
    setDocks((previous) => showDockView(previous, location, id));
  };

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
  }, []);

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
            onClose={(id) => {
              closeDock('left', id);
            }}
            onShow={(id) => {
              showDock('left', id);
            }}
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
              onClose={(id) => {
                closeDock('bottom', id);
              }}
              onShow={(id) => {
                showDock('bottom', id);
              }}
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
            onClose={(id) => {
              closeDock('right', id);
            }}
            onShow={(id) => {
              showDock('right', id);
            }}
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
          {plugins.map((plugin) => (
            <li key={plugin.id}>
              <strong>{plugin.id}</strong> <span>{plugin.state}</span>
              {plugin.builtin === true ? <em> (builtin)</em> : null}{' '}
              {plugin.builtin === true ? null : plugin.state === 'ACTIVE' ? (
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
              ) : (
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
              )}
              {plugin.message === undefined ? null : <p>{plugin.message}</p>}
              <p>{plugin.methods.join(', ') || 'no public methods'}</p>
            </li>
          ))}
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
