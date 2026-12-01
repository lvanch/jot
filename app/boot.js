// Shows a startup failure on screen. A phone has no console, and a dead mic with no message can't be diagnosed
// (#14). Loaded first, as a classic script; main.js sets window.__jotReady once the mic is wired up.
(function () {
  var STALL_MS = 10000;
  function show(text) {
    if (window.__jotReady) return;
    var el = document.getElementById('status');
    if (el) el.textContent = text;
  }
  window.addEventListener('error', function (e) {
    show('Jot hit a problem starting: ' + (e.message || 'unknown error'));
  });
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason;
    show('Jot hit a problem starting: ' + ((r && r.message) || String(r)));
  });
  setTimeout(function () {
    show('Jot didn’t finish starting. Close it and open it again.');
  }, STALL_MS);
})();
