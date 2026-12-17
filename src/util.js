'use strict';

// Small helpers shared by routes.
function num(v, fallback = null) {
  if (v === undefined || v === null || String(v).trim() === '') return fallback;
  const n = Number(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : fallback;
}

function str(v) {
  const s = v === undefined || v === null ? '' : String(v).trim();
  return s === '' ? null : s;
}

function list(v) {
  if (v === undefined || v === null) return [];
  if (Array.isArray(v)) return v;
  if (typeof v === 'object') return Object.values(v);
  return [v];
}

function int(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

// Malaysian numbers: 012-345 6789 -> 60123456789.
function waPhone(phone) {
  const raw = String(phone || '').trim();
  let p = raw.replace(/\D/g, '');
  if (!p) return '';
  if (!raw.startsWith('+') && p.startsWith('0')) p = '6' + p; // local number
  else if (!raw.startsWith('+') && !p.startsWith('6')) p = '60' + p; // "12-214 8856"
  return p;
}

module.exports = { waPhone, num, str, list, int };
