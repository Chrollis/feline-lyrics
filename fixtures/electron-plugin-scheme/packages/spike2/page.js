'use strict';
(function () {
  var out = {
    type: 'spike2',
    key: 'spike-secret',
    value: null,
    storageKeys: [],
    ownSetGet: null,
    error: null,
  };
  try {
    out.value = localStorage.getItem('spike-secret');
    out.storageKeys = Object.keys(localStorage);
    try {
      localStorage.setItem('spike2-own', 'ok');
      out.ownSetGet = localStorage.getItem('spike2-own') === 'ok';
    } catch (e) {
      out.ownSetGet = false;
      out.error = e.name + ': ' + e.message;
    }
  } catch (e) {
    out.error = e.name + ': ' + e.message;
  }
  try {
    parent.postMessage(out, '*');
  } catch (e) {
    // Nothing more this throwaway page can report.
  }
})();
