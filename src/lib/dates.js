'use strict';

const TZ = 'Asia/Kuala_Lumpur';

// Today's date (YYYY-MM-DD) in Malaysia time.
function today(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function parse(d) {
  const [y, m, day] = String(d).slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, day));
}

function iso(dt) {
  return dt.toISOString().slice(0, 10);
}

function addDays(d, n) {
  const dt = parse(d);
  dt.setUTCDate(dt.getUTCDate() + n);
  return iso(dt);
}

// Move n working days (Mon-Fri) from d; negative n goes back. Public holidays are not counted.
function addWorkingDays(d, n) {
  const dt = parse(d);
  const step = n < 0 ? -1 : 1;
  let left = Math.abs(n);
  while (left > 0) {
    dt.setUTCDate(dt.getUTCDate() + step);
    const wd = dt.getUTCDay();
    if (wd !== 0 && wd !== 6) left--;
  }
  return iso(dt);
}

function addYears(d, n) {
  const dt = parse(d);
  dt.setUTCFullYear(dt.getUTCFullYear() + n);
  return iso(dt);
}

function addMonths(d, n) {
  const dt = parse(d);
  dt.setUTCMonth(dt.getUTCMonth() + n);
  return iso(dt);
}

// Next 1st of the given month (1-12) strictly after `from`.
function nextMonthStart(month, from) {
  const f = parse(from);
  let y = f.getUTCFullYear();
  let candidate = `${y}-${String(month).padStart(2, '0')}-01`;
  if (candidate <= from) candidate = `${y + 1}-${String(month).padStart(2, '0')}-01`;
  return candidate;
}

function isValidDate(d) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) && !Number.isNaN(parse(d).getTime());
}

function display(d) {
  if (!d) return '';
  const dt = parse(d);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${dt.getUTCDate()} ${months[dt.getUTCMonth()]} ${dt.getUTCFullYear()}`;
}

function displayZh(d) {
  if (!d) return '';
  const dt = parse(d);
  return `${dt.getUTCFullYear()}年${dt.getUTCMonth() + 1}月${dt.getUTCDate()}日`;
}

function weekday(d) {
  return ['日', '一', '二', '三', '四', '五', '六'][parse(d).getUTCDay()];
}

module.exports = { today, parse, iso, addDays, addWorkingDays, addYears, addMonths, nextMonthStart, isValidDate, display, displayZh, weekday };
