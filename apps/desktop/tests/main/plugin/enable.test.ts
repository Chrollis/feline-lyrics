import assert from 'node:assert/strict';
import { test } from 'vitest';

import {
  UserPluginController,
  readPluginProject,
} from '../../../src/main/plugin/enable.ts';

function manifest(overrides) {
  return {
    id: 'someone.plugin',
    directory: 'somewhere',
    python: undefined,
    ...overrides,
  };
}

test('a missing frozen project is a manifest error, not a crash', async () => {
  const missing = Object.assign(new Error('no such file'), { code: 'ENOENT' });

  await assert.rejects(
    readPluginProject('someone.plugin', 'backend', async () => {
      throw missing;
    }),
    (error) =>
      error.code === 'core/manifest-invalid' &&
      error.message.includes('backend/uv.lock project is invalid'),
  );
});

test('an invalid project lock keeps a clear manifest error', async () => {
  const denied = Object.assign(new Error('denied'), { code: 'EACCES' });

  await assert.rejects(
    readPluginProject('someone.plugin', 'backend', async () => {
      throw denied;
    }),
    (error) =>
      error.code === 'core/manifest-invalid' &&
      error.message.includes('denied'),
  );
});

test('a TypeScript-only plugin skips environment provisioning', async () => {
  let provisions = 0;
  const controller = new UserPluginController(
    () => manifest(),
    actions({
      provision: async () => {
        provisions += 1;
      },
    }),
  );

  await controller.enable('someone.plugin');
  assert.equal(provisions, 0);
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

test('a builtin or unknown id keeps the core/not-ready error', async () => {
  const controller = new UserPluginController(() => {
    throw gone('builtin.one');
  }, actions());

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
