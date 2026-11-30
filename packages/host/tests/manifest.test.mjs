import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { loadManifest, ManifestError } from '../dist/index.js';

const BASE = {
  name: '@felyrics/echo',
  version: '0.1.0',
  author: 'Fixture Author',
  main: 'dist/index.js',
  felyrics: {
    api: 1,
    backend: { python: 'echo_plugin:serve' },
    engines: { python: '>=3.10' },
    contributes: { methods: ['probe'], internal: ['probe'] },
  },
};

const roots = [];

after(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(pkg, directory = 'felyrics.echo') {
  const root = await mkdtemp(join(tmpdir(), 'felyrics-manifest-'));
  roots.push(root);

  const path = join(root, directory);
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'package.json'), JSON.stringify(pkg));

  return path;
}

function copy(value) {
  return structuredClone(value);
}

async function expectError(code, pkg, directory) {
  const path = await fixture(pkg, directory);

  await assert.rejects(loadManifest(path), (error) => {
    assert.ok(error instanceof ManifestError);
    assert.equal(error.code, code);

    return true;
  });
}

const STAGE_VIEW = {
  id: 'player',
  title: 'Media player',
  entry: 'ui/player.html',
};

function stagePackage(views) {
  const pkg = copy(BASE);
  pkg.felyrics.contributes.stageViews = views;

  return pkg;
}

async function expectIssuePaths(pkg, paths) {
  const path = await fixture(pkg);

  await assert.rejects(loadManifest(path), (error) => {
    assert.equal(error.code, 'core/manifest-invalid');
    assert.deepEqual(
      error.issues.map((entry) => entry.path).sort(),
      [...paths].sort(),
    );

    return true;
  });
}

test('a scoped name derives the id and every declared field', async () => {
  const manifest = await loadManifest(await fixture(copy(BASE)));

  assert.equal(manifest.id, 'felyrics.echo');
  assert.equal(manifest.api, 1);
  assert.deepEqual(manifest.python, {
    module: 'echo_plugin',
    attribute: 'serve',
  });
  assert.equal(manifest.enginesPython, '>=3.10');
  assert.deepEqual(manifest.methods, ['probe']);
  assert.deepEqual(manifest.internal, ['probe']);
  assert.deepEqual(manifest.stageViews, []);
  assert.equal(manifest.name, '@felyrics/echo');
});

test('a plain name with publisher derives the same shape of id', async () => {
  const pkg = copy(BASE);
  pkg.name = 'echo';
  pkg.publisher = 'felyrics';

  const manifest = await loadManifest(await fixture(pkg));

  assert.equal(manifest.id, 'felyrics.echo');
});

test('a Windows reserved device name cannot lead the derived id', async () => {
  const reserved = ['con', 'prn', 'aux', 'nul', 'com1', 'lpt1'];

  for (const word of reserved) {
    const scoped = copy(BASE);
    scoped.name = `@${word}/media`;

    const scopedPath = await fixture(scoped);

    await assert.rejects(loadManifest(scopedPath), (error) => {
      assert.equal(error.code, 'core/manifest-invalid');
      assert.deepEqual(
        error.issues.map((entry) => entry.path),
        ['name'],
      );

      return true;
    });

    const plain = copy(BASE);
    plain.name = 'media';
    plain.publisher = word;

    const plainPath = await fixture(plain);

    await assert.rejects(loadManifest(plainPath), (error) => {
      assert.equal(error.code, 'core/manifest-invalid');
      assert.deepEqual(
        error.issues.map((entry) => entry.path),
        ['publisher'],
      );

      return true;
    });
  }
});

test('a reserved word is fine away from the first segment', async () => {
  const scoped = [
    ['@console/media', 'console.media'],
    ['@con-sole/media', 'con-sole.media'],
    ['@media/con', 'media.con'],
  ];

  for (const [name, directory] of scoped) {
    const pkg = copy(BASE);
    pkg.name = name;

    const manifest = await loadManifest(await fixture(pkg, directory));

    assert.equal(manifest.id, directory);
  }

  const plain = copy(BASE);
  plain.name = 'con';
  plain.publisher = 'media';

  const manifest = await loadManifest(await fixture(plain, 'media.con'));

  assert.equal(manifest.id, 'media.con');
});

test('a plain name without publisher is refused', async () => {
  const pkg = copy(BASE);
  pkg.name = 'echo';

  await expectError('core/manifest-invalid', pkg);
});

test('a scoped name must not declare publisher', async () => {
  const pkg = copy(BASE);
  pkg.publisher = 'felyrics';

  const path = await fixture(pkg);

  await assert.rejects(loadManifest(path), (error) => {
    assert.equal(error.code, 'core/manifest-invalid');
    assert.ok(
      error.issues.some((entry) => entry.path === 'publisher'),
    );

    return true;
  });
});

test('the directory name is the id', async () => {
  await expectError('core/identity-mismatch', copy(BASE), 'felyrics.other');
});

test('unknown keys inside felyrics are refused', async () => {
  const pkg = copy(BASE);
  pkg.felyrics.magic = true;

  const path = await fixture(pkg);

  await assert.rejects(loadManifest(path), (error) => {
    assert.equal(error.code, 'core/manifest-invalid');
    assert.deepEqual(
      error.issues.map((entry) => entry.path),
      ['felyrics.magic'],
    );

    return true;
  });
});

test('a host field is refused', async () => {
  const pkg = copy(BASE);
  pkg.felyrics.host = 'renderer';

  const path = await fixture(pkg);

  await assert.rejects(loadManifest(path), (error) => {
    assert.equal(error.code, 'core/manifest-invalid');
    assert.deepEqual(
      error.issues.map((entry) => entry.path),
      ['felyrics.host'],
    );

    return true;
  });
});

test('a workers field is refused', async () => {
  const pkg = copy(BASE);
  pkg.felyrics.workers = { build: 'worker.js' };

  const path = await fixture(pkg);

  await assert.rejects(loadManifest(path), (error) => {
    assert.equal(error.code, 'core/manifest-invalid');
    assert.deepEqual(
      error.issues.map((entry) => entry.path),
      ['felyrics.workers'],
    );

    return true;
  });
});

test('exec is not a backend', async () => {
  const pkg = copy(BASE);
  pkg.felyrics.backend.exec = 'backend/bin/run';

  const path = await fixture(pkg);

  await assert.rejects(loadManifest(path), (error) => {
    assert.equal(error.code, 'core/manifest-invalid');
    assert.ok(
      error.issues.some((entry) => entry.path === 'felyrics.backend.exec'),
    );

    return true;
  });
});

test('a python backend requires engines', async () => {
  const pkg = copy(BASE);
  delete pkg.felyrics.engines;

  await expectError('core/manifest-invalid', pkg);
});

test('engines without a backend are refused', async () => {
  const pkg = copy(BASE);
  delete pkg.felyrics.backend;
  delete pkg.felyrics.contributes.internal;

  await expectError('core/manifest-invalid', pkg);
});

test('an unsupported api is reported', async () => {
  const pkg = copy(BASE);
  pkg.felyrics.api = 2;

  await expectError('core/api-unsupported', pkg);
});

test('a python the plugin cannot run on is reported', async () => {
  const pkg = copy(BASE);
  pkg.felyrics.engines.python = '>=99.0';

  const path = await fixture(pkg);

  await assert.rejects(
    loadManifest(path, { pythonVersion: '3.12' }),
    (error) => {
      assert.equal(error.code, 'core/engine-unsatisfied');

      return true;
    },
  );
});

test('the engine is not checked when no version is supplied', async () => {
  const pkg = copy(BASE);
  pkg.felyrics.engines.python = '>=99.0';

  const manifest = await loadManifest(await fixture(pkg));

  assert.equal(manifest.enginesPython, '>=99.0');
});

test('version and main are validated together', async () => {
  const pkg = copy(BASE);
  pkg.version = '1.0';
  pkg.main = '../escape.js';

  const path = await fixture(pkg);

  await assert.rejects(loadManifest(path), (error) => {
    assert.equal(error.code, 'core/manifest-invalid');
    assert.deepEqual(
      error.issues.map((entry) => entry.path).sort(),
      ['main', 'version'],
    );

    return true;
  });
});

test('stage views are carried on the manifest', async () => {
  const manifest = await loadManifest(
    await fixture(stagePackage([STAGE_VIEW])),
  );

  assert.deepEqual(manifest.stageViews, [STAGE_VIEW]);
});

test('a stage view id is required and lowercase kebab', async () => {
  const missing = { title: 'Player', entry: 'ui/player.html' };

  for (const view of [missing, { ...STAGE_VIEW, id: 'Player' }, { ...STAGE_VIEW, id: '' }]) {
    await expectIssuePaths(stagePackage([view]), [
      'felyrics.contributes.stageViews[0].id',
    ]);
  }
});

test('a stage view title is required and non-empty', async () => {
  const missing = { id: 'player', entry: 'ui/player.html' };

  for (const view of [missing, { ...STAGE_VIEW, title: '' }]) {
    await expectIssuePaths(stagePackage([view]), [
      'felyrics.contributes.stageViews[0].title',
    ]);
  }
});

test('a stage view entry is required, non-empty and inside the package', async () => {
  const missing = { id: 'player', title: 'Media player' };
  const entries = [undefined, '', '/ui/player.html', '../player.html', 'ui/../player.html'];

  for (const entry of entries) {
    const view = entry === undefined ? missing : { ...STAGE_VIEW, entry };

    await expectIssuePaths(stagePackage([view]), [
      'felyrics.contributes.stageViews[0].entry',
    ]);
  }
});

test('stage view ids are unique within the plugin', async () => {
  await expectIssuePaths(
    stagePackage([STAGE_VIEW, { ...STAGE_VIEW, title: 'Again' }]),
    ['felyrics.contributes.stageViews[1].id'],
  );
});

test('unknown keys inside a stage view are refused', async () => {
  await expectIssuePaths(
    stagePackage([{ ...STAGE_VIEW, widget: true }]),
    ['felyrics.contributes.stageViews[0].widget'],
  );
});

test('stageViews must be an array of view objects', async () => {
  await expectIssuePaths(stagePackage({}), [
    'felyrics.contributes.stageViews',
  ]);
  await expectIssuePaths(stagePackage([true]), [
    'felyrics.contributes.stageViews[0]',
  ]);
});

test('dockViews and bgViews are still refused', async () => {
  for (const key of ['dockViews', 'bgViews']) {
    const pkg = copy(BASE);
    pkg.felyrics.contributes[key] = [];

    await expectIssuePaths(pkg, [`felyrics.contributes.${key}`]);
  }
});

test('a broken package.json is manifest-invalid', async () => {
  const path = await fixture(copy(BASE));
  await writeFile(join(path, 'package.json'), '{not json');

  await assert.rejects(loadManifest(path), (error) => {
    assert.equal(error.code, 'core/manifest-invalid');
    assert.equal(error.issues[0].path, 'package.json');

    return true;
  });
});
