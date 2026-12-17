'use strict';
const PDFDocument = require('pdfkit');
const { fmt } = require('./money');
const dates = require('./dates');

const SECTION_TITLES = {
  A: 'SECTION A : DURIAN, FRUITS & REFRESHMENTS',
  B: 'SECTION B : EVENT SERVICES',
  C: 'SECTION C : COMPLIMENTARY',
};
const SETTING_LABEL = { onsite: 'On-Site', instore: 'In-Store (Alor Store)' };

// Quotation PDF (English, A4). Streams into `out`.
function renderPdf(out, { q, totals, settings }) {
  const doc = new PDFDocument({ size: 'A4', margin: 40, info: { Title: `Quotation ${q.displayNumber}` } });
  doc.pipe(out);
  const L = 40;
  const W = doc.page.width - 80;
  const green = '#1f5130';

  // Header
  doc.fillColor(green).font('Helvetica-Bold').fontSize(18).text(settings.company_name || 'DURY DURY', L, 40);
  doc.fillColor('#333').font('Helvetica').fontSize(8.5);
  const head = [settings.company_reg, settings.company_address,
    [settings.company_phone && 'Tel: ' + settings.company_phone, settings.company_email, settings.company_website].filter(Boolean).join('  |  ')]
    .filter(Boolean);
  head.forEach((line) => doc.text(line, L, doc.y, { width: W * 0.6 }));
  doc.font('Helvetica-Bold').fontSize(16).fillColor(green).text('QUOTATION', L, 40, { width: W, align: 'right' });
  doc.font('Helvetica').fontSize(9).fillColor('#333');
  const meta = [['Quotation No', q.displayNumber], ['Date', dates.display(q.quote_date)], ['Valid Until', dates.display(q.valid_until)]];
  let my = 62;
  for (const [k, v] of meta) {
    doc.text(`${k}:`, L + W - 190, my, { width: 80, align: 'right' });
    doc.font('Helvetica-Bold').text(v, L + W - 105, my, { width: 105, align: 'right' }).font('Helvetica');
    my += 13;
  }
  let y = Math.max(doc.y, my) + 12;
  doc.moveTo(L, y).lineTo(L + W, y).strokeColor(green).lineWidth(1.2).stroke();
  y += 10;

  // Customer + event details
  const deal = q.deal;
  const left = [['To', deal.company || deal.contact || '-'], ['Attn', [deal.contact, deal.phone].filter(Boolean).join('  ') || '-'], ['Email', deal.email || '-']];
  const right = [
    ['Event Date', deal.event_date ? dates.display(deal.event_date) : (deal.event_date_text || 'TBC')],
    ['Time', deal.event_time || 'TBC'],
    ['Venue', deal.setting === 'instore' ? (deal.venue || 'Dury Dury Alor Store') : (deal.venue || 'TBC')],
    ['Pax', q.pax ? `${q.pax} pax` : '-'],
    ['Type', [SETTING_LABEL[deal.setting], deal.event_type].filter(Boolean).join(' / ') || '-'],
  ];
  const block = (rows, x, w) => {
    let yy = y;
    for (const [k, v] of rows) {
      doc.font('Helvetica-Bold').fontSize(9).fillColor('#333').text(k, x, yy, { width: 62 });
      doc.font('Helvetica').text(String(v), x + 64, yy, { width: w - 64 });
      yy = doc.y + 3;
    }
    return yy;
  };
  y = Math.max(block(left, L, W / 2 - 10), block(right, L + W / 2 + 10, W / 2 - 10)) + 8;
  if (q.option_label) {
    doc.font('Helvetica-Bold').fontSize(10).fillColor(green).text(`Option: ${q.option_label}`, L, y);
    y = doc.y + 6;
  }

  // Items table
  const cols = [
    { k: 'no', t: 'No', w: 26, a: 'center' },
    { k: 'description', t: 'Description', w: W - 26 - 50 - 40 - 75 - 85, a: 'left' },
    { k: 'qty', t: 'Qty', w: 50, a: 'right' },
    { k: 'unit', t: 'Unit', w: 40, a: 'center' },
    { k: 'price', t: 'Unit Price (RM)', w: 75, a: 'right' },
    { k: 'amount', t: 'Amount (RM)', w: 85, a: 'right' },
  ];
  const ensure = (h) => {
    if (y + h > doc.page.height - 60) { doc.addPage(); y = 40; }
  };
  const row = (vals, { bold = false, fill = null, color = '#222' } = {}) => {
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9);
    const h = Math.max(...cols.map((c) => doc.heightOfString(String(vals[c.k] ?? ''), { width: c.w - 8 }))) + 8;
    ensure(h);
    if (fill) doc.rect(L, y, W, h).fill(fill);
    let x = L;
    for (const c of cols) {
      doc.fillColor(color).text(String(vals[c.k] ?? ''), x + 4, y + 4, { width: c.w - 8, align: c.a });
      x += c.w;
    }
    y += h;
    doc.moveTo(L, y).lineTo(L + W, y).strokeColor('#ddd').lineWidth(0.5).stroke();
  };
  row(Object.fromEntries(cols.map((c) => [c.k, c.t])), { bold: true, fill: green, color: '#fff' });

  let no = 0;
  for (const s of ['A', 'B', 'C']) {
    const items = q.items.filter((i) => i.section === s);
    if (!items.length) continue;
    row({ description: SECTION_TITLES[s] }, { bold: true, fill: '#eef4ef' });
    for (const it of items) {
      no += 1;
      const comp = s === 'C' && !it.amount;
      row({
        no, description: it.description, qty: fmtQty(it.qty), unit: it.unit,
        price: comp ? '-' : fmt(it.unit_price), amount: comp ? 'FOC' : fmt(it.amount),
      });
    }
  }

  // Totals
  y += 6;
  const totalRow = (label, value, bold) => {
    ensure(18);
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 11 : 9.5).fillColor(bold ? green : '#222');
    doc.text(label, L + W - 260, y, { width: 165, align: 'right' });
    doc.text(value, L + W - 90, y, { width: 86, align: 'right' });
    y += bold ? 18 : 14;
  };
  if (q.discount) {
    totalRow('Subtotal', fmt(totals.subtotal));
    totalRow('Discount', '-' + fmt(q.discount));
  }
  totalRow('TOTAL (RM)', fmt(totals.total), true);
  ensure(30);
  doc.font('Helvetica-Bold').fontSize(9).fillColor('#222').text(totals.words, L, y + 2, { width: W });
  y = doc.y + 14;

  // Notes, terms, payment, signatures
  const para = (title, text) => {
    if (!text) return;
    ensure(40);
    doc.font('Helvetica-Bold').fontSize(9.5).fillColor(green).text(title, L, y);
    doc.font('Helvetica').fontSize(8.5).fillColor('#333');
    String(text).split('\n').filter((l) => l.trim()).forEach((line, i) => {
      doc.text(`${i + 1}. ${line.trim()}`, L, doc.y + 2, { width: W });
    });
    y = doc.y + 10;
  };
  if (q.notes) {
    ensure(30);
    doc.font('Helvetica-Bold').fontSize(9.5).fillColor(green).text('Remarks', L, y);
    doc.font('Helvetica').fontSize(8.5).fillColor('#333').text(q.notes, L, doc.y + 2, { width: W });
    y = doc.y + 10;
  }
  para('Terms & Conditions', q.terms);
  if (settings.bank_details) {
    ensure(40);
    doc.font('Helvetica-Bold').fontSize(9.5).fillColor(green).text('Payment Details', L, y);
    doc.font('Helvetica').fontSize(8.5).fillColor('#333').text(settings.bank_details, L, doc.y + 2, { width: W });
    y = doc.y + 10;
  }
  ensure(80);
  y += 30;
  doc.strokeColor('#555').lineWidth(0.6);
  doc.moveTo(L, y).lineTo(L + 190, y).stroke();
  doc.moveTo(L + W - 190, y).lineTo(L + W, y).stroke();
  doc.font('Helvetica').fontSize(8.5).fillColor('#333');
  doc.text(`Issued by ${settings.company_name || 'Dury Dury'}`, L, y + 4, { width: 190 });
  doc.text('Accepted by (Name, Signature & Company Stamp)', L + W - 190, y + 4, { width: 190 });
  doc.end();
}

function fmtQty(n) {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

module.exports = { renderPdf };
