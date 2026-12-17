'use strict';

// Every event needs cutters (max kg each), service crew and one customer-facing PIC.
function requiredStaff(settings, { kg, pax }) {
  const maxKg = Number(settings.cutter_max_kg) || 150;
  const paxPer = Number(settings.crew_pax_per_person) || 50;
  return {
    cutter: Math.max(1, Math.ceil((Number(kg) || 0) / maxKg)),
    crew: Math.max(1, Math.ceil((Number(pax) || 0) / paxPer)),
    pic: 1,
  };
}

function staffingCheck(settings, event, assigned) {
  const req = requiredStaff(settings, { kg: event.durian_kg, pax: event.pax });
  const have = { cutter: 0, crew: 0, pic: 0 };
  for (const a of assigned) have[a.role] = (have[a.role] || 0) + 1;
  const missing = {};
  for (const k of Object.keys(req)) if (have[k] < req[k]) missing[k] = req[k] - have[k];
  return { required: req, assigned: have, missing, ok: Object.keys(missing).length === 0 };
}

// Staff booked on more than one event on the same date.
async function clashes(db, date) {
  return await db.all(`SELECT s.name, s.id staff_id, COUNT(DISTINCT e.id) n, GROUP_CONCAT(DISTINCT e.id) event_ids
    FROM event_staff es JOIN events e ON e.id = es.event_id JOIN staff s ON s.id = es.staff_id
    WHERE e.event_date = ? AND e.status != 'cancelled'
    GROUP BY s.id HAVING n > 1`, date);
}

module.exports = { requiredStaff, staffingCheck, clashes };
