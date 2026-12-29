// Picking a known customer brings in their billing address, unless the address was typed by hand.
(function () {
  var name = document.getElementById('companyName');
  var addr = document.getElementById('companyAddress');
  if (!name || !addr) return;
  var filled = addr.value;
  name.addEventListener('change', function () {
    var known = (window.COMPANY_ADDR || {})[name.value.trim().toLowerCase()];
    if (known === undefined || (addr.value.trim() && addr.value !== filled)) return;
    addr.value = filled = known;
  });
})();
