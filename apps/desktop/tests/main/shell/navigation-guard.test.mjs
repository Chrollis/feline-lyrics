import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  guardShellContents,
  isAllowedShellNavigation,
} from '../../../src/main/shell/navigation-guard.ts';

const APP_ORIGIN = 'app://bundle';
const DEV_ORIGIN = 'http://localhost:5173';
const ORIGINS = { appOrigin: APP_ORIGIN, devOrigin: DEV_ORIGIN };

test('allows the packaged shell origin', () => {
  assert.equal(
    isAllowedShellNavigation(`${APP_ORIGIN}/index.html`, ORIGINS),
    true,
  );
  assert.equal(
    isAllowedShellNavigation(`${APP_ORIGIN}/bootstrap.html?attempt=2`, ORIGINS),
    true,
  );
});

test('allows the renderer dev origin only when it is configured', () => {
  assert.equal(
    isAllowedShellNavigation(`${DEV_ORIGIN}/index.html`, ORIGINS),
    true,
  );
  assert.equal(
    isAllowedShellNavigation(`${DEV_ORIGIN}/bootstrap.html`, {
      appOrigin: APP_ORIGIN,
      devOrigin: null,
    }),
    false,
  );
});

test('rejects external, plugin and invalid urls', () => {
  const rejected = [
    'https://example.com/',
    'http://localhost:9999/index.html',
    'plugin://felyrics.media/index.html',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'not a url',
    '',
  ];

  for (const url of rejected) {
    assert.equal(
      isAllowedShellNavigation(url, ORIGINS),
      false,
      `expected ${JSON.stringify(url)} to be rejected`,
    );
  }
});

function fakeContents() {
  let windowOpenHandler = null;
  const navigateListeners = [];

  return {
    setWindowOpenHandler(handler) {
      windowOpenHandler = handler;
    },
    on(event, listener) {
      assert.equal(event, 'will-navigate');
      navigateListeners.push(listener);
    },
    openWindow() {
      assert.notEqual(windowOpenHandler, null);

      return windowOpenHandler();
    },
    navigate(url) {
      assert.equal(navigateListeners.length, 1);
      let prevented = false;

      navigateListeners[0](
        {
          preventDefault() {
            prevented = true;
          },
        },
        url,
      );

      return prevented;
    },
  };
}

test('denies window.open and blocks navigation away from the shell', () => {
  const contents = fakeContents();

  guardShellContents(contents, ORIGINS);

  assert.deepEqual(contents.openWindow(), { action: 'deny' });

  assert.equal(contents.navigate(`${APP_ORIGIN}/index.html`), false);
  assert.equal(contents.navigate(`${DEV_ORIGIN}/index.html`), false);

  assert.equal(contents.navigate('https://example.com/'), true);
  assert.equal(contents.navigate('plugin://felyrics.media/index.html'), true);
  assert.equal(contents.navigate('not a url'), true);
});
