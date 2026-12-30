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
  // Jimmy's rule: 1000 pax need 2-3 cleaners. Other sizes follow the same ratio, rounded up.
  function cleaners() {
    var n = pax();
    return n ? { min: Math.ceil(n * 2 / 1000), max: Math.ceil(n * 3 / 1000) } : null;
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
    else if (k === 'cleaner') { if (pax()) q.value = cleaners().max; q.dataset.auto = '1'; }
    else q.value = 1;
  }
  // Suggestions under Durian Selection and Fruits & Desserts, worked out from the pax. They never stop a save.
  function say(el, msg) { if (el && el.textContent !== msg) el.textContent = msg; }
  function showHints() {
    var n = pax();
    var n1 = function (x) { return Math.round(x * 10) / 10; };
    var msg;
    if (!n) msg = EN ? 'Suggested: about ' + kgPerPax + ' kg per pax. Fill in Pax to see the total.' : '建议：每人大约 ' + kgPerPax + ' kg。填了人数就会算出总数。';
    else msg = EN ? 'Suggested: ' + round2(n * kgPerPax) + ' kg for ' + n + ' pax (about ' + kgPerPax + ' kg per pax).' : '建议：' + n + ' 人准备 ' + round2(n * kgPerPax) + ' kg（每人大约 ' + kgPerPax + ' kg）。';
    if (n && kind('durian').some(function (r) { return box(r).checked; })) {
      // An even split is rounded to 0.01 kg per durian, so a tiny gap does not count.
      var kg = n1(durianKg()), gap = n1(durianKg() - n * kgPerPax);
      if (EN) msg += ' Selected: ' + kg + ' kg' + (gap ? ' (' + Math.abs(gap) + ' kg ' + (gap < 0 ? 'less' : 'more') + ').' : '.');
      else msg += '已选：' + kg + ' kg' + (gap ? '（' + (gap < 0 ? '少 ' : '多 ') + Math.abs(gap) + ' kg）。' : '。');
    }
    say(document.getElementById('kgNote'), msg);
    say(document.getElementById('paxNote'), EN ? 'When you tick an item, the quantity is set to the number of pax' + (n ? ' (' + n + ')' : '') + '. You can change it.'
      : '勾选后，数量会自动填成人数' + (n ? '（' + n + '）' : '') + '，可以自己改。');
  }
  function showCleaners() {
    var n = pax(), c = cleaners();
    if (!c) return say(document.getElementById('cleanNote'), EN ? 'Suggested: 2-3 cleaners for 1000 pax.' : '建议：1000 人需要 2-3 位 Cleaner。');
    var range = c.min === c.max ? c.max : c.min + '-' + c.max;
    say(document.getElementById('cleanNote'), EN ? 'Suggested: ' + range + (c.max === 1 ? ' cleaner' : ' cleaners') + ' for ' + n + ' pax' + (n === 1000 ? '.' : ' (2-3 for 1000 pax).')
      : '建议：' + n + ' 人需要 ' + range + ' 位 Cleaner' + (n === 1000 ? '。' : '（1000 人 2-3 位）。'));
  }
  // One of the two dates is enough, and our own store needs no venue details. An existing enquiry only shows the marks.
  function required(input, on) {
    input.required = on && isNew;
    var star = input.closest('label').querySelector('.req');
    if (star) star.hidden = !on;
  }
  function checkEvent() {
    required(form.elements.event_date, !form.elements.event_date_text.value.trim());
    var inStore = form.elements.setting.value === 'instore';
    Array.prototype.forEach.call(form.querySelectorAll('[data-onsite]'), function (i) { required(i, !inStore); });
  }
  function refresh() {
    rows.forEach(function (r) { r.classList.toggle('on', box(r).checked); });
    showHints();
    showCleaners();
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
    kind('cleaner').forEach(function (r) {
      if (box(r).checked && pax() && (!Number(qty(r).value) || qty(r).dataset.auto === '1')) { qty(r).value = cleaners().max; qty(r).dataset.auto = '1'; }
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
