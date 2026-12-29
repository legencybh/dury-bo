'use strict';
// Who can do what. The Super Owner (one account, users.is_super) can do everything. An Owner sees everything,
// but 'super' permissions stay with the Super Owner. Until someone is made Super Owner, every Owner has them.
const PERMS = {
  money_edit: ['super'], // product prices, price rules, wholesale and supplier costs, bank details
  users_edit: ['super'],
  backup: ['super'], // the backup file holds everyone's password hash
  see_cost: ['owner'],
  settings: ['owner'],
  costs: ['owner'],
  crm_edit: ['owner', 'sales'],
  deal_delete: ['owner'],
  quote_edit: ['owner', 'sales'],
  event_edit: ['owner', 'sales', 'ops'],
  staff_edit: ['owner', 'ops'],
  payments: ['owner', 'sales', 'ops'],
  supplier_edit: ['owner', 'ops'],
};

function can(user, perm) {
  if (!user) return false;
  const roles = PERMS[perm] || [];
  if (roles.includes('super') && user.role === 'owner' && (user.is_super || !user.supers)) return true;
  return roles.includes(user.role);
}

module.exports = { PERMS, can };
