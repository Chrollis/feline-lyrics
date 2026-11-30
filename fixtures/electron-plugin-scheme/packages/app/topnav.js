'use strict';
(function () {
  var params = new URLSearchParams(location.search);
  var sandboxed = params.get('sandbox') !== '0';
  var results = {
    phase: 'topnav',
    sandboxed: sandboxed,
    topLocation: location.href,
    topLocationAfter: null,
    attempt: null,
    navigated: false,
    done: false,
  };
  window.__SPIKE_RESULTS__ = results;

  window.addEventListener('message', function (event) {
    var data = event.data || {};
    if (data.type === 'topnav-attempt') {
      results.attempt = {
        origin: event.origin,
        threw: data.threw,
        name: data.name || null,
        message: data.message || null,
      };
    }
  });

  var frame = document.createElement('iframe');
  frame.id = 'topnav-frame';
  if (sandboxed) frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
  frame.src = 'plugin://spike/topnav.html';
  document.body.appendChild(frame);

  setTimeout(function () {
    results.topLocationAfter = location.href;
    results.navigated = location.href !== results.topLocation;
    results.done = true;
  }, 2000);
})();
