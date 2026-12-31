/* Live totals and row editing on the quotation page. */
(function () {
  var Q = window.QUOTE;
  var EN = document.documentElement.lang === 'en';
  function L(zh, en) { return EN ? en : zh; }
  var table = document.querySelector('#items tbody');
  if (!table) return;
  var n = table.rows.length + 100;

  function num(v) { var x = parseFloat(String(v || '').replace(/,/g, '')); return isFinite(x) ? x : 0; }
  function fmt(v) { return (Math.round(v * 100) / 100).toLocaleString('en-MY', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

  // Durian under the target margin: Owners see it while typing. Sales get it from the server after saving.
  function showLow(tr, price, cost, section) {
    var el = tr.querySelector('.lowprice');
    if (el) el.hidden = !(section !== 'C' && price > 0 && cost !== '' && (price - num(cost)) / price * 100 < Q.targets[tr.dataset.group] - 1e-9);
  }

  function recalc() {
    var subtotal = 0, cost = 0, kg = 0, foodServices = 0;
    Array.prototype.forEach.call(table.rows, function (tr) {
      var rm = tr.querySelector('.rm');
      var qty = num(tr.querySelector('.qty').value);
      var price = num(tr.querySelector('.price').value);
      var amount = Math.round(qty * price * 100) / 100;
      tr.querySelector('.amount').textContent = fmt(amount);
      tr.classList.toggle('removed', !!(rm && rm.checked));
      if (rm && rm.checked) return;
      subtotal += amount;
      var desc = tr.querySelector('input[name$="[description]"]').value;
      var section = tr.querySelector('select').value;
      if (section !== 'C' && !/^Transport/i.test(desc)) foodServices += amount;
      var c = tr.querySelector('.cost');
      if (c) showLow(tr, price, c.value, section);
      if (c && c.value !== '') cost += qty * num(c.value);
      if (tr.dataset.group && tr.querySelector('.unit').value === 'kg') kg += qty;
    });
    var total = Math.round((subtotal - num(document.getElementById('discount').value)) * 100) / 100;
    document.getElementById('subtotal').textContent = fmt(subtotal);
    document.getElementById('total').textContent = fmt(total);
    document.getElementById('words').textContent = window.Money.amountInWords(total);
    if (Q.seeCost) {
      document.getElementById('tcost').textContent = fmt(cost);
      document.getElementById('margin').textContent = fmt(total - cost) + ' (' + (total ? Math.round((total - cost) * 1000 / total) / 10 : 0) + '%)';
    }
    document.getElementById('kgNow').textContent = Math.round(kg * 100) / 100;
    document.getElementById('kgSug').textContent = Math.round(num(document.getElementById('pax').value) * Q.kgPerPax * 100) / 100;
    document.getElementById('cutters').textContent = Math.max(1, Math.ceil(kg / Q.cutterMax));
    var hint = document.getElementById('transportHint');
    if (hint) {
      hint.textContent = foodServices > Q.transport.threshold
        ? L('总价超过 RM', 'Total over RM') + Q.transport.threshold.toLocaleString() + L('：Transport & Workmanship 建议 RM', ': Transport & Workmanship suggested RM') + Q.transport.largeMin + '–' + Q.transport.largeMax
        : L('总价 RM', 'Total under RM') + Q.transport.threshold.toLocaleString() + L(' 以下：Transport 默认 RM', ': Transport default RM') + Q.transport.small;
    }
    return foodServices;
  }

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  // Durian grades of a line (Owners only): shares in kg or %, the average cost follows. The customer never sees them.
  function mixHtml(i, value) {
    return '<div class="mix"><input type="hidden" name="items[' + i + '][grade_mix]" value="' + esc(value || '') + '" class="mixval"><button type="button" class="link small mixsum"></button><div class="mixbox" hidden>' +
      Q.gradeKeys.map(function (g) {
        var m = new RegExp('(?:^|,)' + g + ':([\\d.]+)').exec(value || '');
        return '<label>' + L(g + ' 果', 'Grade ' + g) + ' <input data-g="' + g + '" value="' + (m ? m[1] : '') + '" inputmode="decimal"' + (Q.editCost ? '' : ' disabled') + '></label>';
      }).join('') + '<small></small></div></div>';
  }
  function showMix(tr) {
    var box = tr.querySelector('.mix');
    if (!box) return;
    var used = [], total = 0;
    box.querySelectorAll('[data-g]').forEach(function (el) { var v = num(el.value); if (v > 0) { used.push([el.dataset.g, v]); total += v; } });
    var qty = num(tr.querySelector('.qty').value);
    box.querySelector('.mixsum').textContent = used.length
      ? used.map(function (u) { return u[0] + ' ' + Math.round(qty * u[1] / total * 10) / 10 + 'kg'; }).join(' · ')
      : L('+ 果级', '+ Grades');
    return { used: used, total: total };
  }
  function changeMix(tr) {
    var m = showMix(tr);
    var costs = Q.grades[tr.dataset.group] || {};
    var missing = m.used.filter(function (u) { return costs[u[0]] == null; }).map(function (u) { return u[0]; });
    tr.querySelector('.mixval').value = m.used.map(function (u) { return u[0] + ':' + u[1]; }).join(',');
    if (m.used.length && !missing.length) {
      tr.querySelector('.cost').value = Math.round(m.used.reduce(function (s, u) { return s + u[1] * costs[u[0]]; }, 0) / m.total * 100) / 100;
    }
    tr.querySelector('.mix small').textContent = missing.length
      ? L('还没有这个果级的进价：', 'No daily cost yet for grade: ') + missing.join(', ')
      : L('填 kg 或 % 都可以', 'Enter kg or %');
    recalc();
  }
  table.addEventListener('click', function (e) {
    var b = e.target.closest('.mixsum');
    if (b) { var x = b.parentNode.querySelector('.mixbox'); x.hidden = !x.hidden; }
  });
  table.addEventListener('input', function (e) {
    if (e.target.matches('.mix [data-g]')) changeMix(e.target.closest('tr'));
    else if (e.target.matches('.qty')) showMix(e.target.closest('tr'));
    else if (e.target.matches('.price') && !Q.seeCost) { var low = e.target.parentNode.querySelector('.lowprice'); if (low) low.hidden = true; }
  });

  function addRow(p) {
    var i = n++;
    var tr = document.createElement('tr');
    tr.dataset.group = p.cost_group || '';
    var price = p.price || 0;
    var qtyVal = p.qty === 0 ? 0 : (p.qty || 1);
    tr.innerHTML =
      '<td><input type="hidden" name="items[' + i + '][product_id]" value="' + esc(p.id || '') + '">' +
      '<select name="items[' + i + '][section]">' + ['A', 'B', 'C'].map(function (s) { return '<option' + (s === p.section ? ' selected' : '') + '>' + s + '</option>'; }).join('') + '</select></td>' +
      '<td><input name="items[' + i + '][description]" value="' + esc(p.name) + '" class="grow">' +
      '<textarea name="items[' + i + '][details]" rows="1" class="details grow" placeholder="' + L('印在项目下面的说明（可留空）', 'Notes printed under the item (optional)') + '">' + esc(p.details || '') + '</textarea></td>' +
      '<td><input name="items[' + i + '][qty]" value="' + esc(qtyVal) + '" class="qty num" size="6"></td>' +
      '<td><input name="items[' + i + '][unit]" value="' + esc(p.unit || '') + '" size="5" class="unit"></td>' +
      '<td><input name="items[' + i + '][unit_price]" value="' + esc(price) + '" class="price num" size="8">' + (p.cost_group ? '<small class="lowprice" hidden>' + L('不够目标利润', 'Below target margin') + '</small>' : '') + '</td>' +
      (Q.seeCost ? '<td class="owner"><input name="items[' + i + '][unit_cost]" value="' + esc(p.cost == null ? '' : p.cost) + '" class="cost num" size="7"' + (Q.editCost ? '' : ' readonly') + '>' + (p.cost_group ? mixHtml(i, p.grade_mix) : '') + '</td>' : '') +
      '<td class="num amount"></td>' +
      '<td class="rowact"><button type="button" class="small split" title="' + L('同一个项目分两行，各用不同价钱', 'Split this item into two lines with different prices') + '">' + L('拆行', 'Split') + '</button> <label class="check small"><input type="checkbox" name="items[' + i + '][remove]" value="1" class="rm"> ' + L('删', 'Delete') + '</label></td>';
    if (p.after) p.after.after(tr); else table.appendChild(tr);
    recalc();
    showMix(tr);
    tr.querySelector('.qty').focus();
  }

  if (Q.editable) {
    document.getElementById('quoteForm').addEventListener('input', recalc);
    document.getElementById('quoteForm').addEventListener('change', recalc);
    // Buttons that leave the page (Edit Customer Details, Send Quotation ...): warn when there are changes that are not saved yet.
    var dirty = false;
    document.getElementById('quoteForm').addEventListener('input', function () { dirty = true; });
    document.getElementById('quoteForm').addEventListener('click', function (e) { if (e.target.closest('.split, #addTransport')) dirty = true; });
    document.getElementById('picker').addEventListener('change', function () { dirty = true; });
    document.querySelectorAll('a[data-unsaved]').forEach(function (a) {
      a.addEventListener('click', function (e) { if (dirty && !confirm(a.dataset.unsaved)) e.preventDefault(); });
    });
    // WhatsApp opens in a new tab; this page then shows the quotation as sent.
    var wa = document.getElementById('sendWhatsapp');
    if (wa) wa.addEventListener('submit', function (e) {
      if (dirty && !confirm(wa.dataset.unsaved)) return e.preventDefault();
      setTimeout(function () { location.reload(); }, 1500);
    });
    document.getElementById('picker').addEventListener('change', function () {
      var v = this.value;
      this.value = '';
      if (!v) return;
      if (v === 'custom') return addRow({ name: '', section: 'A', unit: 'pcs', price: 0 });
      var p = Q.products.find(function (x) { return String(x.id) === v; });
      var pax = num(document.getElementById('pax').value);
      var qty = 1;
      if (p.cost_group && p.unit === 'kg') qty = pax * Q.kgPerPax;
      else if (/Mineral Water/i.test(p.name)) qty = pax;
      addRow(Object.assign({}, p, { qty: qty }));
    });
    // 拆行: same item on two lines (e.g. Musang King at two prices). Quantity is split in half.
    table.addEventListener('click', function (e) {
      var btn = e.target.closest('.split');
      if (!btn) return;
      var tr = btn.closest('tr');
      var val = function (sel) { var el = tr.querySelector(sel); return el ? el.value : ''; };
      var qty = num(val('.qty'));
      var half = Math.round(qty / 2 * 100) / 100;
      tr.querySelector('.qty').value = Math.round((qty - half) * 100) / 100;
      addRow({
        after: tr, id: val('input[name$="[product_id]"]'), section: val('select'), name: val('input[name$="[description]"]'),
        details: '', qty: half, unit: val('.unit'), price: num(val('.price')), cost: tr.querySelector('.cost') ? val('.cost') : null,
        cost_group: tr.dataset.group, grade_mix: val('.mixval'),
      });
    });
    var t = document.getElementById('addTransport');
    if (t) t.addEventListener('click', function () {
      var fs = recalc();
      var large = fs > Q.transport.threshold;
      var name = large ? 'Transport & Workmanship' : 'Transport';
      var p = Q.products.find(function (x) { return x.name === name; }) || { name: name, section: 'B', unit: 'lot' };
      addRow(Object.assign({}, p, { qty: 1, price: large ? Q.transport.largeMin : Q.transport.small }));
      t.remove();
    });
  }
  recalc();
  Array.prototype.forEach.call(table.rows, showMix);
})();
