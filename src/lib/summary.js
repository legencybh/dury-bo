'use strict';
// The Excel file next to the backup: customers, enquiries, quotations and payments, to open and read.
// It only reads what the pages already show. No costs, margin, bank details or accounts go in it.
const { workbook } = require('./xlsx');
const { getSettings } = require('../db');
const { paymentRows } = require('../services');
const Q = require('./quote');
const C = require('./constants');
const i18n = require('./i18n');

const QUOTE_STATUS = { draft: '草稿', sent: '已发出', accepted: '已接受', rejected: '被拒绝', superseded: '已被新版取代' };
const KIND = { deposit: ['订金', 'Deposit'], balance: ['尾款', 'Balance'], other: ['其他', 'Other'] };

async function summary(db) {
  const lang = i18n.pickLang((await getSettings(db)).default_lang || 'en');
  const t = i18n.translator(lang);
  const L = (zh, en) => (lang === 'en' ? en : zh);
  const c = (zh, en, type = 'text', width = 16) => ({ head: L(zh, en), type, width });
  const stage = (s) => t(C.STAGE_LABEL[C.stageNow(s)] || s);
  const who = (r) => [r.salutation, r.contact].filter(Boolean).join(' ');

  const customers = await db.all(`SELECT c.name company, k.salutation, k.name contact, k.position, k.phone, k.email, c.address,
      (SELECT COUNT(*) FROM deals d WHERE d.contact_id = k.id) enquiries FROM contacts k LEFT JOIN companies c ON c.id = k.company_id
    UNION ALL SELECT c.name, NULL, NULL, NULL, NULL, NULL, c.address, (SELECT COUNT(*) FROM deals d WHERE d.company_id = c.id)
      FROM companies c WHERE NOT EXISTS (SELECT 1 FROM contacts k WHERE k.company_id = c.id) ORDER BY 1, 3`);
  const deals = await db.all(`SELECT d.*, c.name company, k.salutation, k.name contact, k.phone, k.email FROM deals d
    LEFT JOIN companies c ON c.id = d.company_id LEFT JOIN contacts k ON k.id = d.contact_id ORDER BY d.id DESC`);
  const byDeal = new Map(deals.map((d) => [d.id, d]));
  const quotes = await db.all('SELECT * FROM quotations ORDER BY number DESC, version DESC');
  const pays = (await paymentRows(db, '1 = 1')).reverse();

  return workbook([
    { name: L('客户', 'Customers'), cols: [c('公司', 'Company', 'text', 32), c('联络人', 'Contact', 'text', 24), c('职位', 'Position'), c('电话', 'Phone', 'text', 18), c('Email', 'Email', 'text', 28), c('地址', 'Address', 'text', 44), c('询问次数', 'Enquiries', 'num', 11)],
      rows: customers.map((r) => [r.company, who(r), r.position, r.phone, r.email, r.address, r.enquiries]) },
    { name: L('询问', 'Enquiries'), cols: [c('询问日期', 'Enquiry Date', 'date', 13), c('公司', 'Company', 'text', 32), c('联络人', 'Contact', 'text', 24), c('电话', 'Phone', 'text', 18), c('Email', 'Email', 'text', 28), c('标题', 'Title', 'text', 28), c('阶段', 'Stage', 'text', 18), c('活动种类', 'Event Type', 'text', 18), c('活动日期', 'Event Date', 'date', 13), c('活动时间', 'Event Time', 'text', 18), c('场地', 'Venue', 'text', 32), c('地区', 'Region'), c('人数', 'Pax', 'num', 8), c('来源', 'Source')],
      rows: deals.map((d) => [d.enquiry_date || d.created_at, d.company, who(d), d.phone, d.email, d.title, stage(d.stage), t(C.eventTypeName(d.event_type)), d.event_date || d.event_date_text, d.event_time, d.venue, t(d.region || ''), d.pax, t(d.source || '')]) },
    { name: L('报价', 'Quotations'), cols: [c('报价号码', 'Quotation No.', 'text', 20), c('报价日期', 'Date', 'date', 13), c('公司', 'Company', 'text', 32), c('联络人', 'Contact', 'text', 24), c('活动日期', 'Event Date', 'date', 13), c('人数', 'Pax', 'num', 8), c('状态', 'Status'), c('有效至', 'Valid Until', 'date', 13), c('折扣 RM', 'Discount RM', 'money', 13), c('总额 RM', 'Total RM', 'money', 14)],
      rows: quotes.map((q) => { const d = byDeal.get(q.deal_id) || {}; return [Q.displayNumber(q), q.quote_date, d.company, who(d), d.event_date, q.pax, t(QUOTE_STATUS[q.status] || q.status), q.valid_until, q.discount, q.total]; }) },
    { name: L('付款', 'Payments'), cols: [c('公司', 'Company', 'text', 32), c('联络人', 'Contact', 'text', 24), c('活动日期', 'Event Date', 'date', 13), c('报价号码', 'Quotation No.', 'text', 20), c('项目', 'For', 'text', 11), c('发票号码', 'Invoice No.', 'text', 18), c('发票日期', 'Invoice Date', 'date', 13), c('应付 RM', 'Amount Due RM', 'money', 16), c('到期日', 'Due Date', 'date', 13), c('已付 RM', 'Paid RM', 'money', 14), c('付款日期', 'Payment Date', 'date', 14), c('方式', 'Method'), c('还欠 RM', 'Still Owed RM', 'money', 15)],
      rows: pays.map((p) => [p.company, who(byDeal.get(p.deal_id) || {}), p.event_date, p.quote_no, L(...(KIND[p.kind] || KIND.other)), p.invoice_no, p.invoice_date, p.amount_due, p.due_date, p.amount_paid, p.paid_date, t(p.method || ''), p.owe]) },
  ]);
}

module.exports = { summary };
