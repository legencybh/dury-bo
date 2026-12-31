'use strict';
// The Excel file next to the backup: the whole system as tables, to open and read. For the Super Owner only: it holds
// costs and supplier prices. Passwords, keys and suppliers' bank accounts never go in it. It only reads; nothing is calculated here.
const { workbook } = require('./xlsx');
const { getSettings } = require('../db');
const { paymentRows } = require('../services');
const { waPhone } = require('../util');
const Q = require('./quote');
const C = require('./constants');
const i18n = require('./i18n');

const QUOTE_STATUS = { draft: '草稿', sent: '已发出', accepted: '已接受', rejected: '被拒绝', superseded: '已被新版取代' };
const LOG_KIND = { stage: '阶段', quote: '报价', note: '备注', call: '电话', whatsapp: 'WhatsApp', email: '邮件', payment: '收款', event: '活动' };
const PAY_KIND = { deposit: ['订金', 'Deposit'], balance: ['尾款', 'Balance'], other: ['其他', 'Other'] };
const ORDER_STATUS = { none: ['未订', 'Not ordered'], ordered: ['已订', 'Ordered'], delivered: ['已到货', 'Delivered'] };
const ROLE = { owner: 'Owner', sales: 'Sales', ops: 'Ops' };
// Settings that may be shown, by name. Everything else in that table (keys, passwords) stays out.
const SETTINGS = [['company_name', '公司名', 'Company name'], ['company_reg', '公司注册号', 'Registration No.'], ['company_address', '地址', 'Address'],
  ['company_phone', '电话', 'Phone'], ['company_email', 'Email', 'Email'], ['company_website', '网站', 'Website'], ['payment_term', '付款方式', 'Payment term'],
  ['bank_details', '银行资料（印在报价上）', 'Bank details (printed on quotations)'], ['quote_intro', '报价开头的话', 'Quotation opening line'], ['terms', '报价条款', 'Quotation terms'],
  ['quote_valid_days', '报价有效天数', 'Quotation valid days'], ['deposit_percent', '订金 %', 'Deposit %'], ['balance_working_days', '尾款：活动前几个工作日', 'Balance: working days before the event'],
  ['margin_MK', 'Musang King 目标毛利 %', 'Musang King target margin %'], ['margin_BT', 'Black Thorn 目标毛利 %', 'Black Thorn target margin %'], ['margin_BRANDED', '名种 目标毛利 %', 'Branded target margin %'],
  ['transport_threshold', '交通费分界线 RM', 'Transport threshold RM'], ['transport_fee_small', '分界线以下 Transport RM', 'Transport below the threshold RM'],
  ['transport_fee_large_min', '超过分界线最低 RM', 'Above the threshold, lowest RM'], ['transport_fee_large_max', '超过分界线最高 RM', 'Above the threshold, highest RM'],
  ['default_kg_per_pax', '每人默认榴莲 kg', 'Durian kg per person'], ['min_pax_onsite', 'On-Site 最少 pax', 'On-Site minimum pax'], ['cutter_max_kg', '1 个刀手最多开几 kg', 'Most kg per cutter'],
  ['crew_pax_per_person', 'Service Crew：每几 pax 配 1 人', 'Pax per service crew'], ['followup_days', '报价后第几天提醒', 'Follow-up days after a quotation'], ['monthly_target', '每月成交目标 RM', 'Monthly sales target RM']];

// UTC in the database; Malaysia time in the file.
function local(ts) {
  const d = new Date(String(ts || '').replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime()) ? ts : new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

async function summary(db) {
  const settings = await getSettings(db);
  const lang = i18n.pickLang(settings.default_lang || 'en');
  const t = i18n.translator(lang);
  const L = (zh, en) => (lang === 'en' ? en : zh);
  const c = (zh, en, type = 'text', width = 16) => ({ head: L(zh, en), type, width });
  const tt = (v) => (v ? t(v) : '');
  const yes = (v) => (v ? L('是', 'Yes') : L('否', 'No'));
  const group = (g) => tt((C.COST_GROUPS.find((x) => x.key === g) || {}).label || g);
  const cats = (s) => String(s || '').split(',').filter(Boolean).map((k) => tt((C.SUPPLIER_CATS.find((x) => x.key === k) || {}).label || k)).join(', ');
  const who = (r) => [r.salutation, r.contact].filter(Boolean).join(' ');
  const CUST = [c('公司', 'Company', 'text', 32), c('联络人', 'Contact', 'text', 24)];
  const cust = (d) => (d ? [d.company, who(d)] : ['', '']);
  const eventDate = (d) => (d && (d.event_date || d.event_date_text)) || '';

  const customers = await db.all(`SELECT c.name company, k.salutation, k.name contact, k.position, k.phone, k.email, c.address,
      (SELECT COUNT(*) FROM deals d WHERE d.contact_id = k.id) enquiries FROM contacts k LEFT JOIN companies c ON c.id = k.company_id
    UNION ALL SELECT c.name, NULL, NULL, NULL, NULL, NULL, c.address, (SELECT COUNT(*) FROM deals d WHERE d.company_id = c.id)
      FROM companies c WHERE NOT EXISTS (SELECT 1 FROM contacts k WHERE k.company_id = c.id) ORDER BY 1, 3`);
  const deals = await db.all(`SELECT d.*, c.name company, k.salutation, k.name contact, k.phone, k.email FROM deals d
    LEFT JOIN companies c ON c.id = d.company_id LEFT JOIN contacts k ON k.id = d.contact_id ORDER BY d.id DESC`);
  const byDeal = new Map(deals.map((d) => [d.id, d]));
  const quotes = await db.all('SELECT * FROM quotations ORDER BY number DESC, version DESC');
  const byQuote = new Map(quotes.map((q) => [q.id, q]));
  const items = await db.all(`SELECT i.* FROM quotation_items i JOIN quotations q ON q.id = i.quotation_id ORDER BY q.number DESC, q.version DESC, i.section, i.sort, i.id`);
  const pays = (await paymentRows(db, '1 = 1')).reverse();
  const reminders = await db.all('SELECT * FROM reminders ORDER BY due_date DESC, id DESC');

  // Conversation log: what the team noted, plus the emails and WhatsApp messages with each customer.
  const byAddr = new Map();
  for (const k of [...customers].reverse()) {
    if (k.email) byAddr.set(k.email.trim().toLowerCase(), k);
    if (waPhone(k.phone)) byAddr.set(waPhone(k.phone), k);
  }
  const log = [
    ...(await db.all('SELECT a.*, u.name staff FROM activities a LEFT JOIN users u ON u.id = a.user_id')).map((a) => [a.created_at, ...cust(byDeal.get(a.deal_id)), tt(LOG_KIND[a.kind] || a.kind), a.staff, tt(a.body)]),
    ...(await db.all('SELECT channel, direction, addr, name, subject, body, sent_at FROM messages')).map((m) => {
      const k = byAddr.get(m.addr);
      return [m.sent_at, ...(k ? cust(k) : ['', m.name || m.addr]), m.channel === 'email' ? tt('邮件') : 'WhatsApp',
        m.direction === 'in' ? L('客户', 'Customer') : L('我们', 'Us'), [m.subject, m.body].filter(Boolean).join('\n')];
    }),
  ].sort((a, b) => (String(a[0]) < String(b[0]) ? 1 : -1)).map((r) => [local(r[0]), ...r.slice(1)]);

  const events = await db.all('SELECT * FROM events ORDER BY event_date DESC, id DESC');
  const byEvent = new Map(events.map((e) => [e.id, e]));
  const team = {};
  for (const s of await db.all('SELECT es.event_id, es.role, s.name FROM event_staff es JOIN staff s ON s.id = es.staff_id ORDER BY s.name')) ((team[s.event_id] ||= {})[s.role] ||= []).push(s.name);
  const crew = (e, role) => ((team[e.id] || {})[role] || []).join(', ');
  const orders = await db.all('SELECT o.*, s.name supplier FROM event_orders o LEFT JOIN suppliers s ON s.id = o.supplier_id ORDER BY o.event_id DESC, o.cat');
  const staff = await db.all('SELECT * FROM staff ORDER BY active DESC, name');

  const grades = new Map();
  for (const g of await db.all('SELECT * FROM daily_grade_costs')) { const k = g.date + g.cost_group; if (!grades.has(k)) grades.set(k, {}); grades.get(k)[g.grade] = g.cost_per_kg; }
  const costs = await db.all('SELECT * FROM daily_costs ORDER BY date DESC, cost_group');
  const suppliers = await db.all('SELECT * FROM suppliers ORDER BY active DESC, name');
  const prices = await db.all('SELECT p.*, s.name supplier, r.name product FROM supplier_prices p JOIN suppliers s ON s.id = p.supplier_id LEFT JOIN products r ON r.id = p.product_id ORDER BY s.name, p.item, p.effective_date DESC, p.id DESC');
  const products = await db.all('SELECT p.*, s.name supplier FROM products p LEFT JOIN suppliers s ON s.id = p.supplier_id ORDER BY p.section, p.sort, p.id');
  const users = await db.all('SELECT name, username, role, is_super, active FROM users ORDER BY active DESC, name');

  return workbook([
    { name: L('客户', 'Customers'), cols: [...CUST, c('职位', 'Position'), c('电话', 'Phone', 'text', 18), c('Email', 'Email', 'text', 28), c('地址', 'Address', 'text', 44), c('询问次数', 'Enquiries', 'num', 11)],
      rows: customers.map((r) => [...cust(r), r.position, r.phone, r.email, r.address, r.enquiries]) },
    { name: L('询问', 'Enquiries'), cols: [c('询问日期', 'Enquiry Date', 'date', 13), ...CUST, c('电话', 'Phone', 'text', 18), c('Email', 'Email', 'text', 28), c('标题', 'Title', 'text', 28), c('阶段', 'Stage', 'text', 18), c('活动种类', 'Event Type', 'text', 18), c('活动日期', 'Event Date', 'date', 13), c('活动时间', 'Event Time', 'text', 18), c('场地', 'Venue', 'text', 32), c('场地地址', 'Venue Address', 'text', 40), c('地区', 'Region'), c('人数', 'Pax', 'num', 8), c('来源', 'Source'), c('要求', 'Requirements', 'text', 40)],
      rows: deals.map((d) => [d.enquiry_date || d.created_at, ...cust(d), d.phone, d.email, d.title, tt(C.STAGE_LABEL[C.stageNow(d.stage)] || d.stage), tt(C.eventTypeName(d.event_type)), eventDate(d), d.event_time, d.venue, d.venue_address, tt(d.region), d.pax, tt(d.source), d.requirements]) },
    { name: L('提醒', 'Reminders'), cols: [c('日期', 'Due Date', 'date', 13), ...CUST, c('提醒', 'Reminder', 'text', 50), c('完成', 'Done', 'text', 8)],
      rows: reminders.map((r) => [r.due_date, ...cust(byDeal.get(r.deal_id)), tt(r.title), yes(r.done)]) },
    { name: L('对话记录', 'Conversations'), cols: [c('时间', 'Time', 'text', 17), ...CUST, c('种类', 'Type', 'text', 12), c('谁', 'By', 'text', 14), c('内容', 'Text', 'text', 90)], rows: log },
    { name: L('报价', 'Quotations'), cols: [c('报价号码', 'Quotation No.', 'text', 20), c('报价日期', 'Date', 'date', 13), ...CUST, c('活动日期', 'Event Date', 'date', 13), c('人数', 'Pax', 'num', 8), c('状态', 'Status'), c('有效至', 'Valid Until', 'date', 13), c('折扣 RM', 'Discount RM', 'money', 13), c('总额 RM', 'Total RM', 'money', 14)],
      rows: quotes.map((q) => { const d = byDeal.get(q.deal_id); return [Q.displayNumber(q), q.quote_date, ...cust(d), eventDate(d), q.pax, tt(QUOTE_STATUS[q.status] || q.status), q.valid_until, q.discount, q.total]; }) },
    { name: L('报价项目', 'Quotation Items'), cols: [c('报价号码', 'Quotation No.', 'text', 20), CUST[0], c('Section', 'Section', 'text', 9), c('项目', 'Item', 'text', 44), c('说明', 'Details', 'text', 40), c('数量', 'Qty', 'num', 9), c('单位', 'Unit', 'text', 9), c('单价 RM', 'Unit Price RM', 'money', 14), c('金额 RM', 'Amount RM', 'money', 14)],
      rows: items.map((i) => { const q = byQuote.get(i.quotation_id), d = byDeal.get(q.deal_id) || {}; return [Q.displayNumber(q), d.company || d.contact, i.section, i.description, i.details, i.qty, i.unit, i.unit_price, i.amount]; }) },
    { name: L('活动', 'Events'), cols: [c('活动日期', 'Event Date', 'date', 13), c('时间', 'Time', 'text', 18), ...CUST, c('场地', 'Venue', 'text', 32), c('人数', 'Pax', 'num', 8), c('榴莲 kg', 'Durian kg', 'num', 11), c('状态', 'Status'), c('集合时间', 'Assemble', 'text', 12), c('车', 'Vehicle'), c('刀手', 'Cutters', 'text', 28), c('Service Crew', 'Service Crew', 'text', 32), c('客户对接 PIC', 'Client PIC', 'text', 20), c('现场联络人', 'Site Contact', 'text', 20), c('现场电话', 'Site Phone', 'text', 18), c('实际 kg', 'Actual kg', 'num', 10), c('剩下 kg', 'Leftover kg', 'num', 11), c('反馈', 'Feedback', 'text', 40)],
      rows: events.map((e) => [e.event_date, e.event_time, ...cust(byDeal.get(e.deal_id)), e.venue, e.pax, e.durian_kg, tt(C.EVENT_STATUS[e.status] || e.status), e.assemble_time, e.vehicle, crew(e, 'cutter'), crew(e, 'crew'), crew(e, 'pic'), e.site_contact, e.site_phone, e.actual_kg, e.leftover_kg, e.feedback]) },
    { name: L('活动订货', 'Event Orders'), cols: [c('活动日期', 'Event Date', 'date', 13), CUST[0], c('种类', 'Category', 'text', 18), c('供应商', 'Supplier', 'text', 28), c('状态', 'Status'), c('下单日期', 'Ordered', 'date', 13), c('到货日期', 'Delivered', 'date', 13)],
      rows: orders.map((o) => { const e = byEvent.get(o.event_id) || {}, d = byDeal.get(e.deal_id) || {}; return [e.event_date, d.company || d.contact, cats(o.cat), o.supplier, L(...(ORDER_STATUS[o.status] || ORDER_STATUS.none)), o.ordered_at, o.delivered_at]; }) },
    { name: L('员工', 'Staff'), cols: [c('名字', 'Name', 'text', 24), c('电话', 'Phone', 'text', 18), c('刀手', 'Cutter', 'text', 9), c('Service Crew', 'Service Crew', 'text', 13), c('客户对接 PIC', 'Client PIC', 'text', 13), c('启用', 'Active', 'text', 9)],
      rows: staff.map((s) => [s.name, s.phone, yes(s.can_cut), yes(s.can_crew), yes(s.can_pic), yes(s.active)]) },
    { name: L('发票与付款', 'Invoices & Payments'), cols: [...CUST, c('活动日期', 'Event Date', 'date', 13), c('报价号码', 'Quotation No.', 'text', 20), c('项目', 'For', 'text', 11), c('发票号码', 'Invoice No.', 'text', 18), c('发票日期', 'Invoice Date', 'date', 13), c('应付 RM', 'Amount Due RM', 'money', 16), c('到期日', 'Due Date', 'date', 13), c('已付 RM', 'Paid RM', 'money', 14), c('付款日期', 'Payment Date', 'date', 14), c('方式', 'Method'), c('参考号', 'Reference', 'text', 20), c('还欠 RM', 'Still Owed RM', 'money', 15)],
      rows: pays.map((p) => [...cust(byDeal.get(p.deal_id)), p.event_date, p.quote_no, L(...(PAY_KIND[p.kind] || PAY_KIND.other)), p.invoice_no, p.invoice_date, p.amount_due, p.due_date, p.amount_paid, p.paid_date, tt(p.method), p.reference, p.owe]) },
    { name: L('每日进价', 'Daily Cost'), cols: [c('日期', 'Date', 'date', 13), c('榴莲', 'Durian', 'text', 18), ...Q.GRADES.map((g) => c(`${g} RM/kg`, `${g} RM/kg`, 'money', 12)), c('平均 RM/kg', 'Average RM/kg', 'money', 15)],
      rows: costs.map((r) => [r.date, group(r.cost_group), ...Q.GRADES.map((g) => (grades.get(r.date + r.cost_group) || {})[g]), r.cost_per_kg]) },
    { name: L('供应商', 'Suppliers'), cols: [c('名字', 'Name', 'text', 28), c('种类', 'Categories', 'text', 28), c('联络人', 'Contact', 'text', 22), c('电话', 'Phone', 'text', 18), c('地区', 'Area'), c('供应什么', 'Supplies', 'text', 32), c('提前几天订', 'Lead Days', 'num', 12), c('最少订量', 'Minimum Order'), c('付款条件', 'Payment Terms'), c('备注', 'Notes', 'text', 36), c('启用', 'Active', 'text', 9)],
      rows: suppliers.map((s) => [s.name, cats(s.categories), s.contact, s.phone, s.area, s.supplies, s.lead_days, s.min_order, tt(s.payment_terms), s.notes, yes(s.active)]) },
    { name: L('供应商价钱', 'Supplier Prices'), cols: [c('供应商', 'Supplier', 'text', 28), c('项目', 'Item', 'text', 32), c('单位', 'Unit', 'text', 9), c('进价 RM', 'Cost RM', 'money', 13), c('开始日期', 'From', 'date', 13)],
      rows: prices.map((p) => [p.supplier, p.product || group(p.item), p.unit, p.cost, p.effective_date]) },
    { name: L('产品', 'Products'), cols: [c('Section', 'Section', 'text', 9), c('产品', 'Product', 'text', 48), c('说明', 'Details', 'text', 40), c('单位', 'Unit', 'text', 9), c('卖价 RM', 'Price RM', 'money', 13), c('成本 RM', 'Cost RM', 'money', 13), c('供应商', 'Supplier', 'text', 28), c('启用', 'Active', 'text', 9)],
      rows: products.map((p) => [p.section, p.name, p.details, p.unit, p.price, p.cost, p.supplier, yes(p.active)]) },
    { name: L('公司与规则', 'Company & Rules'), cols: [c('设定', 'Setting', 'text', 40), c('内容', 'Value', 'text', 90)], rows: SETTINGS.map(([k, zh, en]) => [L(zh, en), settings[k]]) },
    { name: L('登入账号', 'User Accounts'), cols: [c('名字', 'Name', 'text', 24), c('登入名', 'Username', 'text', 20), c('角色', 'Role', 'text', 14), c('启用', 'Active', 'text', 9)],
      rows: users.map((u) => [u.name, u.username, u.is_super ? 'Super Owner' : ROLE[u.role] || u.role, yes(u.active)]) },
  ]);
}

module.exports = { summary };
