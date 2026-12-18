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
