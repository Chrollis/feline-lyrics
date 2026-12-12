// Thin developer CLI around the toolchain. It owns two things only: the
// repository defaults, and the flag split. Every actual step lives in
// packages/toolchain, so the app can provision with different directories.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Development defaults come from the toolchain's settings module below, so the
// app and this CLI read the same values; only the checkout location is local.

// The host is a native dependency: its backend is not a plugin and never appears
// under a plugin root, so only the checkout can name it.
const hostBackend = join(root, 'apps', 'desktop', 'backend');
const pluginsRoot = join(root, 'plugins');
const mirrorsPath = join(root, 'mirrors.json');
const settingsPath = join(root, 'settings.json');

/**
 * The plugins a development environment must satisfy. The directory name is the
 * plugin id -- the manifest says the same, and checking that belongs to the
 * loader, not to this shim. Requirements are in the plugin's `backend/` because
 * each plugin owns what it needs.
 */
function pluginSpecs(toolchain) {
  const specs = [];

  for (const entry of readdirSync(pluginsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }

    const directory = join(pluginsRoot, entry.name);
    const manifestFile = join(directory, 'package.json');

    if (!existsSync(manifestFile)) {
      continue;
    }

    let manifest;

    try {
      manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    } catch (error) {
      fail(`cannot read ${manifestFile}: ${error.message}`);
    }

    const python = manifest.felyrics?.backend?.python;
    const requirementsFile = join(directory, 'backend', 'requirements.txt');

    specs.push({
      id: entry.name,
      ...(typeof python === 'string' ? { python } : {}),
      requirements: existsSync(requirementsFile)
        ? toolchain.readRequirements(join(directory, 'backend'))
        : [],
    });
  }

  specs.sort((left, right) => left.id.localeCompare(right.id));

  return specs;
}

/**
 * The shared environment: every backend directory the venv imports from, and
 * every requirement the plugins declare. The order is the plugin id order so the
 * marker fingerprint does not change when the filesystem lists differently.
 */
function environment(toolchain) {
  const specs = pluginSpecs(toolchain);
  const backends = specs
    .map((spec) => join(pluginsRoot, spec.id, 'backend'))
    .filter((directory) => existsSync(directory));

  return {
    specs,
    importPaths: [hostBackend, ...backends],
    requirements: [...new Set(specs.flatMap((spec) => spec.requirements))],
  };
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

async function loadToolchain() {
  try {
    return await import('../packages/toolchain/out/index.js');
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') {
      throw error;
    }

    fail(
      'the toolchain is not built; run: npm run build -w @felyrics/toolchain',
    );
  }
}

async function loadPaths(toolchain) {
  const defaults = toolchain.defaultSettings({
    packaged: false,
    userData: root,
    repoRoot: root,
  });
  const file = join(root, 'settings.json');
  let merged;

  try {
    const settings = await toolchain.loadSettings(file);
    merged = { ...defaults, ...settings };
    toolchain.assertWritableRoots(merged, file, root);
  } catch (error) {
    fail(`cannot use ${file}: ${error.code ?? ''} ${error.message}`);
  }

  return {
    cacheDir: merged.cacheDir,
    backendRoot: merged.backendRoot,
    tempDir: merged.tempDir,
  };
}

async function setup(toolchain) {
  try {
    await toolchain.ensureSettingsFile(settingsPath);
  } catch (error) {
    fail(`cannot create ${settingsPath}: ${error.code ?? ''} ${error.message}`);
  }

  const env = environment(toolchain);
  let mirrors;

  try {
    mirrors = await toolchain.loadMirrorConfig(mirrorsPath);
  } catch (error) {
    fail(`cannot use ${mirrorsPath}: ${error.code ?? ''} ${error.message}`);
  }

  try {
    await toolchain.ensureOwnedTempRoot(paths.tempDir);
    await toolchain.clearStaleTempEntries(
      toolchain.tempRoleRoot(paths.tempDir, 'cli'),
    );
    await toolchain.clearStaleTempEntries(paths.tempDir);
  } catch (error) {
    fail(`cannot clean ${paths.tempDir}: ${error.code ?? ''} ${error.message}`);
  }

  const active = await toolchain.withTempDir(
    'felyrics-',
    (tempDir) =>
      toolchain.setupBaseEnvironment({
        paths,
        projectDir: hostBackend,
        importPaths: env.importPaths,
        requirements: env.requirements,
        plugins: env.specs,
        tempDir,
        mirrors,
        onStage: (stage) => console.log(`step: ${stage}`),
        onProgress: (step, received, total) => {
          const suffix = total === null ? '' : ` / ${total}`;
          console.log(`${step}: ${received}${suffix}`);
        },
        onOutput: (chunk, stream) => {
          (stream === 'stdout' ? process.stdout : process.stderr).write(chunk);
        },
      }),
    toolchain.tempRoleRoot(paths.tempDir, 'cli'),
  );

  console.log(`active uv: ${active.activeManifest.uv}`);
  console.log(`active base: ${active.activeManifest.baseEnvironment}`);
  console.log(`python: ${active.venvPython}`);
}

async function clean(toolchain) {
  let residue;

  try {
    residue = await toolchain.cleanTempResidue(paths.tempDir);
  } catch (error) {
    fail(`cannot clean ${paths.tempDir}: ${error.code ?? ''} ${error.message}`);
  }

  console.log(
    `cleaned: ${residue.cleaned.length === 0 ? 'none' : residue.cleaned.join(', ')}`,
  );
  console.log(
    `legacy: ${residue.legacy.length === 0 ? 'none' : residue.legacy.join(', ')}`,
  );
}

async function doctor(toolchain) {
  console.log(`cacheDir: ${paths.cacheDir}`);
  console.log(`backendRoot: ${paths.backendRoot}`);
  console.log(`tempDir: ${paths.tempDir}`);

  const env = environment(toolchain);
  let active;

  try {
    active = await toolchain.resolveActiveBackend(paths.backendRoot);
  } catch (error) {
    fail(`cannot resolve ${paths.backendRoot}: ${error.message}`);
  }

  if (active === null) {
    fail(
      `backend is not provisioned: missing active.json under ${paths.backendRoot}`,
    );
  }

  let project;
  let marker;

  try {
    project = await toolchain.readProjectLock(hostBackend);
    marker = await toolchain.readReadyMarker(active);
  } catch (error) {
    fail(`cannot read the active environment: ${error.message}`);
  }

  if (marker?.pythonTool === undefined) {
    fail('the active environment has no immutable Python tool identity');
  }

  const report = await toolchain.doctor(active, {
    requirements: env.requirements,
    importPaths: env.importPaths,
    plugins: env.specs,
    environment: {
      lockHash: project.lockHash,
      pythonAbi: toolchain.currentPythonAbi(),
      pythonTool: marker.pythonTool,
      platform: toolchain.currentTargetKey(),
    },
    pythonVersion: marker.python,
  });

  for (const check of report.checks) {
    console.log(
      `${check.ok ? 'ok  ' : 'fail'}  ${check.label}: ${check.detail}`,
    );
  }

  process.exitCode = report.ok ? 0 : 1;
}

async function runPython(toolchain, args) {
  let backend;

  try {
    backend = await toolchain.resolveActiveBackend(paths.backendRoot);
  } catch (error) {
    fail(`cannot resolve ${paths.backendRoot}: ${error.message}`);
  }

  if (backend === null) {
    fail(
      `backend is not provisioned: missing active.json under ${paths.backendRoot}`,
    );
  }

  if (!existsSync(backend.venvPython)) {
    fail(
      `no interpreter at ${backend.venvPython}; run: npm run python -- --setup`,
    );
  }

  // The user is talking to Python, so hand it the terminal: no buffering, no
  // captured output, and the exit code is the one to propagate.
  const result = spawnSync(backend.venvPython, args, { stdio: 'inherit' });

  process.exitCode = result.status ?? 1;
}

const args = process.argv.slice(2);
const toolchain = await loadToolchain();
const paths = await loadPaths(toolchain);

if (args[0] === '--setup') {
  try {
    await setup(toolchain);
  } catch (error) {
    fail(`setup failed: ${error.code ?? ''} ${error.message}`);
  }
} else if (args[0] === '--doctor') {
  await doctor(toolchain);
} else if (args[0] === '--clean') {
  await clean(toolchain);
} else if (args.length === 0) {
  console.error(
    'usage: npm run python -- --setup | --doctor | --clean | <python arguments...>',
  );
  process.exitCode = 1;
} else {
  await runPython(toolchain, args);
}
