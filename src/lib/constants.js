'use strict';

// The stage next_time is shown as 日后回访 / Future Follow Up (see src/i18n). Its label here stays the same because
// the activity log already holds it.
const STAGES = [
  { key: 'qualifying', label: '收集资料 Qualifying', open: true },
  { key: 'quoted', label: '已报价 Quoted', open: true },
  { key: 'negotiating', label: '跟进/修改 Negotiating', open: true },
  { key: 'confirmed', label: '已确认 Confirmed', open: true },
  { key: 'preparing', label: '准备中 Preparing', open: true },
  { key: 'done', label: '活动完成 Event Done', open: true },
  { key: 'paid', label: '收齐款 Closed-Paid', open: false },
  { key: 'lost', label: '输单 Lost', open: false },
  { key: 'next_time', label: '等下次 Next Time', open: false },
  { key: 'cancelled', label: '取消 Cancelled', open: false },
];
// "New" is no longer a stage: a new enquiry starts at 收集资料 Qualifying. Enquiries saved before that can still hold
// 'new' in the database; they count and show as Qualifying, and really move the next time they are saved.
const OLD_STAGE = { new: 'qualifying' };
const stageNow = (key) => OLD_STAGE[key] || key;
const withOldStages = (keys) => [...keys, ...Object.keys(OLD_STAGE).filter((k) => keys.includes(OLD_STAGE[k]))];
const STAGE_LABEL = { new: '新询问 New', ...Object.fromEntries(STAGES.map((s) => [s.key, s.label])) };
const PIPELINE_STAGES = ['qualifying', 'quoted', 'negotiating', 'confirmed', 'preparing', 'done'];
const WON_STAGES = ['confirmed', 'preparing', 'done', 'paid'];

const LOST_REASONS = [
  '距离太远', '场地不适合（味道/空间）', '价格太高', '日期没空档', '没货/不是季节',
  '选了别家', '人数太少', '预算被砍', '活动取消', '客户没回复', '其他',
];

const SOURCES = ['Google', 'WhatsApp', 'Email', '电话', '网站', '介绍', '回头客', 'Facebook/IG', '其他'];
// A new enquiry starts with one of these groups; it decides which customer details are asked for.
// The last type of each group is "other": what it is gets typed in and is stored behind it ("Corporate: Charity Gala").
const EVENT_KINDS = [
  { key: 'corporate', label: '公司活动', typesLabel: '公司活动种类', hint: '公司举办的活动', types: ['Annual Dinner', 'Team Building', 'Product Launch', 'Open Ceremony', 'Corporate'],
    other: 'Corporate', otherLabel: '其他公司活动', example: '例如：慈善晚宴、客户答谢会' },
  { key: 'personal', label: '私人活动', typesLabel: '私人活动种类', hint: '家人朋友的私人活动', types: ['Wedding', 'Family Gathering', 'Birthday', 'Private'],
    other: 'Private', otherLabel: '其他私人活动', example: '例如：宝宝满月、新居入伙' },
];
const EVENT_TYPES = EVENT_KINDS.flatMap((k) => k.types);
// Stored event type -> { type, text }: "Corporate: Charity Gala" -> Corporate + Charity Gala.
function splitEventType(v) {
  const m = /^(Corporate|Private): ([\s\S]+)$/.exec(v || '');
  return m ? { type: m[1], text: m[2] } : { type: v || '', text: '' };
}
// What pages show for a stored event type.
const eventTypeName = (v) => splitEventType(v).text || v || '';
// 'corporate', 'personal' or '' when the type does not say (no type yet, or the old 其他).
const eventKind = (v) => (EVENT_KINDS.find((k) => k.types.includes(splitEventType(v).type)) || {}).key || '';
const SETTINGS_TYPES = [
  { key: 'onsite', label: 'On-Site（客户场地）' },
  { key: 'instore', label: 'In-Store（Alor Store）' },
];
const GUEST_TYPES = ['VIP / 管理层', '一般员工', 'Worker / 工厂', '家庭亲友', '外国客户', '混合'];
const SALUTATIONS = ['Mr', 'Ms', 'Mrs', 'Dr', "Dato'", 'Datin', "Dato' Sri", 'Tan Sri', 'Puan Sri'];
// Supplier categories (Suppliers page). key is stored; label is Chinese source text.
const SUPPLIER_CATS = [
  { key: 'durian', label: '榴莲' }, { key: 'coconut', label: '椰子' }, { key: 'fruit', label: '水果' },
  { key: 'dessert', label: '甜品 / Cendol' }, { key: 'canopy', label: '帐篷 Canopy' }, { key: 'aircooler', label: '冷风机' },
  { key: 'tables', label: '桌椅' }, { key: 'transport', label: '罗里 / 运输' }, { key: 'photo', label: '摄影' }, { key: 'other', label: '其他' },
];
const PAY_TERMS = ['COD', '7 天', '30 天', '先付订金'];
const DURIAN_ALLOWED = ['还没问', '可以 · 室内', '可以 · 户外', '不可以'];
const DURIAN_PREFS = ['Musang King', 'Black Thorn', '名种', 'Mix'];
const REGIONS = ['KL', 'Selangor', 'Putrajaya', 'Negeri Sembilan', 'Melaka', 'Johor', 'Penang', 'Perak', 'Pahang', '其他'];
const COST_GROUPS = [
  { key: 'MK', label: 'Musang King' },
  { key: 'BT', label: 'Black Thorn' },
  { key: 'BRANDED', label: '名种 (XO/D101/Red Prawn/Tekka)' },
];
const TEMPLATES = [
  { key: 'onsite', label: 'On-Site' },
  { key: 'instore', label: 'In-Store' },
  { key: 'classic', label: 'Signature Classic' },
  { key: 'prestige', label: 'Signature Prestige' },
  { key: 'blank', label: '空白 / 自订' },
];
const ROLES = [
  { key: 'owner', label: 'Owner（看得到成本和毛利；价钱和账号要 Super Owner 才能改）' },
  { key: 'sales', label: 'Sales（客户、报价；看不到成本和毛利）' },
  { key: 'ops', label: 'Ops（活动、人手、收款；看不到成本和毛利）' },
];
const STAFF_ROLES = { cutter: '刀手', crew: 'Service Crew', pic: '客户对接 PIC' };
const EVENT_STATUS = {
  confirmed: '已确认', preparing: '准备中', ready: '人手齐，可出车', done: '已完成', cancelled: '已取消',
};

// Enquiry sub pages (left menu under 询问). Apart from "all", every stage belongs to exactly one page.
// Paths stay as they were, so old bookmarks keep working.
const DEAL_TABS = [
  { key: 'all', path: 'all', label: '所有询问', desc: '所有询问，不分阶段。客户来电不记得是哪个阶段时，在这里搜名字或电话。', stages: STAGES.map((x) => x.key) },
  { key: 'sales', path: 'sales', label: '洽谈中', desc: '还在谈的询问：收集资料、已报价、跟进/修改。', stages: ['qualifying', 'quoted', 'negotiating'] },
  { key: 'events', path: 'events', label: '待举办活动', desc: '客户已确认、还没举办的活动。', stages: ['confirmed', 'preparing'] },
  { key: 'follow_up', path: 'next-time', label: '日后回访', desc: '这次没做成的询问，留记录给客服日后再联络。有回访日期的排在前面。', stages: ['next_time', 'lost', 'cancelled'] },
  { key: 'closed', path: 'closed', label: '已完成活动', desc: '已经办完的活动，包括还在等收齐款的。', stages: ['done', 'paid'] },
];

module.exports = {
  STAGES, STAGE_LABEL, stageNow, withOldStages, PIPELINE_STAGES, DEAL_TABS, WON_STAGES, LOST_REASONS, SOURCES, EVENT_KINDS, EVENT_TYPES,
  splitEventType, eventTypeName, eventKind,
  SETTINGS_TYPES, GUEST_TYPES, SALUTATIONS, DURIAN_ALLOWED, DURIAN_PREFS, REGIONS, COST_GROUPS, TEMPLATES, ROLES,
  STAFF_ROLES, EVENT_STATUS, SUPPLIER_CATS, PAY_TERMS,
};
