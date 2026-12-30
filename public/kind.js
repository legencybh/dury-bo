// Enquiry form Step 1: Corporate or Personal decides which event types and customer details are asked for.
// Hidden boxes are switched off, so they are neither required nor saved.
(function () {
  var form = document.getElementById('enquiryForm');
  if (!form) return;
  var isNew = form.dataset.new === '1';
  var all = function (sel, el) { return Array.prototype.slice.call((el || form).querySelectorAll(sel)); };
  var corp = all('[data-corp]');
  var sets = all('[data-kind-types]');
  var other = document.getElementById('kindOther');
  var guest = form.elements.guest_type;
  var FAMILY = '家庭亲友';
  var kids = Array.prototype.slice.call(form.children);
  // On a new enquiry the other steps wait until the group is chosen.
  var later = isNew ? kids.slice(kids.indexOf(document.getElementById('step2'))) : [];

  function toggle(el, on) {
    el.hidden = !on;
    all('input,select,textarea', el).forEach(function (i) { i.disabled = !on; });
  }
  function kind() { var k = form.querySelector('[name=event_kind]:checked'); return k ? k.value : ''; }
  // An older personal enquiry can hold a company: keep showing it, so saving does not drop it.
  var keepCompany = !isNew && corp.some(function (el) { return all('input,textarea', el).some(function (i) { return i.value.trim(); }); });

  function showOther() {
    var r = form.querySelector('[name=event_type]:checked:not(:disabled)');
    var on = !!(r && r.dataset.other);
    toggle(other, on);
    if (on) other.querySelector('textarea').placeholder = r.dataset.other;
  }
  // Saved without choosing the type: a red message beside the label, until one is chosen.
  function typeError(set, on) { set.classList.toggle('bad', on); set.querySelector('.types-error').hidden = !on; }
  sets.forEach(function (set) { set.addEventListener('invalid', function () { typeError(set, true); }, true); });
  function show() {
    var k = kind();
    sets.forEach(function (set) { typeError(set, false); });
    later.forEach(function (el) { el.hidden = !k; });
    corp.forEach(function (el) { toggle(el, k !== 'personal' || keepCompany); });
    sets.forEach(function (el) { toggle(el, el.dataset.kindTypes === k); });
    showOther();
  }
  // Personal events are for family and friends; it can still be changed.
  function fillGuest() {
    if (kind() === 'personal' && !guest.value) { guest.value = FAMILY; guest.dataset.auto = '1'; }
    else if (kind() === 'corporate' && guest.dataset.auto === '1') { guest.value = ''; guest.dataset.auto = ''; }
  }
  guest.addEventListener('change', function () { guest.dataset.auto = ''; });
  form.addEventListener('change', function (e) {
    if (e.target.name === 'event_kind') { keepCompany = false; show(); fillGuest(); }
    else if (e.target.name === 'event_type') { sets.forEach(function (set) { typeError(set, false); }); showOther(); }
  });
  show();
  if (isNew) fillGuest();
  // Coming back with the browser's Back button: it puts the earlier choices back.
  window.addEventListener('pageshow', show);
})();
