import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  UserPluginController,
  oncePerId,
  planUserEnable,
  readPluginRequirements,
} from '../src/main/plugin-enable.ts';

function manifest(overrides) {
  return {
    id: 'someone.plugin',
    directory: 'somewhere',
    python: undefined,
    ...overrides,
  };
}

test('a plugin with a stale host field still enables as utility', () => {
  assert.deepEqual(planUserEnable(manifest({ host: 'renderer' })), {
    provision: false,
  });
  assert.deepEqual(
    planUserEnable(
      manifest({
        host: 'renderer',
        python: { module: 'fixtures', attribute: 'serve' },
      }),
    ),
    { provision: true },
  );
});

test('a plugin with a python face builds an environment', () => {
  assert.deepEqual(
    planUserEnable(
      manifest({ python: { module: 'fixtures', attribute: 'serve' } }),
    ),
    { provision: true },
  );
});

test('a plugin without a python face starts without a venv', () => {
  assert.deepEqual(planUserEnable(manifest({})), { provision: false });
});

test('a missing requirements file is a manifest error, not a crash', () => {
  const missing = Object.assign(new Error('no such file'), { code: 'ENOENT' });

  assert.throws(
    () => readPluginRequirements('someone.plugin', 'backend', () => {
      throw missing;
    }),
    (error) =>
      error.code === 'core/manifest-invalid' &&
      error.message.includes('backend/requirements.txt is missing'),
  );
});

test('another read error is passed through unchanged', () => {
  const denied = Object.assign(new Error('denied'), { code: 'EACCES' });

  assert.throws(
    () => readPluginRequirements('someone.plugin', 'backend', () => {
      throw denied;
    }),
    (error) => error === denied,
  );
});

test('a requirements file is handed back as read', () => {
  assert.deepEqual(
    readPluginRequirements('someone.plugin', 'backend', () => ['numpy==2.5.5']),
    ['numpy==2.5.5'],
  );
});

test('concurrent enables share one run, and a later one runs again', async () => {
  const pending = new Map();
  let runs = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const run = async () => {
    runs += 1;
    await gate;

    return runs;
  };

  const first = oncePerId(pending, 'someone.plugin', run);
  const second = oncePerId(pending, 'someone.plugin', run);

  assert.equal(first, second, 'the second call gets the in-flight promise');
  release();
  assert.equal(await first, 1);
  assert.equal(runs, 1);
  assert.equal(
    await oncePerId(pending, 'someone.plugin', async () => 2),
    2,
    'a settled id is free to run again',
  );
});

test('a failed run frees the id for the next attempt', async () => {
  const pending = new Map();

  await assert.rejects(
    oncePerId(pending, 'someone.plugin', async () => {
      throw new Error('boom');
    }),
    /boom/,
  );

  assert.equal(
    await oncePerId(pending, 'someone.plugin', async () => 'retry'),
    'retry',
  );
});

function gone(id) {
  return Object.assign(new Error(`no user plugin ${id} is installed`), {
    code: 'core/not-ready',
  });
}

function actions(overrides = {}) {
  return {
    provision: async () => {},
    enableHost: async () => {},
    disableHost: async () => {},
    stopBackend: async () => {},
    list: () => [],
    ...overrides,
  };
}

test('concurrent enables share one promise and one run', async () => {
  let provisions = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const controller = new UserPluginController(
    () => manifest({ python: { module: 'fixtures', attribute: 'serve' } }),
    actions({
      provision: async () => {
        provisions += 1;
        await gate;
      },
    }),
  );

  const first = controller.enable('someone.plugin');
  const second = controller.enable('someone.plugin');

  assert.equal(first, second);
  release();
  await first;
  assert.equal(provisions, 1);
});

test('disable runs after an enable in flight', async () => {
  const events = [];
  let started;
  const enabling = new Promise((resolve) => {
    started = resolve;
  });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const controller = new UserPluginController(
    () => manifest(),
    actions({
      enableHost: async () => {
        events.push('enable');
        started();
        await gate;
      },
      disableHost: async () => {
        events.push('disable');
      },
      stopBackend: async () => {
        events.push('stop');
      },
    }),
  );

  const enablingRun = controller.enable('someone.plugin');
  await enabling;
  const disablingRun = controller.disable('someone.plugin');

  await Promise.resolve();
  assert.deepEqual(events, ['enable']);

  release();
  await enablingRun;
  await disablingRun;
  assert.deepEqual(events, ['enable', 'disable', 'stop']);
});

test('uninstall waits for an enable in flight and disables before forgetting', async () => {
  const events = [];
  let started;
  const enabling = new Promise((resolve) => {
    started = resolve;
  });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let installed = true;
  const find = () => {
    if (!installed) {
      throw gone('someone.plugin');
    }

    return manifest();
  };
  const controller = new UserPluginController(
    find,
    actions({
      enableHost: async () => {
        events.push('enable');
        started();
        await gate;
      },
      disableHost: async () => {
        events.push('disable');
      },
      stopBackend: async () => {
        events.push('stop');
      },
    }),
  );

  const enablingRun = controller.enable('someone.plugin');
  await enabling;

  const uninstalling = controller.uninstall(
    'someone.plugin',
    async (disable) => {
      await disable('someone.plugin');
      events.push('remove');
      installed = false;
      events.push('forget');

      return [];
    },
  );

  release();
  await enablingRun;
  await uninstalling;
  assert.deepEqual(events, ['enable', 'disable', 'stop', 'remove', 'forget']);
});

test('an enable during an uninstall waits, then fails without provisioning', async () => {
  const events = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let installed = true;
  let provisions = 0;
  const find = () => {
    if (!installed) {
      throw gone('someone.plugin');
    }

    return manifest();
  };
  const controller = new UserPluginController(
    find,
    actions({
      provision: async () => {
        provisions += 1;
        events.push('provision');
      },
      disableHost: async () => {
        events.push('disable');
      },
      stopBackend: async () => {
        events.push('stop');
      },
    }),
  );

  const uninstalling = controller.uninstall(
    'someone.plugin',
    async (disable) => {
      await disable('someone.plugin');
      events.push('remove');
      await gate;
      installed = false;
      events.push('forget');

      return [];
    },
  );

  const enabling = controller.enable('someone.plugin');
  const rejecting = assert.rejects(
    enabling,
    (error) => error.code === 'core/not-ready',
  );

  release();
  await uninstalling;
  await rejecting;
  assert.equal(provisions, 0);
  assert.deepEqual(events, ['disable', 'stop', 'remove', 'forget']);
});

test('a second uninstall after success answers the list without working again', async () => {
  let installed = true;
  let runs = 0;
  const listed = [{ id: 'someone.plugin', state: 'DISPOSED' }];
  const find = () => {
    if (!installed) {
      throw gone('someone.plugin');
    }

    return manifest();
  };
  const controller = new UserPluginController(find, actions({ list: () => listed }));

  await controller.uninstall('someone.plugin', async (disable) => {
    runs += 1;
    await disable('someone.plugin');
    installed = false;

    return [];
  });

  const second = await controller.uninstall('someone.plugin', async () => {
    runs += 1;

    return [];
  });

  assert.equal(runs, 1);
  assert.equal(second, listed);
});

test('an id uninstalled and installed again can be uninstalled again', async () => {
  let installed = true;
  let runs = 0;
  const find = () => {
    if (!installed) {
      throw gone('someone.plugin');
    }

    return manifest();
  };
  const controller = new UserPluginController(find, actions());

  const uninstall = () =>
    controller.uninstall('someone.plugin', async (disable) => {
      runs += 1;
      await disable('someone.plugin');
      installed = false;

      return [];
    });

  await uninstall();
  installed = true;
  await uninstall();

  assert.equal(runs, 2);
});

test('a builtin or unknown id keeps the core/not-ready error', async () => {
  const controller = new UserPluginController(
    () => {
      throw gone('builtin.one');
    },
    actions(),
  );

  await assert.rejects(
    controller.uninstall('builtin.one', async () => []),
    (error) => error.code === 'core/not-ready',
  );
  await assert.rejects(controller.disable('builtin.one'), (error) => {
    return error.code === 'core/not-ready';
  });
});

test('a failed uninstall runs again on retry, then the third call is cached', async () => {
  let installed = true;
  let runs = 0;
  const failure = new Error('the package is still in use');
  const listed = [{ id: 'someone.plugin', state: 'DISPOSED' }];
  const find = () => {
    if (!installed) {
      throw gone('someone.plugin');
    }

    return manifest();
  };
  const controller = new UserPluginController(
    find,
    actions({ list: () => listed }),
  );

  await assert.rejects(
    controller.uninstall('someone.plugin', async (disable) => {
      runs += 1;
      await disable('someone.plugin');
      throw failure;
    }),
    (error) => error === failure,
  );
  assert.equal(runs, 1, 'the failing run happened');

  const second = await controller.uninstall(
    'someone.plugin',
    async (disable) => {
      runs += 1;
      await disable('someone.plugin');
      installed = false;

      return listed;
    },
  );

  assert.equal(runs, 2, 'the failure did not mark the plugin as uninstalled');
  assert.equal(second, listed);

  const third = await controller.uninstall('someone.plugin', async () => {
    runs += 1;

    return [];
  });

  assert.equal(runs, 2, 'the third call answers from the already-gone cache');
  assert.equal(third, listed);
});
