'use strict';

const ONES = ['', 'ONE', 'TWO', 'THREE', 'FOUR', 'FIVE', 'SIX', 'SEVEN', 'EIGHT', 'NINE',
  'TEN', 'ELEVEN', 'TWELVE', 'THIRTEEN', 'FOURTEEN', 'FIFTEEN', 'SIXTEEN', 'SEVENTEEN',
  'EIGHTEEN', 'NINETEEN'];
const TENS = ['', '', 'TWENTY', 'THIRTY', 'FORTY', 'FIFTY', 'SIXTY', 'SEVENTY', 'EIGHTY', 'NINETY'];
const SCALES = [[1e9, 'BILLION'], [1e6, 'MILLION'], [1e3, 'THOUSAND']];

function under100(n) {
  if (n < 20) return ONES[n];
  return TENS[Math.floor(n / 10)] + (n % 10 ? ' ' + ONES[n % 10] : '');
}

function under1000(n) {
  const h = Math.floor(n / 100);
  const r = n % 100;
  const parts = [];
  if (h) parts.push(ONES[h] + ' HUNDRED');
  if (r) parts.push((h ? 'AND ' : '') + under100(r));
  return parts.join(' ');
}

// Whole number to English words (British style, "AND" after hundred).
function integerToWords(n) {
  if (n === 0) return 'ZERO';
  const parts = [];
  let rest = n;
  for (const [value, name] of SCALES) {
    if (rest >= value) {
      parts.push(under1000(Math.floor(rest / value)) + ' ' + name);
      rest %= value;
    }
  }
  if (rest) {
    // e.g. 19,030 -> "NINETEEN THOUSAND AND THIRTY"
    parts.push((parts.length && rest < 100 ? 'AND ' : '') + under1000(rest));
  }
  return parts.join(' ');
}

// Round to sen (2 decimals) without float drift.
function toSen(amount) {
  return Math.round((Number(amount) || 0) * 100);
}

function round2(amount) {
  return toSen(amount) / 100;
}

// 19130 -> "RINGGIT MALAYSIA NINETEEN THOUSAND ONE HUNDRED AND THIRTY ONLY"
// 1250.5 -> "RINGGIT MALAYSIA ONE THOUSAND TWO HUNDRED AND FIFTY AND SEN FIFTY ONLY"
function amountInWords(amount) {
  const sen = toSen(amount);
  if (sen < 0) return 'NEGATIVE ' + amountInWords(-amount);
  const ringgit = Math.floor(sen / 100);
  const cents = sen % 100;
  let words = 'RINGGIT MALAYSIA ' + integerToWords(ringgit);
  if (cents) words += ' AND SEN ' + under100(cents);
  return words + ' ONLY';
}

function fmt(amount) {
  const n = round2(amount);
  return n.toLocaleString('en-MY', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

module.exports = { amountInWords, integerToWords, fmt, round2, toSen };
