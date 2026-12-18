// Enquiry form: tick a row to put it on the quote; sensible quantities are filled in for you.
(function () {
  var form = document.getElementById('enquiryForm');
  if (!form) return;
  var EN = document.documentElement.lang === 'en';
  var kgPerPax = Number(form.dataset.kgPerPax) || 2;
  var cutterMax = Number(form.dataset.cutterMax) || 150;
  var crewPax = Number(form.dataset.crewPax) || 50;
  var paxInput = document.getElementById('pax');
  var rows = Array.prototype.slice.call(form.querySelectorAll('label.pick'));

  function pax() { return Number(paxInput.value) || 0; }
  function round2(n) { return Math.round(n * 100) / 100; }
  function box(row) { return row.querySelector('input[type=checkbox]'); }
  function qty(row) { return row.querySelector('.pick-qty'); }
  function kind(k) { return rows.filter(function (r) { return r.dataset.kind === k; }); }

  function durianKg() {
    return kind('durian').filter(function (r) { return box(r).checked; })
      .reduce(function (s, r) { return s + (Number(qty(r).value) || 0); }, 0);
  }
  function manpower() {
    var kg = durianKg() || pax() * kgPerPax;
    if (!pax() && !kg) return 0;
    var cutters = Math.max(1, Math.ceil(kg / cutterMax));
    var crew = Math.max(1, Math.ceil(pax() / crewPax));
    return cutters + crew + 1;
  }
  // Split the suggested total evenly over the ticked durians whose kg was filled in for you
  // (or is empty); kg you typed yourself is kept.
  function fillDurians() {
    if (!pax()) return;
    var picked = kind('durian').filter(function (r) { return box(r).checked; });
    var auto = picked.filter(function (r) { return !Number(qty(r).value) || qty(r).dataset.auto === '1'; });
    if (!auto.length) return;
    var typed = picked.filter(function (r) { return auto.indexOf(r) < 0; })
      .reduce(function (s, r) { return s + (Number(qty(r).value) || 0); }, 0);
    var left = pax() * kgPerPax - typed;
    if (left <= 0) return;
    var each = round2(left / auto.length);
    auto.forEach(function (r) { qty(r).value = each; qty(r).dataset.auto = '1'; });
  }
  function fillDefault(row) {
    var q = qty(row);
    var k = row.dataset.kind;
    if (k === 'durian') return fillDurians();
    if (Number(q.value)) return;
    else if (k === 'pax') q.value = pax() || '';
    else if (k === 'manpower') q.value = manpower() || '';
    else q.value = 1;
  }
  function refresh() {
    rows.forEach(function (r) { r.classList.toggle('on', box(r).checked); });
    var kg = round2(durianKg());
    var sug = pax() * kgPerPax;
    var kgNow = document.getElementById('kgNow');
    if (kgNow) kgNow.textContent = EN
      ? (pax() ? 'Suggested ' + sug + ' kg, ticked now ' + kg + ' kg.' : (kg ? 'Ticked now ' + kg + ' kg.' : ''))
      : (pax() ? '建议 ' + sug + ' kg，现在勾了 ' + kg + ' kg。' : (kg ? '现在勾了 ' + kg + ' kg。' : ''));
    var man = document.getElementById('manNow');
    if (man) man.textContent = manpower() ? (EN ? 'Suggested now: ' + manpower() + ' people.' : '现在建议 ' + manpower() + ' 人。') : '';
  }

  rows.forEach(function (r) {
    box(r).addEventListener('change', function () {
      if (box(r).checked) fillDefault(r);
      else if (r.dataset.kind === 'durian' && qty(r).dataset.auto === '1') { qty(r).value = ''; fillDurians(); }
      refresh();
    });
    // Typing a quantity ticks the row.
    qty(r).addEventListener('input', function () {
      qty(r).dataset.auto = '';
      if (Number(qty(r).value) && !box(r).checked) box(r).checked = true;
      refresh();
    });
  });
  paxInput.addEventListener('input', refresh);

  // Picking a known customer brings in their billing address.
  var name = document.getElementById('companyName');
  var addr = document.getElementById('companyAddress');
  if (name && addr) {
    name.addEventListener('change', function () {
      var known = (window.COMPANY_ADDR || {})[name.value.trim().toLowerCase()];
      if (known && !addr.value.trim()) addr.value = known;
    });
  }
  refresh();
})();
