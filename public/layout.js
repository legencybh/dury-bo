/* Sidebar collapse, dark mode and dropdowns in the top bar. */
(function () {
  var root = document.documentElement;
  var mobile = function () { return window.matchMedia('(max-width: 900px)').matches; };
  function save(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }

  var toggle = document.getElementById('sbToggle');
  var scrim = document.getElementById('sbScrim');
  if (toggle) toggle.addEventListener('click', function () {
    if (mobile()) { root.classList.toggle('sb-open'); return; }
    var mini = root.classList.toggle('sb-mini');
    save('sidebar', mini ? 'mini' : 'full');
  });
  if (scrim) scrim.addEventListener('click', function () { root.classList.remove('sb-open'); });

  var theme = document.getElementById('themeToggle');
  if (theme) theme.addEventListener('click', function () {
    var dark = root.dataset.theme !== 'dark';
    if (dark) root.dataset.theme = 'dark'; else delete root.dataset.theme;
    save('theme', dark ? 'dark' : 'light');
  });

  // Only one dropdown open at a time; click outside closes it.
  var drops = document.querySelectorAll('details.tb-drop');
  drops.forEach(function (d) {
    d.addEventListener('toggle', function () {
      if (d.open) drops.forEach(function (o) { if (o !== d) o.open = false; });
    });
  });
  document.addEventListener('click', function (e) {
    drops.forEach(function (d) { if (d.open && !d.contains(e.target)) d.open = false; });
  });
  // In the mini sidebar, a group with a submenu opens the full sidebar.
  document.querySelectorAll('details.sb-group > summary').forEach(function (s) {
    s.addEventListener('click', function () {
      if (root.classList.contains('sb-mini') && !mobile()) { root.classList.remove('sb-mini'); save('sidebar', 'full'); }
    });
  });
})();

/* Desktop notifications (Web Push) from the bell. */
(function () {
  var btn = document.getElementById('pushBtn');
  if (!btn || !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return;
  var csrf = btn.dataset.csrf;
  function post(url, data) {
    data._csrf = csrf;
    return fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
      .then(function (r) { return r.json(); });
  }
  function keyBytes(b64) {
    var s = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64.length + 3) % 4));
    var a = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) a[i] = s.charCodeAt(i);
    return a;
  }
  var reg = null, sub = null;
  function show() {
    btn.hidden = false;
    if (Notification.permission === 'denied') { btn.textContent = btn.dataset.denied; btn.disabled = true; return; }
    btn.textContent = sub ? btn.dataset.on : btn.dataset.off;
  }
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(function (r) {
    reg = r;
    return r.pushManager.getSubscription();
  }).then(function (s) {
    sub = s;
    // Keep the server's copy fresh (also links this browser to whoever is logged in now).
    if (sub) post('/push/subscribe', { subscription: sub.toJSON() });
    show();
  }).catch(function () {});

  btn.addEventListener('click', function (e) {
    e.preventDefault();
    if (sub) {
      post('/push/test', { endpoint: sub.endpoint }).then(function () { btn.textContent = btn.dataset.sent; setTimeout(show, 2500); });
      return;
    }
    Notification.requestPermission().then(function (p) {
      if (p !== 'granted') { show(); return null; }
      return fetch('/push/key', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (k) {
        return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(k.key) });
      }).then(function (s) {
        sub = s;
        return post('/push/subscribe', { subscription: s.toJSON() });
      }).then(function () { return post('/push/test', { endpoint: sub.endpoint }); }).then(show);
    }).catch(function () { btn.textContent = btn.dataset.fail; });
  });

  // Logging out stops this browser's notifications for that person.
  document.querySelectorAll('form[action="/logout"]').forEach(function (f) {
    f.addEventListener('submit', function (e) {
      if (!sub || f.dataset.done) return;
      e.preventDefault();
      var go = function () { f.dataset.done = '1'; f.submit(); };
      var s = sub;
      post('/push/unsubscribe', { endpoint: s.endpoint }).then(function () { return s.unsubscribe(); }).then(go, go);
    });
  });
})();
