/* Pages for the small lists inside a page (a customer's enquiries, a price list, the cost history).
   Every record is already on the page; this only shows 10 at a time. The big lists get their pages from
   the server (views/partials/pager.ejs). Left alone: tables you type in, tables with data-nopager. */
(function () {
  var me = document.currentScript, SIZE = 10;
  function make(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; }
  document.querySelectorAll('table.data').forEach(function (table) {
    var card = table.closest('.tablecard');
    if (!table.tHead || table.hasAttribute('data-nopager') || (card && card.querySelector('.pager'))) return;
    if (table.querySelector('input:not([type=hidden]), select, textarea')) return;
    var rows = [];
    Array.prototype.forEach.call(table.tBodies, function (b) { Array.prototype.push.apply(rows, b.rows); });
    rows = rows.filter(function (r) { return !r.querySelector('td[colspan]'); });
    if (!rows.length) return;
    if (!card) { card = make('div', 'tablecard inner'); table.parentNode.insertBefore(card, table); card.appendChild(table); }

    var pages = Math.ceil(rows.length / SIZE), page = 1;
    var bar = make('div', 'pager'), info = make('span', 'muted'), nav = make('nav', 'pager-links');
    nav.setAttribute('aria-label', me.dataset.nav);
    bar.appendChild(info); bar.appendChild(nav); card.appendChild(bar);
    function button(text, to, label) {
      var off = to < 1 || to > pages, on = text === String(page);
      var b = make(off || on ? 'span' : 'button', 'btn' + (off ? ' off' : on ? ' primary' : ''), text);
      if (off) b.setAttribute('aria-hidden', 'true');
      else if (on) b.setAttribute('aria-current', 'page');
      else { b.type = 'button'; if (label) { b.title = label; b.setAttribute('aria-label', label); } b.addEventListener('click', function () { page = to; show(); }); }
      nav.appendChild(b);
    }
    function show() {
      rows.forEach(function (r, i) { r.hidden = i < (page - 1) * SIZE || i >= page * SIZE; });
      info.textContent = me.dataset.info.replace('{a}', (page - 1) * SIZE + 1).replace('{b}', Math.min(page * SIZE, rows.length)).replace('{n}', rows.length);
      nav.textContent = '';
      var nums = [];
      for (var i = 1; i <= pages; i++) if (pages <= 5 || i === 1 || i === pages || Math.abs(i - page) <= 1) nums.push(i);
      button('‹', page - 1, me.dataset.prev);
      nums.forEach(function (n, i) { if (i && n - nums[i - 1] > 1) nav.appendChild(make('span', 'pager-gap', '…')); button(String(n), n); });
      button('›', page + 1, me.dataset.next);
    }
    show();
  });
})();
