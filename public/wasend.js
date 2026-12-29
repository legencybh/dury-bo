/* "Send on WhatsApp" on the quotation page: the customer gets the PDF file, not a link.
   WhatsApp links can only carry text, so:
   - phone: share the PDF and the message through the phone's own share menu, then record it as sent;
   - computer: download the PDF and open the chat with the message typed in; the last step is dropping the PDF in. */
(function () {
  var form = document.getElementById('waForm');
  var dialog = document.getElementById('waDialog');
  if (!form || !dialog || !dialog.showModal) return;
  var d = form.dataset;

  function dirty() { return !!(window.QUOTE && window.QUOTE.isDirty && window.QUOTE.isDirty()); }

  function download() {
    var a = document.createElement('a');
    a.href = d.pdf;
    a.download = d.file;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  // Sharing files: phones and tablets only. On a computer the share window cannot open the right chat.
  function canShareFiles() {
    if (!window.matchMedia('(pointer: coarse)').matches || !navigator.canShare) return false;
    try { return navigator.canShare({ files: [new File(['x'], 'x.pdf', { type: 'application/pdf' })] }); } catch (e) { return false; }
  }

  // The share menu must open right after the tap, so the PDF is fetched when the page opens.
  var phone = canShareFiles();
  var file = null;
  function load() {
    return fetch(d.pdf, { credentials: 'same-origin' }).then(function (r) {
      if (!r.ok || !/pdf/.test(r.headers.get('content-type') || '')) throw new Error('PDF ' + r.status);
      return r.blob();
    }).then(function (b) { file = new File([b], d.file, { type: 'application/pdf' }); });
  }
  if (phone) load().catch(function () {});

  function share() {
    navigator.share({ files: [file], text: d.text }).then(function () {
      var i = document.createElement('input');
      i.type = 'hidden'; i.name = 'shared'; i.value = '1';
      form.appendChild(i);
      form.target = '';
      form.submit();
    }).catch(function (e) {
      if (e && e.name === 'AbortError') return; // closed the share menu: nothing was sent
      phone = false; // sharing does not work here: the next tap downloads the PDF and opens the chat
      alert(d.again);
    });
  }

  form.addEventListener('submit', function (e) {
    if (dirty() && !confirm(d.unsaved)) { e.preventDefault(); return; }
    if (phone) {
      e.preventDefault();
      if (file) return share();
      load().catch(function () { phone = false; }).then(function () { alert(d.again); });
      return;
    }
    download(); // the form itself opens WhatsApp in a new tab
    dialog.showModal();
  });
  // Show the new status (Sent) once the person is done here, but never throw away unsaved changes.
  dialog.addEventListener('close', function () { if (!dirty()) location.reload(); });
})();
