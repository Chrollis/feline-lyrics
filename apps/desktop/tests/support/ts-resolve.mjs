import { existsSync } from 'node:fs';

const JS = '.js';
const TS = '.ts';

/**
 * Resolve a relative `./foo.js` specifier to its sibling `foo.ts` when the
 * `.js` file does not exist and the `.ts` file does. Everything else goes to
 * the default resolver, including failures.
 */
export function resolve(specifier, context, nextResolve) {
  const isRelative = specifier.startsWith('./') || specifier.startsWith('../');
  if (
    context.parentURL === undefined ||
    !isRelative ||
    !specifier.endsWith(JS)
  ) {
    return nextResolve(specifier, context);
  }

  const source = new URL(specifier, context.parentURL);
  if (existsSync(source)) {
    return nextResolve(specifier, context);
  }

  const candidate = new URL(
    `${specifier.slice(0, -JS.length)}${TS}`,
    context.parentURL,
  );
  if (existsSync(candidate)) {
    return { url: candidate.href, shortCircuit: true };
  }

  return nextResolve(specifier, context);
}
