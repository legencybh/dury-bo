// Add New Enquiry opened from an email: show which boxes came from the email and which the customer left out.
(function () {
  var el = document.getElementById('intakeData');
  var form = document.getElementById('enquiryForm');
  if (!el || !form) return;
  var data = JSON.parse(el.textContent);
  function note(box, cls, text) {
    // The event type is a row of buttons, not one box: the note goes under the row.
    var label = box && (box.closest ? box.closest('label') : (form.querySelector('[name="' + box[0].name + '"]:checked') || box[0]).closest('.kind-types'));
    if (!label || label.querySelector('.from-note')) return;
    label.classList.add(cls);
    var s = document.createElement('span');
    s.className = 'from-note'; s.textContent = text;
    label.appendChild(s);
    // Typed over: it is no longer the email's value.
    (box.closest ? box : label).addEventListener('input', function () { label.classList.remove(cls); s.remove(); }, { once: true });
  }
  data.filled.forEach(function (k) {
    var box = form.elements[k];
    if (box && box.value) note(box, 'from-mail', data.quotes[k] ? data.t.from + ' “' + data.quotes[k] + '”' : data.t.auto);
  });
  data.missing.forEach(function (k) { if (form.elements[k]) note(form.elements[k], 'mail-missing', data.t.missing); });
  if (data.missing.indexOf('durian') >= 0) {
    var d = document.getElementById('durianMissing');
    if (d) d.hidden = false;
  }
})();
