'use strict';
(function () {
  var checks = {};

  try {
    checks.locationOrigin = { value: location.origin };
  } catch (e) {
    checks.locationOrigin = { error: e.name + ': ' + e.message };
  }

  try {
    var secret = 'spike-' + Date.now() + '-' + Math.random().toString(16).slice(2);
    localStorage.setItem('spike-secret', secret);
    var readBack = localStorage.getItem('spike-secret');
    checks.localStorage = { setGet: readBack === secret, key: 'spike-secret', readBack: readBack };
  } catch (e) {
    checks.localStorage = { setGet: false, error: e.name + ': ' + e.message };
  }

  try {
    var parentBody = parent.document.body;
    checks.parentDocument = {
      threw: false,
      note: 'parent.document was readable',
      bodyTag: parentBody ? parentBody.tagName : null,
    };
  } catch (e) {
    checks.parentDocument = { threw: true, name: e.name, message: e.message };
  }

  checks.top = { topIsNotSelf: window.top !== window, topIsParent: window.top === window.parent };

  function send(data) {
    try {
      parent.postMessage(data, '*');
    } catch (e) {
      checks.errors = (checks.errors || []).concat(['postMessage: ' + e.name + ': ' + e.message]);
    }
  }

  // Hello is sent before the slower WebAssembly/fetch details so the handshake
  // is not delayed by them.
  send({ type: 'hello', checks: checks, url: location.href });

  window.addEventListener('message', function (event) {
    var data = event.data || {};
    if (data.type !== 'init') return;
    var port = event.ports && event.ports[0];
    if (!port) {
      send({ type: 'init-without-port', origin: event.origin });
      return;
    }
    port.postMessage({
      type: 'ready',
      token: data.token,
      initOrigin: event.origin,
      initOriginMatchesApp: event.origin === 'app://bundle',
      tokenPresent: typeof data.token === 'string' && data.token.length > 0,
      checks: checks,
    });
  });

  async function wasmCheck() {
    var out = { streaming: null, fallback: null };
    try {
      var head = await fetch('tiny.wasm');
      out.status = head.status;
      out.contentType = head.headers.get('content-type');
      if (typeof WebAssembly.instantiateStreaming === 'function') {
        try {
          var streamingResponse = await fetch('tiny.wasm');
          var streaming = await WebAssembly.instantiateStreaming(streamingResponse, {});
          var streamingAdd = streaming.instance.exports.add(2, 3);
          out.streaming = { add: streamingAdd, ok: streamingAdd === 5 };
        } catch (e) {
          out.streaming = { ok: false, name: e.name, message: e.message };
        }
      } else {
        out.streaming = { ok: false, name: 'Unsupported', message: 'instantiateStreaming is missing' };
      }
      var bytesResponse = await fetch('tiny.wasm');
      var bytes = await bytesResponse.arrayBuffer();
      var fallback = await WebAssembly.instantiate(bytes, {});
      var fallbackAdd = fallback.instance.exports.add(2, 3);
      out.fallback = { add: fallbackAdd, ok: fallbackAdd === 5 };
    } catch (e) {
      out.error = e.name + ': ' + e.message;
    }
    return out;
  }

  async function fetchCheck(pathname) {
    try {
      var response = await fetch(pathname);
      var headers = {};
      response.headers.forEach(function (value, key) {
        headers[key] = value;
      });
      return {
        path: pathname,
        status: response.status,
        contentType: headers['content-type'] || null,
        nosniff: headers['x-content-type-options'] || null,
      };
    } catch (e) {
      return { path: pathname, error: e.name + ': ' + e.message };
    }
  }

  async function traversalChecks() {
    var attempts = ['/../outside.txt', '/..%2Foutside.txt', '/%2e%2e/outside.txt', '/..%5Coutside.txt'];
    var out = [];
    for (var i = 0; i < attempts.length; i += 1) {
      var result = await fetchCheck(attempts[i]);
      result.expected = 404;
      out.push(result);
    }
    return out;
  }

  Promise.all([wasmCheck(), fetchCheck('normal.txt'), traversalChecks()]).then(function (values) {
    var details = {
      wasm: values[0],
      normal: values[1],
      traversalFromRenderer: values[2],
      connectSrcSelfProvenBy: 'same-origin fetch of tiny.wasm and normal.txt from plugin://spike',
    };
    window.__SPIKE_PLUGIN_DETAILS__ = details;
    send({ type: 'details', details: details, url: location.href });
  });
})();
