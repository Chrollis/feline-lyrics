/* global document, window */

'use strict';

const VERSION = 1;

const statusLine = document.getElementById('status');
const answer = document.getElementById('answer');

let port = null;
let nextId = 1;
const pending = new Map();

function showStatus(text, isError) {
  statusLine.textContent = text;
  statusLine.className = isError ? 'error' : '';
}

function request(method, params) {
  return new Promise((resolve, reject) => {
    const id = nextId;

    nextId += 1;
    pending.set(id, { resolve, reject });
    port.postMessage({
      v: VERSION,
      kind: 'request',
      id,
      capability: 'plugin.call',
      method,
      params,
    });
  });
}

function onPortMessage(event) {
  const reply = event.data;

  if (
    typeof reply !== 'object' ||
    reply === null ||
    reply.v !== VERSION ||
    reply.kind !== 'response'
  ) {
    return;
  }

  const waiter = pending.get(reply.id);

  if (waiter === undefined) {
    return;
  }

  pending.delete(reply.id);

  if (reply.ok === true) {
    waiter.resolve(reply.result);
  } else {
    waiter.reject(reply.error);
  }
}

window.addEventListener('message', (event) => {
  const message = event.data;

  if (
    typeof message !== 'object' ||
    message === null ||
    message.v !== VERSION ||
    message.kind !== 'init' ||
    event.source !== window.parent ||
    !Array.isArray(event.ports) ||
    event.ports.length === 0
  ) {
    return;
  }

  port = event.ports[0];
  port.onmessage = onPortMessage;
  port.start();
  port.postMessage({ v: VERSION, kind: 'ready', token: message.token });
  showStatus('Bridge ready. Calling fixtures.echo/ping...', false);

  request('ping', {}).then(
    (result) => {
      showStatus('Bridge ready. Ping answered.', false);
      answer.textContent = JSON.stringify(result, null, 2);
    },
    (error) => {
      const code =
        typeof error === 'object' && error !== null ? error.code : '';
      const text =
        typeof error === 'object' && error !== null ? error.message : '';

      showStatus(`Ping failed: ${code}: ${text}`, true);
    },
  );
});

window.parent.postMessage({ v: VERSION, kind: 'hello' }, '*');
