'use strict';
// Chinese is the source language: every UI string is written in Chinese and wrapped in t().
// English comes from src/i18n/en.json, keyed by the Chinese text.
// Keys with {name} placeholders also match longer strings built at run time,
// e.g. "{n} 张报价明天到期。" matches "2 张报价明天到期。". {x} may hold a list (，；、), others may not.
const EN = require('../i18n/en.json');

const LANGS = ['zh', 'en'];
const CJK = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;

function fill(s, vars) {
  if (!vars || typeof vars !== 'object') return s;
  return s.replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? vars[k] : m));
}

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Patterns: keys with placeholders, longest first.
const PATTERNS = Object.keys(EN)
  .filter((k) => /\{\w+\}/.test(k) && /[^{}\w\s]/.test(k.replace(/\{\w+\}/g, '')))
  .sort((a, b) => b.length - a.length)
  .map((k) => {
    const names = [];
    const src = k.split(/(\{\w+\})/).map((part) => {
      const m = part.match(/^\{(\w+)\}$/);
      // {x} takes anything; other placeholders stop at Chinese list separators.
      if (m) { names.push(m[1]); return m[1] === 'x' ? '([\\s\\S]*?)' : '([^，；、]*?)'; }
      return escRe(part);
    }).join('');
    return { re: new RegExp('^' + src + '$'), names, en: EN[k] };
  });

function toEnglish(s, depth) {
  if (Object.prototype.hasOwnProperty.call(EN, s)) return EN[s];
  if (!CJK.test(s)) return s;
  if (depth < 3) {
    for (const p of PATTERNS) {
      const m = s.match(p.re);
      if (!m) continue;
      const vars = {};
      p.names.forEach((n, i) => { vars[n] = toEnglish(m[i + 1], depth + 1); });
      return fill(p.en, vars);
    }
  }
  // Unknown text (often something a user typed) is left exactly as it is.
  return s;
}

function translator(lang) {
  if (lang !== 'en') return (s, vars) => (s == null ? '' : fill(String(s), vars));
  return (s, vars) => {
    if (s == null) return '';
    return fill(toEnglish(String(s), 0), vars);
  };
}

function pickLang(v) { return LANGS.includes(v) ? v : 'zh'; }

module.exports = { translator, pickLang, LANGS, EN };
