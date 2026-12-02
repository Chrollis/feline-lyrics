// Build the workspace packages in dependency order. npm workspaces does not
// topologically sort, so the root pre-scripts call this one list instead of
// repeating the chain. A package line is added when the package is created.

import { spawnSync } from 'node:child_process';

const packages = [
  '@felyrics/toolchain',
  '@felyrics/plugin-api',
  '@felyrics/plugin-manifest',
  '@felyrics/plugin-transport',
  '@felyrics/backend-protocol',
  '@felyrics/plugin-discovery',
  '@felyrics/backend-client',
  '@felyrics/plugin-runner',
  '@felyrics/plugin-lifecycle',
  '@felyrics/host',
  '@felyrics/media',
];

const windows = process.platform === 'win32';

function npmRun(args) {
  const npmExecPath = process.env.npm_execpath;

  // Under an npm script, reuse the npm that started this process: node plus its
  // npm-cli.js avoids a second PATH lookup and picks the same npm version.
  if (npmExecPath !== undefined && npmExecPath !== '') {
    return spawnSync(process.execPath, [npmExecPath, ...args], {
      stdio: 'inherit',
    });
  }

  // A direct `node scripts/build-packages.mjs` has no npm to reuse. Windows
  // starts the .cmd shim through cmd.exe instead of spawn's shell option,
  // which avoids Node's DEP0190 warning about shell arguments.
  if (windows) {
    return spawnSync(
      process.env.ComSpec ?? 'cmd.exe',
      ['/d', '/s', '/c', 'npm.cmd', ...args],
      { stdio: 'inherit' },
    );
  }

  return spawnSync('npm', args, { stdio: 'inherit' });
}

for (const pkg of packages) {
  console.log(`build ${pkg}`);

  const result = npmRun(['run', 'build', '-w', pkg]);

  if (result.error !== undefined) {
    console.error(`build ${pkg} failed: ${result.error.message}`);
    process.exit(1);
  }

  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}
