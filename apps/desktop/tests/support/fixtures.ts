import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A fresh scratch directory that is removed when the test finishes, whether it
 * passed, failed or skipped. `prefix` names the directory in the OS temp root.
 */
export async function scratch(t, prefix = 'felyrics-') {
  const root = await mkdtemp(join(tmpdir(), prefix));

  t.onTestFinished(() => rm(root, { recursive: true, force: true }));

  return root;
}

/**
 * Writes `package.json` under `directory`, creating the directory when it does
 * not exist yet. `extra` adds or overrides manifest fields. Anything else a
 * package needs, such as `index.js`, is the caller's to write.
 */
export async function writePackage(directory, pkg, extra) {
  await mkdir(directory, { recursive: true });

  const document = extra === undefined ? pkg : { ...pkg, ...extra };

  await writeFile(join(directory, 'package.json'), JSON.stringify(document));
}
