/* global document, window */

'use strict';

const VERSION = 1;

const elements = {
  status: document.getElementById('status'),
  source: document.getElementById('source'),
  meta: document.getElementById('meta'),
  frames: document.getElementById('frames'),
  audio: document.getElementById('audio'),
  pick: document.getElementById('pick'),
  probe: document.getElementById('probe'),
  framesButton: document.getElementById('frames-button'),
  decode: document.getElementById('decode'),
};

const videoButtons = [elements.probe, elements.framesButton, elements.decode];

let port = null;
let nextId = 1;
const pending = new Map();
let path = null;
let shots = [];
let busy = true;

function setStatus(text, isError) {
  elements.status.textContent = text;
  elements.status.className = isError ? 'status status-error' : 'status';
}

function setBusy(value) {
  busy = value;
  elements.pick.disabled = busy;
  for (const button of videoButtons) {
    button.disabled = busy || path === null;
  }
}

function describe(error) {
  if (error === null || typeof error !== 'object') {
    return 'The request failed.';
  }

  const code =
    typeof error.code === 'string' ? error.code : 'protocol/bad-request';
  const message =
    typeof error.message === 'string' ? error.message : 'The request failed.';

  return code + ': ' + message;
}

function call(method, params) {
  return new Promise((resolve, reject) => {
    if (port === null) {
      reject({
        code: 'protocol/bad-request',
        message: 'The app is not connected.',
      });
      return;
    }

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
  const data = event.data;

  if (data === null || typeof data !== 'object' || data.kind !== 'response') {
    return;
  }

  const entry = pending.get(data.id);

  if (entry === undefined) {
    return;
  }

  pending.delete(data.id);
  if (data.ok === true) {
    entry.resolve(data.result);
  } else {
    entry.reject(data.error);
  }
}

window.addEventListener('message', (event) => {
  if (event.source !== window.parent || port !== null) {
    return;
  }

  const data = event.data;

  if (data === null || typeof data !== 'object') {
    return;
  }

  if (data.v !== VERSION || data.kind !== 'init') {
    return;
  }

  const channel = event.ports[0];

  if (channel === undefined) {
    return;
  }

  port = channel;
  port.onmessage = onPortMessage;
  port.start();
  port.postMessage({ v: VERSION, kind: 'ready', token: data.token });
  setBusy(false);
  setStatus('Connected to the app.');
});

function syncFrames() {
  const images = elements.frames.querySelectorAll('img');
  let current = null;
  const time = elements.audio.currentTime;

  for (const image of images) {
    const at = Number(image.dataset.at);

    if (Number.isFinite(at) && at <= time + 0.001) {
      current = image;
    }
  }

  for (const image of images) {
    image.classList.toggle('active', image === current);
  }
}

function renderFrames() {
  elements.frames.replaceChildren();

  for (const shot of shots) {
    if (shot === null || typeof shot !== 'object') {
      continue;
    }

    if (typeof shot.url !== 'string') {
      continue;
    }

    const image = document.createElement('img');
    image.src = shot.url;
    image.alt =
      typeof shot.at === 'number'
        ? 'Frame at ' + shot.at.toFixed(2) + 's'
        : 'Frame';
    image.dataset.at = String(shot.at);
    image.loading = 'lazy';
    elements.frames.append(image);
  }

  syncFrames();
}

async function pickVideo() {
  setBusy(true);
  setStatus('Choosing a video...');

  try {
    const picked = await call('pick-video', {});

    if (typeof picked !== 'string' || picked === '') {
      setStatus('No video chosen.');
      return;
    }

    path = picked;
    shots = [];
    elements.frames.replaceChildren();
    elements.meta.textContent = '';
    elements.audio.pause();
    elements.audio.removeAttribute('src');
    elements.audio.hidden = true;
    elements.source.textContent = picked;
    setStatus('Video chosen.');
  } catch (error) {
    setStatus(describe(error), true);
  } finally {
    setBusy(false);
  }
}

async function probeVideo() {
  setBusy(true);
  setStatus('Probing the video...');

  try {
    const info = await call('video-probe', { path });

    elements.meta.textContent = JSON.stringify(info, null, 2);
    setStatus('Probed the video.');
  } catch (error) {
    setStatus(describe(error), true);
  } finally {
    setBusy(false);
  }
}

async function loadFrames() {
  setBusy(true);
  setStatus('Decoding frames...');

  try {
    const result = await call('video-frames', {
      path,
      start: 0,
      step: 0.5,
      count: 5,
    });

    shots = Array.isArray(result && result.frames) ? result.frames : [];
    renderFrames();
    elements.meta.textContent = JSON.stringify(
      {
        width: result && result.width,
        height: result && result.height,
        fps: result && result.fps,
      },
      null,
      2,
    );
    setStatus('Decoded ' + shots.length + ' frame(s).');
  } catch (error) {
    setStatus(describe(error), true);
  } finally {
    setBusy(false);
  }
}

async function decodeVideo() {
  setBusy(true);
  setStatus('Decoding the audio...');

  try {
    const result = await call('decode', { path });

    elements.meta.textContent = JSON.stringify(
      {
        sample_rate: result && result.sample_rate,
        layout: result && result.layout,
        channels: result && result.channels,
        frames: result && result.frames,
        duration: result && result.duration,
      },
      null,
      2,
    );

    if (result && typeof result.url === 'string') {
      elements.audio.src = result.url;
      elements.audio.hidden = false;
      elements.audio.play().catch(() => {
        setStatus('Audio is ready; press play.');
      });
      setStatus('Playing the decoded audio.');
    } else {
      setStatus('The decoded audio has no URL.', true);
    }
  } catch (error) {
    setStatus(describe(error), true);
  } finally {
    setBusy(false);
  }
}

elements.pick.addEventListener('click', () => {
  void pickVideo();
});
elements.probe.addEventListener('click', () => {
  void probeVideo();
});
elements.framesButton.addEventListener('click', () => {
  void loadFrames();
});
elements.decode.addEventListener('click', () => {
  void decodeVideo();
});
elements.audio.addEventListener('timeupdate', syncFrames);
elements.audio.addEventListener('loadedmetadata', syncFrames);

setStatus('Connecting to the app...');
window.parent.postMessage({ v: VERSION, kind: 'hello' }, '*');
