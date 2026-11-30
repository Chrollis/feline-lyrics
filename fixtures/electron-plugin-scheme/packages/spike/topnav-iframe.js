'use strict';
(function () {
  function report(extra) {
    try {
      parent.postMessage(Object.assign({ type: 'topnav-attempt' }, extra), '*');
    } catch (e) {
      // Nothing else to do: the parent will observe the unchanged top URL.
    }
  }

  report({ threw: false, message: 'before attempt' });
  try {
    window.top.location.href = 'app://bundle/navigated.html';
    report({ threw: false, message: 'assignment returned without throwing' });
  } catch (e) {
    report({ threw: true, name: e.name, message: e.message });
  }
})();
