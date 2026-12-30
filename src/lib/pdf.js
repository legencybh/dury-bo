'use strict';
const PDFDocument = require('pdfkit');
const { fmt } = require('./money');
const dates = require('./dates');

// Layout follows Jimmy's quotation QT202606055: Section A food, FREE OF CHARGE, Section B services.
const SECTIONS = [
  { key: 'A', title: 'Section A: Fresh Durian & Fruits (All quoted in as kilogram)' },
  { key: 'C', title: 'FREE OF CHARGE' },
  { key: 'B', title: 'Section B: Event Services' },
];
const SETTING_LABEL = { onsite: 'Durian Buffet (On-site)', instore: 'Durian Buffet (In-Store, Alor Store)' };
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// 2026-11-25 -> "25 November 2026"; with weekday -> "Wednesday, 25 November 2026"
function longDate(d, withDay) {
  if (!dates.isValidDate(d)) return d || '';
  const dt = dates.parse(d);
  const s = `${dt.getUTCDate()} ${MONTHS[dt.getUTCMonth()]} ${dt.getUTCFullYear()}`;
  return withDay ? `${DAYS[dt.getUTCDay()]}, ${s}` : s;
}

// Logo saved in settings as a data URL (PNG or JPEG only; pdfkit cannot draw other types).
function logoBuffer(dataUrl) {
  const m = /^data:image\/(png|jpe?g);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  return m ? Buffer.from(m[2], 'base64') : null;
}

function fmtQty(n) {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

const A4 = { w: 595.28, h: 841.89 };
const TALL = 20000; // a page tall enough that nothing ever wraps onto a second page

// Quotation PDF (English, A4), always ONE page (Jimmy, 2026-12-28). Streams into `out`.
// The layout is drawn once on a very tall page to measure it, then drawn on A4,
// shrunk evenly (and centred) when it would not fit.
function renderPdf(out, { q, totals, settings }) {
  const probe = new PDFDocument({ size: [A4.w, TALL], margin: 40 });
  const height = drawQuote(probe, { q, totals, settings });
  probe.end();
  const scale = Math.min(1, (A4.h - 24) / (height + 12));

  const doc = new PDFDocument({ size: 'A4', margin: 40, info: { Title: `Quotation ${q.displayNumber}` } });
  doc.pipe(out);
  // Let text run past the A4 bottom in unscaled units without pdfkit starting a new page.
  doc.page.height = TALL;
  if (scale < 1) doc.translate((A4.w * (1 - scale)) / 2, 0).scale(scale);
  drawQuote(doc, { q, totals, settings });
  doc.end();
}

// Draws the quotation from the top of the current page; returns where the content ends.
function drawQuote(doc, { q, totals, settings }) {
  const L = 40;
  const W = A4.w - 80;
  const green = '#1f5130';
  const grey = '#555';
  const deal = q.deal;

  // ---- Header: logo, company, contact line, address | QUOTATION No.
  let x = L;
  const logo = logoBuffer(settings.company_logo);
  if (logo) {
    try {
      doc.image(logo, L, 36, { fit: [64, 64] });
      x = L + 74;
    } catch (e) { /* bad image: print without it */ }
  }
  const headW = W * 0.68 - (x - L);
  doc.fillColor('#111').font('Helvetica-Bold').fontSize(13).text(settings.company_name || 'DURY DURY', x, 40, { width: headW, continued: !!settings.company_reg });
  if (settings.company_reg) doc.font('Helvetica').fontSize(8).fillColor(grey).text('  ' + settings.company_reg);
  doc.font('Helvetica').fontSize(8.5).fillColor('#333');
  const contact = [settings.company_phone, settings.company_email, settings.company_website].filter(Boolean).join('  ·  ');
  if (contact) doc.text(contact, x, doc.y + 4, { width: headW });
  if (settings.company_address) doc.text(settings.company_address, x, doc.y + 1, { width: headW });
  const headBottom = Math.max(doc.y, logo ? 100 : 0);
  doc.font('Helvetica-Bold').fontSize(20).fillColor(green).text('QUOTATION', L, 38, { width: W, align: 'right' });
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#111').text(`No. ${q.displayNumber}`, L, doc.y + 2, { width: W, align: 'right' });
  let y = Math.max(headBottom, doc.y) + 10;
  doc.moveTo(L, y).lineTo(L + W, y).strokeColor(green).lineWidth(1.2).stroke();
  y += 10;

  // ---- Bill To (left) | Date, Payment Term (right)
  const leftW = W * 0.6;
  doc.font('Helvetica-Bold').fontSize(8.5).fillColor(grey).text('Bill To :', L, y);
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#111').text(deal.company || deal.contact || '-', L, doc.y + 2, { width: leftW });
  doc.font('Helvetica').fontSize(9).fillColor('#333');
  if (deal.company && deal.company_address) doc.text(deal.company_address, L, doc.y + 1, { width: leftW });
  doc.moveDown(0.4);
  const attn = [deal.salutation, deal.contact].filter(Boolean).join(' ');
  if (attn) doc.text(`Attn : ${attn}${deal.position ? ' (' + deal.position + ')' : ''}`, L, doc.y, { width: leftW });
  if (deal.phone) doc.text(`Tel : ${deal.phone}`, L, doc.y + 1, { width: leftW });
  if (deal.email) doc.text(`Email : ${deal.email}`, L, doc.y + 1, { width: leftW });
  const leftBottom = doc.y;
  const rx = L + leftW + 10;
  const rw = W - leftW - 10;
  const meta = [
    ['Date', longDate(q.quote_date)],
    ['Payment Term', settings.payment_term || 'Bank Transfer'],
    ['Valid Until', longDate(q.valid_until)],
  ];
  if (q.option_label) meta.push(['Option', q.option_label]);
  let my = y;
  for (const [k, v] of meta) {
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#111').text(`${k} : `, rx, my, { width: rw, continued: true });
    doc.font('Helvetica').text(v);
    my = doc.y + 2;
  }
  y = Math.max(leftBottom, my) + 10;
  if (settings.quote_intro) {
    doc.font('Helvetica').fontSize(9).fillColor('#222').text(settings.quote_intro, L, y, { width: W });
    y = doc.y + 8;
  }

  // ---- Items table
  const cols = [
    { k: 'no', t: 'Item', w: 32, a: 'center' },
    { k: 'description', t: 'Description', w: W - 32 - 55 - 42 - 68 - 78, a: 'left' },
    { k: 'qty', t: 'Quantity', w: 55, a: 'right' },
    { k: 'unit', t: 'Unit', w: 42, a: 'center' },
    { k: 'price', t: 'Price/U RM', w: 68, a: 'right' },
    { k: 'amount', t: 'Amount RM', w: 78, a: 'right' },
  ];
  const descW = cols[1].w - 10;
  // One page only: rows never break onto a new page (renderPdf shrinks the whole page instead).
  const headerRow = () => {
    doc.font('Helvetica-Bold').fontSize(8.5);
    const h = 18;
    doc.rect(L, y, W, h).fill(green);
    let cx = L;
    for (const c of cols) {
      doc.fillColor('#fff').text(c.t, cx + 4, y + 5, { width: c.w - 8, align: c.a });
      cx += c.w;
    }
    y += h;
  };
  const ensure = () => {};
  // A table row; `lines` is the description as [{ text, bold, small }] so details can sit under the name.
  const row = ({ no = '', lines = [], qty = '', unit = '', price = '', amount = '', fill = null, wide = false }) => {
    const dw = wide ? W - cols[0].w - 10 : descW;
    const style = (ln) => doc.font(ln.bold ? 'Helvetica-Bold' : (ln.small ? 'Helvetica-Oblique' : 'Helvetica')).fontSize(ln.small ? 8 : 9);
    let descH = 0;
    for (const ln of lines) { style(ln); descH += doc.heightOfString(ln.text || ' ', { width: dw }) + 1; }
    const h = Math.max(descH, 10) + 6;
    ensure(h, true);
    if (fill) doc.rect(L, y, W, h).fill(fill);
    doc.font('Helvetica').fontSize(9).fillColor('#222');
    const cell = (i, v) => {
      if (v === '' || v == null) return;
      const c = cols[i];
      const cx = L + cols.slice(0, i).reduce((s, cc) => s + cc.w, 0);
      doc.font('Helvetica').fontSize(9).fillColor('#222').text(String(v), cx + 4, y + 3, { width: c.w - 8, align: c.a });
    };
    cell(0, no);
    let ly = y + 3;
    for (const ln of lines) {
      style(ln);
      doc.fillColor(ln.small ? grey : '#222').text(ln.text, L + cols[0].w + 5, ly, { width: dw });
      ly = doc.y + 1;
    }
    cell(2, qty); cell(3, unit); cell(4, price); cell(5, amount);
    y += h;
    doc.moveTo(L, y).lineTo(L + W, y).strokeColor('#ddd').lineWidth(0.5).stroke();
  };
  const detailLines = (it) => String(it.details || '').split('\n').map((s) => s.trim()).filter(Boolean).map((text) => ({ text, small: true }));

  headerRow();
  // Event details block
  const ev = [{ text: `Event Details : ${SETTING_LABEL[deal.setting] || 'Durian Buffet'}`, bold: true }];
  ev.push({ text: `Date : ${deal.event_date ? longDate(deal.event_date, true) : (deal.event_date_text || 'TBC')}` });
  ev.push({ text: `Time : ${deal.event_time || 'TBC'}` });
  const venue = deal.setting === 'instore' ? (deal.venue || 'Dury Dury Alor Store, Jalan Alor')
    : [deal.venue, deal.venue_address].filter(Boolean).join(', ');
  ev.push({ text: `Venue : ${venue || 'TBC'}` });
  ev.push({ text: `No. of Guests : ${q.pax ? q.pax + 'pax' : 'TBC'}` });
  row({ lines: ev, wide: true });

  let no = 0;
  for (const sec of SECTIONS) {
    const items = q.items.filter((i) => i.section === sec.key);
    if (!items.length) continue;
    row({ lines: [{ text: sec.title, bold: true }], fill: '#eef4ef', wide: true });
    let durianNo = null;
    for (const it of items) {
      const durian = sec.key === 'A' && it.cost_group;
      let shownNo;
      if (durian) {
        // All durian lines share one item number, each line starts with "-".
        if (durianNo == null) { no += 1; durianNo = no; shownNo = no; } else shownNo = '';
      } else {
        no += 1;
        shownNo = no;
      }
      const p = priceCells(it);
      row({
        no: shownNo,
        lines: [{ text: durian ? `- ${it.description}` : it.description }, ...detailLines(it), ...(p.note ? [{ text: p.note, small: true }] : [])],
        qty: fmtQty(it.qty), unit: it.unit || '',
        price: p.price, amount: p.amount,
      });
    }
  }

  // ---- Totals: words on the left, TOTAL on the right
  const amountW = cols[5].w;
  const labelW = cols[4].w + cols[3].w;
  const small = (label, value) => {
    ensure(16);
    doc.font('Helvetica').fontSize(9).fillColor('#222');
    doc.text(label, L + W - amountW - labelW, y + 4, { width: labelW - 8, align: 'right' });
    doc.text(value, L + W - amountW, y + 4, { width: amountW - 4, align: 'right' });
    y += 16;
  };
  if (q.discount) {
    small('Subtotal', fmt(totals.subtotal));
    small('Discount', '-' + fmt(q.discount));
  }
  const wordsW = W - amountW - labelW - 10;
  doc.font('Helvetica-Bold').fontSize(8.5);
  const th = Math.max(doc.heightOfString(totals.words, { width: wordsW }), 12) + 10;
  ensure(th);
  doc.rect(L, y, W, th).fill('#eef4ef');
  doc.fillColor('#111').font('Helvetica-Bold').fontSize(8.5).text(totals.words, L + 5, y + 5, { width: wordsW });
  doc.fontSize(10).fillColor(green).text('TOTAL', L + W - amountW - labelW, y + 5, { width: labelW - 8, align: 'right' });
  doc.text(fmt(totals.total), L + W - amountW, y + 5, { width: amountW - 4, align: 'right' });
  y += th + 14;

  // ---- Remarks, terms, payment details
  const heading = (t) => {
    ensure(40);
    doc.font('Helvetica-Bold').fontSize(9.5).fillColor(green).text(t, L, y);
  };
  if (q.notes) {
    heading('Remarks');
    doc.font('Helvetica').fontSize(8.5).fillColor('#333').text(q.notes, L, doc.y + 2, { width: W });
    y = doc.y + 10;
  }
  const terms = String(q.terms || '').split('\n').map((s) => s.trim()).filter(Boolean);
  if (terms.length) {
    heading('Terms & Conditions');
    y = doc.y + 2;
    doc.font('Helvetica').fontSize(8.5).fillColor('#333');
    terms.forEach((line, i) => {
      const h = doc.heightOfString(line, { width: W - 16 }) + 2;
      ensure(h);
      doc.font('Helvetica').fontSize(8.5).fillColor('#333');
      doc.text(`${i + 1}.`, L, y, { width: 14 });
      doc.text(line, L + 16, y, { width: W - 16 });
      y = doc.y + 2;
    });
    y += 8;
  }
  if (settings.bank_details) {
    heading('Payment Details');
    doc.font('Helvetica').fontSize(8.5).fillColor('#333').text(settings.bank_details, L, doc.y + 2, { width: W });
    y = doc.y + 10;
  }

  // ---- Acceptance: signature on the left, name / company / date on the right
  ensure(80);
  y += 4;
  doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#111').text('Acceptance & Agreed by,', L, y);
  const top = doc.y + 6;
  const sigY = top + 36;
  doc.moveTo(L, sigY).lineTo(L + 220, sigY).strokeColor('#555').lineWidth(0.6).stroke();
  doc.font('Helvetica').fontSize(8.5).fillColor('#333').text('Signature / Company Stamp', L, sigY + 4);
  const fx = L + W / 2 + 10;
  let fy = top + 4;
  for (const k of ['Name', 'Company', 'Date']) {
    doc.text(`${k} :`, fx, fy);
    doc.moveTo(fx + 52, fy + 10).lineTo(L + W, fy + 10).strokeColor('#bbb').lineWidth(0.5).stroke();
    fy += 18;
  }
  return Math.max(fy, sigY + 16);
}

// RORO Bin and Cleaner have no fixed price yet (Jimmy, 2026-12-30). Without one they are "to be confirmed", not free.
// To give one for free, put it in Section C (complimentary).
const PRICE_LATER = /\bro[\s-]?ro\b|\bcleaners?\b/i;

// What a line shows under Unit Price and Amount.
function priceCells(it) {
  if (it.section !== 'C' && !it.unit_price && PRICE_LATER.test(it.description || '')) {
    return { price: 'TBC', amount: 'TBC', note: 'Price to be confirmed. Not included in the total.' };
  }
  const free = it.section === 'C' || !it.amount;
  return { price: free && !it.unit_price ? '-' : fmt(it.unit_price), amount: free && !it.amount ? 'FOC' : fmt(it.amount) };
}

module.exports = { renderPdf, priceCells, longDate, logoBuffer };
