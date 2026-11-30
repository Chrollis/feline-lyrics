'use strict';
(function () {
  var results = {
    phase: 'app',
    pluginFrameLoaded: false,
    spike2FrameLoaded: false,
    hello: null,
    portReady: null,
    spike2: null,
    details: null,
    initSent: null,
    wasmNegativeControl: null,
    errors: [],
    other: [],
    done: false,
  };
  window.__SPIKE_RESULTS__ = results;

  var tokenBytes = new Uint8Array(16);
  crypto.getRandomValues(tokenBytes);
  var token = Array.prototype.map
    .call(tokenBytes, function (b) {
      return ('0' + b.toString(16)).slice(-2);
    })
    .join('');

  function finish() {
    if (results.done) return;
    results.done = true;
    results.finishedAt = new Date().toISOString();
  }

  window.addEventListener('message', function (event) {
    var data = event.data || {};
    if (data.type === 'hello') {
      results.hello = {
        origin: event.origin,
        expected: 'plugin://spike',
        match: event.origin === 'plugin://spike',
        checks: data.checks || null,
        url: data.url || null,
      };
      var channel = new MessageChannel();
      channel.port1.onmessage = function (ev) {
        var message = ev.data || {};
        results.portReady = {
          type: message.type,
          tokenMatches: message.token === token,
          initOrigin: message.initOrigin || null,
          initOriginMatchesApp: message.initOriginMatchesApp === true,
          tokenPresent: message.tokenPresent === true,
          pluginChecksEcho: message.checks || null,
        };
      };
      try {
        event.source.postMessage({ type: 'init', token: token }, event.origin, [channel.port2]);
        results.initSent = { targetOrigin: event.origin, tokenLength: token.length };
      } catch (e) {
        results.errors.push('init postMessage failed: ' + e.name + ': ' + e.message);
      }
    } else if (data.type === 'details') {
      results.details = data.details || null;
    } else if (data.type === 'spike2') {
      results.spike2 = {
        origin: event.origin,
        key: data.key,
        value: data.value,
        storageKeys: data.storageKeys,
        ownSetGet: data.ownSetGet,
        error: data.error || null,
        originOk: event.origin === 'plugin://spike2',
      };
    } else {
      results.other.push({ origin: event.origin, type: data.type });
    }
  });

  function createFrame(id, src, sandbox) {
    var frame = document.createElement('iframe');
    frame.id = id;
    frame.src = src;
    if (sandbox) frame.setAttribute('sandbox', sandbox);
    frame.addEventListener('load', function () {
      results[id + 'Loaded'] = true;
    });
    frame.addEventListener('error', function () {
      results[id + 'Error'] = true;
    });
    document.body.appendChild(frame);
    return frame;
  }

  createFrame('pluginFrame', 'plugin://spike/index.html', 'allow-scripts allow-same-origin');
  createFrame('spike2Frame', 'plugin://spike2/page.html', 'allow-scripts allow-same-origin');

  // Negative control: the app page CSP has script-src 'self' and no wasm-unsafe-eval.
  // Compiling the same tiny module here must be refused, which is what makes the
  // plugin page's success evidence for 'wasm-unsafe-eval'.
  var TINY_WASM_HEX =
    '0061736d0100000001070160027f7f017f030201000707010361646400000a09010700200020016a0b';
  function hexToBytes(hex) {
    var bytes = new Uint8Array(hex.length / 2);
    for (var i = 0; i < bytes.length; i += 1) {
      bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
    }
    return bytes;
  }
  WebAssembly.instantiate(hexToBytes(TINY_WASM_HEX), {})
    .then(function (module) {
      results.wasmNegativeControl = {
        blocked: false,
        note: 'unexpectedly compiled under the app CSP',
        add: module.instance.exports.add(2, 3),
      };
    })
    .catch(function (e) {
      results.wasmNegativeControl = { blocked: true, name: e.name, message: e.message };
    });

  var deadline = setTimeout(finish, 8000);
  var poll = setInterval(function () {
    if (results.portReady && results.details && results.spike2) {
      clearInterval(poll);
      clearTimeout(deadline);
      finish();
    }
  }, 100);
})();
