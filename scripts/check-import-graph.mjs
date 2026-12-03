// Walk the utility process bundle and refuse to ship a control-plane or native
// dependency into it. Every file in the load-time graph of out/main/utility.js
// (static imports and literal dynamic imports) is checked for markers; computed
// dynamic imports are deliberately not followed. Every main-process bundle is
// also checked for a bare @felyrics/ import, which would mean a workspace
// package was left external.
//
// Markers are checked on comment-stripped code: a marker in a comment is not a
// dependency, and a marker in a string still fails closed.
//
// Run after `npm.cmd run build`.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MAIN_DIR = path.join(ROOT, 'apps', 'desktop', 'out', 'main');
const ENTRY = path.join(MAIN_DIR, 'utility.js');

const MARKERS = [
  'PluginHosts',
  'loadManifest',
  'resolveHostPaths',
  'BackendError',
  'ToolchainError',
  'koffi',
];

const FROM_SPECIFIER =
  /\b(?:import|export)\b[^;'"`]*?\bfrom\s*["']([^"']+)["']/g;
const SIDE_EFFECT_IMPORT = /\bimport\s*["']([^"']+)["']/g;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
const REQUIRE_CALL = /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;

/** Drops comments but keeps string contents, so a specifier still parses. */
function stripComments(text) {
  let result = '';
  let quote = '';
  let index = 0;

  while (index < text.length) {
    const character = text[index];
    const next = text[index + 1];

    if (quote !== '') {
      result += character;

      if (character === '\\') {
        result += next ?? '';
        index += 2;
        continue;
      }

      if (character === quote) {
        quote = '';
      }

      index += 1;
      continue;
    }

    if (character === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') {
        index += 1;
      }

      result += '\n';
      continue;
    }

    if (character === '/' && next === '*') {
      index += 2;

      while (
        index < text.length &&
        !(text[index] === '*' && text[index + 1] === '/')
      ) {
        index += 1;
      }

      index += 2;
      result += ' ';
      continue;
    }

    if (character === '"' || character === "'" || character === '`') {
      quote = character;
    }

    result += character;
    index += 1;
  }

  return result;
}

function capture(text, pattern) {
  return [...text.matchAll(pattern)].map((match) => match[1]);
}

/**
 * Specifiers that load code into the utility process: static imports and
 * literal dynamic imports. Computed dynamic imports stay unmatched and are
 * skipped. Expects comment-stripped code.
 */
function loadTimeSpecifiers(code) {
  return [
    ...capture(code, FROM_SPECIFIER),
    ...capture(code, SIDE_EFFECT_IMPORT),
    ...capture(code, DYNAMIC_IMPORT),
  ];
}

/** Every import/export/require specifier a bundle carries. */
function allSpecifiers(text) {
  const code = stripComments(text);

  return [
    ...capture(code, FROM_SPECIFIER),
    ...capture(code, SIDE_EFFECT_IMPORT),
    ...capture(code, DYNAMIC_IMPORT),
    ...capture(code, REQUIRE_CALL),
  ];
}

function isRelative(specifier) {
  return specifier.startsWith('./') || specifier.startsWith('../');
}

function resolveRelative(fromFile, specifier) {
  try {
    const url = new URL(specifier, pathToFileURL(fromFile));

    return url.protocol === 'file:' ? fileURLToPath(url) : null;
  } catch {
    return null;
  }
}

/** Every .js file under dir, recursively. */
function listJsFiles(dir) {
  const files = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      files.push(...listJsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      files.push(full);
    }
  }

  return files.sort();
}

function walkUtilityGraph(entry) {
  const checked = [];
  const failures = [];
  const queue = [entry];
  const seen = new Set();

  while (queue.length > 0) {
    const file = queue.shift();

    if (seen.has(file)) {
      continue;
    }

    seen.add(file);
    const relative = path.relative(ROOT, file);
    checked.push(relative);

    let text;

    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      failures.push(`${relative}: cannot read (${error.message})`);
      continue;
    }

    const code = stripComments(text);

    for (const marker of MARKERS) {
      if (new RegExp(`\\b${marker}\\b`).test(code)) {
        failures.push(`${relative}: marker ${marker}`);
      }
    }

    for (const specifier of loadTimeSpecifiers(code)) {
      if (!isRelative(specifier)) {
        continue;
      }

      const target = resolveRelative(file, specifier);

      if (
        target === null ||
        !existsSync(target) ||
        !statSync(target).isFile()
      ) {
        failures.push(`${relative}: cannot resolve ${specifier}`);
        continue;
      }

      queue.push(target);
    }
  }

  return { checked, failures };
}

function main() {
  if (!existsSync(ENTRY)) {
    console.error(
      `the utility bundle is missing: ${path.relative(ROOT, ENTRY)}; run \`npm.cmd run build\` first`,
    );
    process.exit(1);
  }

  const { checked, failures } = walkUtilityGraph(ENTRY);

  for (const file of checked) {
    console.log(`checked ${file}`);
  }

  for (const file of listJsFiles(MAIN_DIR)) {
    const relative = path.relative(ROOT, file);

    for (const specifier of allSpecifiers(readFileSync(file, 'utf8'))) {
      if (specifier.startsWith('@felyrics/')) {
        failures.push(`${relative}: bare specifier ${specifier}`);
      }
    }
  }

  if (failures.length > 0) {
    for (const failure of new Set(failures)) {
      console.error(failure);
    }

    process.exit(1);
  }

  console.log('import graph ok');
}

main();
