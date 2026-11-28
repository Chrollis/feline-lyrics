import { useEffect, useRef, useState } from 'react';

import type {
  FelyricsApi,
  IpcResult,
  PluginSummary,
} from '../preload/api.js';

declare global {
  interface Window {
    felyrics: FelyricsApi;
  }
}

interface ParamRow {
  readonly id: number;
  readonly key: string;
  readonly value: string;
}

type BuiltParams =
  | { readonly params: Record<string, unknown> }
  | { readonly error: string };

function messageOf<T>(result: IpcResult<T>): string {
  return result.ok ? '' : `${result.code}: ${result.message}`;
}

/** Turns the editor rows into the request object, refusing duplicate keys. */
function buildParams(rows: readonly ParamRow[]): BuiltParams {
  const params: Record<string, unknown> = {};
  const seen = new Set<string>();

  for (const row of rows) {
    const key = row.key.trim();

    if (key === '') {
      continue;
    }

    if (seen.has(key)) {
      return { error: `duplicate field: ${key}` };
    }

    seen.add(key);

    const text = row.value.trim();

    if (text === '') {
      params[key] = '';
      continue;
    }

    try {
      params[key] = JSON.parse(text) as unknown;
    } catch {
      params[key] = text;
    }
  }

  return { params };
}

export function App() {
  const [plugins, setPlugins] = useState<readonly PluginSummary[]>([]);
  const [notice, setNotice] = useState('');
  const [method, setMethod] = useState('');
  const [rows, setRows] = useState<readonly ParamRow[]>([
    { id: 0, key: '', value: '' },
  ]);
  const [paramError, setParamError] = useState('');
  const [answer, setAnswer] = useState('');
  const nextRowId = useRef(1);

  const emptyRow = (): ParamRow => ({
    id: nextRowId.current++,
    key: '',
    value: '',
  });

  const showList = (result: IpcResult<readonly PluginSummary[]>) => {
    if (result.ok) {
      setPlugins(result.value);
      setNotice('');
    } else {
      setNotice(messageOf(result));
    }
  };

  const selectMethod = (name: string) => {
    setMethod(name);
    setRows([emptyRow()]);
    setParamError('');
  };

  const updateField = (
    id: number,
    field: 'key' | 'value',
    text: string,
  ) => {
    setRows((current) =>
      current.map((row) => (row.id === id ? { ...row, [field]: text } : row)),
    );
  };

  const addField = () => {
    setRows((current) => [...current, emptyRow()]);
  };

  const removeField = (id: number) => {
    setRows((current) =>
      current.length === 1 ? [emptyRow()] : current.filter((row) => row.id !== id),
    );
  };

  const call = () => {
    if (method === '') {
      setAnswer('method: select one');
      return;
    }

    const built = buildParams(rows);

    if ('error' in built) {
      setParamError(built.error);
      return;
    }

    setParamError('');

    void window.felyrics.plugins
      .request({ name: method, params: built.params })
      .then((result) => {
        setAnswer(JSON.stringify(result, null, 2));
      });
  };

  useEffect(() => {
    void window.felyrics.plugins.list().then(showList);
  }, []);

  return (
    <main>
      <h1>Felyrics</h1>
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
                    void window.felyrics.plugins.disable(plugin.id).then(showList);
                  }}
                >
                  Disable
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    void window.felyrics.plugins.enable(plugin.id).then(showList);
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
          <select
            aria-label="method"
            value={method}
            onChange={(event) => {
              selectMethod(event.target.value);
            }}
          >
            <option value="">Select a method</option>
            {plugins.map((plugin) =>
              plugin.methods.length === 0 ? null : (
                <optgroup key={plugin.id} label={plugin.id}>
                  {plugin.methods.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </optgroup>
              ),
            )}
          </select>
        </p>
        {paramError === '' ? null : (
          <p className="notice" role="alert">
            {paramError}
          </p>
        )}
        {rows.map((row, index) => (
          <div
            key={row.id}
            style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.5rem' }}
          >
            <input
              aria-label={`field ${index + 1} name`}
              placeholder="field name"
              value={row.key}
              onChange={(event) => {
                updateField(row.id, 'key', event.target.value);
              }}
            />
            <input
              aria-label={`field ${index + 1} value`}
              placeholder='JSON value, or plain text; empty sends ""'
              value={row.value}
              onChange={(event) => {
                updateField(row.id, 'value', event.target.value);
              }}
            />
            <button
              type="button"
              aria-label={`remove field ${index + 1}`}
              onClick={() => {
                removeField(row.id);
              }}
            >
              Remove
            </button>
          </div>
        ))}
        <p>
          <button type="button" onClick={addField}>
            Add field
          </button>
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
