// Event start/end time pickers. The deal keeps one text column (event_time, e.g. "8:30pm - 9:30pm")
// because the quotation PDF and the event page print it as is.
const SLOTS = [];
for (let m = 0; m < 24 * 60; m += 30) SLOTS.push(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);

function parts(v) {
  const [h, m] = v.split(':').map(Number);
  return { h12: h % 12 || 12, m: String(m).padStart(2, '0'), ap: h < 12 ? 'am' : 'pm' };
}
// "20:30" -> "8:30 PM" (shown in the dropdown)
const label = (v) => { const p = parts(v); return `${p.h12}:${p.m} ${p.ap.toUpperCase()}`; };
// "20:30" -> "8:30pm" (stored, printed on the quotation)
const short = (v) => { const p = parts(v); return `${p.h12}:${p.m}${p.ap}`; };
const valid = (v) => SLOTS.includes(v);

function toText(start, end) {
  const s = valid(start) ? short(start) : '';
  const e = valid(end) ? short(end) : '';
  return s && e ? `${s} - ${e}` : s || (e ? `until ${e}` : '');
}

// "8:30pm - 9:30pm" -> { start: '20:30', end: '21:30' }; null when the text is something else.
function parse(text) {
  if (!text) return { start: '', end: '' };
  const one = (s) => {
    const m = /^\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*$/i.exec(s || '');
    if (!m) return null;
    let h = Number(m[1]) % 12; if (m[3].toLowerCase() === 'pm') h += 12;
    const v = `${String(h).padStart(2, '0')}:${m[2] || '00'}`;
    return valid(v) ? v : null;
  };
  const until = /^\s*until\s+(.+)$/i.exec(text);
  if (until) { const e = one(until[1]); return e ? { start: '', end: e } : null; }
  const [a, b] = text.split(/\s*[-–]\s*/);
  const start = one(a); if (!start) return null;
  if (b === undefined) return { start, end: '' };
  const end = one(b); return end ? { start, end } : null;
}

module.exports = { SLOTS, label, toText, parse };
