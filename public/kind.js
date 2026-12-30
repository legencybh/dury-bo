(function () {
  var f = document.getElementById('enquiryForm');
  var corp = [].slice.call(f.querySelectorAll('[data-corp]'));
  var sets = [].slice.call(f.querySelectorAll('.kind-types'));
  // Everything below the choice waits until Corporate or Personal is picked.
  var rest = [].slice.call(f.children).slice([].indexOf.call(f.children, document.getElementById('step2')));
  function toggle(el, on) { el.hidden = !on; [].forEach.call(el.querySelectorAll('input,select,textarea'), function (i) { i.disabled = !on; }); }
  // "Other ..." asks what the event is; the example fits the group.
  var other = document.getElementById('kindOther');
  var EG = { Corporate: 'e.g. Charity Gala, Client Appreciation Night', Private: 'e.g. Baby Full Moon, Housewarming' };
  function showOther() {
    var r = f.querySelector('[name=event_type]:checked:not(:disabled)');
    toggle(other, !!(r && EG[r.value]));
    if (r && EG[r.value]) other.querySelector('textarea').placeholder = EG[r.value];
  }
  function show() {
    var k = f.querySelector('[name=event_kind]:checked');
    k = k && k.value;
    rest.forEach(function (el) { if (el.tagName !== 'SCRIPT') el.hidden = !k; });
    corp.forEach(function (el) { toggle(el, k === 'corporate'); });
    sets.forEach(function (el) { toggle(el, k === el.dataset.kind); });
    showOther();
  }
  f.addEventListener('change', function (e) { if (e.target.name === 'event_kind') show(); else if (e.target.name === 'event_type') showOther(); });
  show();
})();
