// Invoices & Payments pop-ups: message for acc, copy, file picking, and coming back after WhatsApp opens.
(function () {
  var dlg = document.getElementById('payDlg'); if (!dlg) return;
  var back = dlg.dataset.back;
  function close() { location.href = back; }
  dlg.addEventListener('mousedown', function (e) { if (e.target === dlg) dlg.dataset.down = '1'; else delete dlg.dataset.down; });
  dlg.addEventListener('click', function (e) { if (e.target === dlg && dlg.dataset.down) close(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });

  document.querySelectorAll('form[data-confirm]').forEach(function (f) {
    f.addEventListener('submit', function (e) { if (!confirm(f.dataset.confirm)) e.preventDefault(); });
  });

  // Message to acc about a payment: follows the amount, date, method and reference until someone edits it by hand.
  var pf = document.getElementById('paidForm');
  if (pf) {
    var msg = pf.elements.text, edited = false;
    var money = function (n) { return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };
    var fill = function () {
      if (edited) return;
      var amount = Number(pf.elements.amount.value) || 0, d = pf.elements.paid_date.value, m = pf.elements.method, ref = pf.elements.reference.value.trim();
      var date = d ? new Date(d + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
      var vars = { amount: money(amount), date: date, how: ', ' + m.options[m.selectedIndex].dataset.en + (ref ? ', ref ' + ref : ''), left: money(Math.max(0, Number(msg.dataset.left) - amount)) };
      msg.value = msg.dataset.tpl.replace(/\{(amount|date|how|left)\}/g, function (x, k) { return vars[k]; });
    };
    msg.addEventListener('input', function () { edited = true; });
    pf.addEventListener('input', fill); pf.addEventListener('change', fill); fill();
  }

  // Copy: the text must really be on the clipboard before the request is recorded.
  document.querySelectorAll('[data-copy]').forEach(function (b) {
    b.addEventListener('click', function (e) {
      if (b.dataset.done) return;
      e.preventDefault();
      var ta = b.form.elements.text;
      var ok = function () { b.dataset.done = '1'; b.click(); };
      var old = function () { ta.select(); if (document.execCommand('copy')) ok(); else alert(b.dataset.fail); };
      if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(ta.value).then(ok, old); else old();
    });
  });

  // WhatsApp opens in a new tab; this tab goes back to the list, where the new status shows.
  document.querySelectorAll('form').forEach(function (f) {
    f.addEventListener('submit', function (e) {
      var b = e.submitter;
      if (f.dataset.busy) { e.preventDefault(); return; }
      f.dataset.busy = '1';
      if (b && b.hasAttribute('data-away')) setTimeout(function () {
        var left = false, go = function () { if (!left) { left = true; close(); } };
        window.addEventListener('focus', go); setTimeout(go, 4000);
      }, 300);
    });
  });

  // Files: checked here first, photos made smaller (a phone photo is several MB), then sent as base64 with the form.
  document.querySelectorAll('.drop').forEach(function (box) {
    var input = box.querySelector('input[type=file]'), data = box.querySelector('[name=file_data]'), name = box.querySelector('[name=file_name]');
    var title = box.querySelector('b'), note = box.querySelector('small'), pick = box.querySelector('.btn'), form = box.closest('form');
    function bad(text) { data.value = ''; name.value = ''; box.classList.remove('has'); box.classList.add('bad'); note.textContent = text; }
    function done(file, url) {
      data.value = url; name.value = file.name; box.classList.add('has'); box.classList.remove('bad');
      title.textContent = file.name; pick.textContent = pick.dataset.change; note.textContent = Math.max(1, Math.round(url.length * 0.75 / 1024)) + ' KB';
    }
    function read(file) { return new Promise(function (ok, no) { var r = new FileReader(); r.onload = function () { ok(r.result); }; r.onerror = no; r.readAsDataURL(file); }); }
    function shrink(url) {
      return new Promise(function (ok, no) {
        var im = new Image();
        im.onerror = no;
        im.onload = function () {
          var k = Math.min(1, 1800 / Math.max(im.width, im.height)), c = document.createElement('canvas');
          c.width = Math.round(im.width * k); c.height = Math.round(im.height * k);
          var g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(im, 0, 0, c.width, c.height);
          ok(c.toDataURL('image/jpeg', 0.85));
        };
        im.src = url;
      });
    }
    function setBusy(on) { form.querySelectorAll('.dlg-f button').forEach(function (b) { b.disabled = on; }); }
    async function take(file) {
      if (!file) return;
      if (!/^(application\/pdf|image\/jpeg|image\/png)$/.test(file.type)) return bad(box.dataset.type);
      var photo = file.type !== 'application/pdf';
      if (file.size > (photo ? 25 : 5) * 1024 * 1024) return bad(box.dataset.big);
      setBusy(true);
      try {
        var url = await read(file);
        if (photo && file.size > 600 * 1024) url = await shrink(url);
        done(file, url);
      } catch (e) { bad(box.dataset.type); } finally { setBusy(false); }
    }
    input.addEventListener('change', function () { take(input.files[0]); });
    box.addEventListener('dragover', function (e) { e.preventDefault(); box.classList.add('over'); });
    box.addEventListener('dragleave', function () { box.classList.remove('over'); });
    box.addEventListener('drop', function (e) { e.preventDefault(); box.classList.remove('over'); take(e.dataTransfer.files[0]); });
  });
})();
