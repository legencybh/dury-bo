'use strict';
// One place for "which events count": the dashboard cards and the event list they open always use the same rows.
const FROM = `FROM events e JOIN deals d ON d.id = e.deal_id LEFT JOIN companies c ON c.id = d.company_id
  LEFT JOIN quotations q ON q.id = e.quotation_id`;
// Each condition takes today's date once. Every event that is not cancelled is either still to come or past.
const WHERE = {
  all: `e.status != 'cancelled' AND ? IS NOT NULL`,
  upcoming: `e.status NOT IN ('cancelled','done') AND e.event_date >= ?`,
  past: `e.status != 'cancelled' AND NOT (e.status != 'done' AND e.event_date >= ?)`,
};
const SORTS = { date: 'e.event_date', pax: 'COALESCE(e.pax, 0)', kg: 'COALESCE(e.durian_kg, 0)', sales: 'COALESCE(q.total, 0)' };

const totals = (db, show, today) => db.get(`SELECT COUNT(*) events, COALESCE(SUM(e.pax),0) pax, COALESCE(SUM(e.durian_kg),0) kg,
    COALESCE(SUM(q.total),0) sales, COALESCE(SUM(CASE WHEN substr(e.created_at,1,7) = ? THEN q.total END),0) sales_month
  ${FROM} WHERE ${WHERE[show]}`, today.slice(0, 7), today);

async function rows(db, show, today, { sort = 'date', dir = 'ASC', limit, offset = 0 }) {
  const list = await db.all(`SELECT e.*, d.title, c.name company, q.total sales ${FROM} WHERE ${WHERE[show]}
    ORDER BY ${SORTS[sort]} ${dir === 'DESC' ? 'DESC' : 'ASC'}, e.event_date, e.event_time, e.id LIMIT ? OFFSET ?`, today, limit, offset);
  for (const e of list) {
    e.grades = e.quotation_id ? await db.all(`SELECT cost_group, SUM(qty) kg FROM quotation_items WHERE quotation_id = ? AND cost_group IS NOT NULL AND unit = 'kg'
      GROUP BY cost_group ORDER BY cost_group`, e.quotation_id) : [];
    e.pay = payLabel(await db.all('SELECT kind, amount_due, amount_paid FROM payments WHERE deal_id = ?', e.deal_id));
  }
  return list;
}

function payLabel(pays) {
  if (!pays.length) return null;
  const dep = pays.find((p) => p.kind === 'deposit');
  const owed = pays.reduce((s, p) => s + p.amount_due - p.amount_paid, 0);
  if (owed <= 0.004) return { label: '已收齐', tone: 'green' };
  if (dep && dep.amount_paid < dep.amount_due) return { label: '等订金', tone: 'orange' };
  return { label: '订金已收 · 尾款未收', tone: 'green' };
}

const GROUP_SHORT = { MK: 'MK', BT: 'BT', BRANDED: '名种' };
// "BT 40 / MK 120", or '' when the quotation has no durian by the kg.
const mixText = (grades, t) => grades.map((m) => `${t(GROUP_SHORT[m.cost_group] || m.cost_group)} ${Math.round(m.kg * 10) / 10}`).join(' / ');

module.exports = { WHERE, SORTS, totals, rows, mixText };
