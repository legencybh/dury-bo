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
  var isNew = form.dataset.new === '1';
  var kgNote = document.getElementById('kgNote');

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
    else if (k === 'pax') { q.value = pax() || ''; q.dataset.auto = '1'; }
    else if (k === 'manpower') q.value = manpower() || '';
    else q.value = 1;
  }
  // Durian Selection: at least one durian, and enough kg for the guests. A new enquiry cannot be saved before that.
  function checkDurians() {
    var durians = kind('durian');
    if (!durians.length || !kgNote) return;
    var picked = durians.filter(function (r) { return box(r).checked; });
    var need = round2(pax() * kgPerPax);
    var kg = durianKg();
    // An even split is rounded to 0.01 kg per durian: 33.33 x 3 is enough for 100.
    var ok = picked.length > 0 && need > 0 && kg + 0.01 * picked.length >= need;
    var n1 = function (n) { return Math.round(n * 10) / 10; };
    var rule = pax() + ' pax × ' + kgPerPax + ' kg';
    var short = Math.max(0.1, n1(need - kg));
    var msg;
    if (!pax()) msg = EN ? 'Minimum ' + kgPerPax + ' kg per pax. Fill in Pax first to see the total.' : '每人最少 ' + kgPerPax + ' kg。先填人数，就会算出总数。';
    else if (!picked.length) msg = EN ? 'Need ' + need + ' kg (' + rule + '). Tick at least 1 durian and the kg is filled in for you.' : '需要 ' + need + ' kg（' + rule + '）。最少勾 1 种榴莲，kg 会自动填好。';
    else if (!ok) msg = EN ? 'Need ' + need + ' kg (' + rule + '). Now ' + n1(kg) + ' kg, ' + short + ' kg short.' : '需要 ' + need + ' kg（' + rule + '）。现在 ' + n1(kg) + ' kg，还差 ' + short + ' kg。';
    else msg = EN ? 'Need ' + need + ' kg (' + rule + '). Now ' + n1(kg) + ' kg, enough.' : '需要 ' + need + ' kg（' + rule + '）。现在 ' + n1(kg) + ' kg，够了。';
    if (kgNote.textContent !== msg) kgNote.textContent = msg;
    kgNote.classList.toggle('ok', ok);
    kgNote.classList.toggle('short', pax() > 0 && !ok);
    // The browser shows this message at the first durian and stops the save.
    if (isNew) durians.forEach(function (r, i) { qty(r).setCustomValidity(i === 0 && !ok ? msg : ''); });
  }
  // New enquiry: one of the two dates is enough, and our own store needs no venue details.
  function required(input, on) {
    input.required = on;
    var star = input.closest('label').querySelector('.req');
    if (star) star.hidden = !on;
  }
  function checkEvent() {
    if (!isNew) return;
    required(form.elements.event_date, !form.elements.event_date_text.value.trim());
    var inStore = form.elements.setting.value === 'instore';
    Array.prototype.forEach.call(form.querySelectorAll('[data-onsite]'), function (i) { required(i, !inStore); });
  }
  function refresh() {
    rows.forEach(function (r) { r.classList.toggle('on', box(r).checked); });
    checkDurians();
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
  // Amounts filled in for you follow the number of guests; amounts you typed yourself stay.
  paxInput.addEventListener('input', function () {
    fillDurians();
    kind('pax').forEach(function (r) {
      if (box(r).checked && (!Number(qty(r).value) || qty(r).dataset.auto === '1')) { qty(r).value = pax() || ''; qty(r).dataset.auto = '1'; }
    });
    refresh();
  });
  form.elements.event_date_text.addEventListener('input', checkEvent);
  form.elements.setting.addEventListener('change', checkEvent);
  // Ticked from a customer's email without an amount: suggest one, as if ticked by hand.
  rows.filter(function (r) { return r.dataset.fill; }).forEach(fillDefault);
  refresh();
  checkEvent();
  // Coming back with the browser's Back button: it puts the earlier answers back.
  window.addEventListener('pageshow', function () { refresh(); checkEvent(); });
})();
