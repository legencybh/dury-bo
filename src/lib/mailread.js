'use strict';
// Reads an enquiry email with plain rules (no AI, nothing leaves the server) and returns the enquiry
// form's fields. Used when no AI key is set, and as the back-up when the AI cannot be reached.
// Email text comes from strangers: it is only ever searched for values, never acted on.
const { REGIONS } = require('./constants');

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MON = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const pad = (n) => String(n).padStart(2, '0');
const clip = (s, n = 200) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

// ---------- Dates ----------
function makeDate(y, m, d, ref, explicitYear) {
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  const iso = (yy) => {
    const t = new Date(Date.UTC(yy, m - 1, d));
    return t.getUTCMonth() === m - 1 ? `${yy}-${pad(m)}-${pad(d)}` : null;
  };
  if (explicitYear) return iso(y);
  const thisYear = iso(Number(ref.slice(0, 4)));
  return thisYear && thisYear >= ref ? thisYear : iso(Number(ref.slice(0, 4)) + 1);
}

// Every future date in the text: [{ iso, raw }]. Malaysian order (day first). `loose` also takes "20/1" without a year.
function findDates(text, ref, loose = false) {
  const found = [];
  const add = (m, y, mo, d) => {
    // "please reply by 5 Jan" is a deadline, not the event.
    if (/(?:\bby|before|deadline|latest|until)\s*$/i.test(text.slice(Math.max(0, m.index - 12), m.index))) return;
    const year = y ? (Number(y) < 100 ? 2000 + Number(y) : Number(y)) : 0;
    const iso = makeDate(year, mo, Number(d), ref, !!y);
    if (iso && iso >= ref && !found.some((x) => x.iso === iso)) found.push({ iso, raw: clip(m[0], 60) });
  };
  const mon = (s) => MONTHS.indexOf(s.slice(0, 3).toLowerCase()) + 1;
  for (const m of text.matchAll(/\b(20\d\d)-(\d{1,2})-(\d{1,2})\b/g)) add(m, m[1], Number(m[2]), m[3]);
  for (const m of text.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?(?:\\s+of)?[\\s\\-/]*${MON}\\b\\.?(?:[,\\s]*(20\\d\\d)\\b|[-/'](\\d\\d)\\b)?`, 'gi'))) add(m, m[3] || m[4], mon(m[2]), m[1]);
  for (const m of text.matchAll(new RegExp(`\\b${MON}\\.?\\s+(\\d{1,2})(?!\\d)(?:st|nd|rd|th)?(?:,?\\s*(20\\d\\d)\\b)?`, 'gi'))) {
    // "20 Jan 7pm": the 7 is a time, and the day came before the month.
    if (/^\s*(?:[:.]\d\d\s*)?(?:am|pm)\b/i.test(text.slice(m.index + m[0].length)) || /\d(?:st|nd|rd|th)?\s*$/.test(text.slice(0, m.index))) continue;
    add(m, m[3], mon(m[1]), m[2]);
  }
  for (const m of text.matchAll(/\b(\d{1,2})[/.](\d{1,2})[/.](20\d\d|\d\d)\b/g)) add(m, m[3], Number(m[2]), m[1]);
  if (loose) for (const m of text.matchAll(/\b(\d{1,2})\/(\d{1,2})\b(?!\/)/g)) add(m, null, Number(m[2]), m[1]);
  for (const m of text.matchAll(/(?:(20\d\d)\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号號]/g)) add(m, m[1], Number(m[2]), m[3]);
  return found;
}

// One clear date -> event_date; several or a vague one ("mid Aug") -> event_date_text.
function readDate(text, ref, loose) {
  const range = new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s*(?:-|–|to|&|and|or|/)\\s*\\d{1,2}(?:st|nd|rd|th)?\\s+${MON}\\b(?:\\s*20\\d\\d)?`, 'i').exec(text);
  if (range) return { event_date_text: clip(range[0], 60) };
  const all = findDates(text, ref, loose);
  if (all.length === 1) return { event_date: all[0].iso, raw: all[0].raw };
  if (all.length > 1) return { event_date_text: clip(all.slice(0, 3).map((x) => x.raw).join(' / '), 80) };
  const vague = new RegExp(`\\b(?:early|mid|end|late|beginning|middle)(?:[\\s-]+of)?[\\s-]+${MON}\\b(?:\\s*20\\d\\d)?`, 'i').exec(text)
    || new RegExp(`\\b${MON}\\s+20\\d\\d\\b`, 'i').exec(text) || /(?:20\d\d\s*年\s*)?\d{1,2}\s*月\s*(?:初|中旬|中|底|尾)/.exec(text) || /\bnext month\b|下个月/i.exec(text);
  return vague ? { event_date_text: clip(vague[0], 60) } : {};
}

// ---------- Times ----------
function hm(h, m, ap) {
  let hour = Number(h); const min = Number(m || 0);
  if (ap) { if (hour < 1 || hour > 12) return null; hour = hour % 12 + (/^p/i.test(ap) ? 12 : 0); }
  return hour < 24 && min < 60 ? `${pad(hour)}:${pad(min)}` : null;
}
function readTime(text) {
  const AP = '(am|pm|a\\.m\\.?|p\\.m\\.?)';
  let m = new RegExp(`\\b(\\d{1,2})(?:[:.](\\d{2}))?\\s*${AP}?\\s*(?:-|–|~|to|until|till)\\s*(\\d{1,2})(?:[:.](\\d{2}))?\\s*${AP}`, 'i').exec(text);
  if (m) {
    // "7 - 10pm": the first one is pm too, unless that would run backwards ("11 - 2pm").
    let start = hm(m[1], m[2], m[3] || m[6]); const end = hm(m[4], m[5], m[6]);
    if (!m[3] && start && end && start > end) start = hm(m[1], m[2], /^p/i.test(m[6]) ? 'am' : 'pm');
    if (start && end) return { event_start: start, event_end: end, raw: clip(m[0]) };
  }
  m = /\b([01]?\d|2[0-3])[:.]?([0-5]\d)\s*(?:hrs?)?\s*(?:-|–|~|to)\s*([01]?\d|2[0-3])[:.]?([0-5]\d)\s*(?:hrs?)\b/i.exec(text) || /\b([01]?\d|2[0-3]):([0-5]\d)\s*(?:-|–|~|to)\s*([01]?\d|2[0-3]):([0-5]\d)\b/.exec(text);
  if (m) return { event_start: hm(m[1], m[2]), event_end: hm(m[3], m[4]), raw: clip(m[0]) };
  m = new RegExp(`\\b(\\d{1,2})(?:[:.](\\d{2}))?\\s*${AP}`, 'i').exec(text);
  if (m && !/\b(?:call|reply|contact|reach)\b[^.\n]{0,25}$/i.test(text.slice(0, m.index))) { const s = hm(m[1], m[2], m[3]); if (s) return { event_start: s, raw: clip(m[0]) }; }
  const zh = [...text.matchAll(/(上午|早上|中午|下午|傍晚|晚上|晚)\s*(\d{1,2})\s*(?:[点點时時]|[:：])\s*(半|\d{1,2})?/g)].slice(0, 2)
    .map((z) => hm(z[2] === '12' ? 12 : z[2], z[3] === '半' ? 30 : z[3], /上午|早上/.test(z[1]) ? 'am' : 'pm')).filter(Boolean);
  if (zh.length) return { event_start: zh[0], ...(zh[1] && zh[1] > zh[0] ? { event_end: zh[1] } : {}), raw: '' };
  return {};
}

// ---------- Numbers ----------
const WHO = '(?:pax|people|persons?|guests?|heads|attendees|participants|staffs?|employees|colleagues|workers|orang|人|位|名)';
function readPax(text, bare = false) {
  const n = (s) => Number(String(s).replace(/,/g, ''));
  // A range is planned for the larger number.
  let m = new RegExp(`(\\d[\\d,]*)\\s*(?:-|–|~|to|至|到)\\s*(\\d[\\d,]*)\\s*(?:\\+\\s*)?${WHO}`, 'i').exec(text);
  if (m) return { pax: Math.max(n(m[1]), n(m[2])), raw: clip(m[0]) };
  m = new RegExp(`(\\d[\\d,]*)\\s*\\+?\\s*(?:[a-z]+\\s+)?${WHO}`, 'i').exec(text) || (bare && /(\d[\d,]*)(?:\s*(?:-|–|to)\s*(\d[\d,]*))?/.exec(text));
  if (!m) return {};
  const pax = Math.max(n(m[1]), bare && m[2] ? n(m[2]) : 0);
  return pax > 0 && pax <= 20000 ? { pax, raw: clip(m[0]) } : {};
}
const PHONE = /(?:\+?\s?6?0)\s?-?1\d[\s-]?\d{3,4}[\s-]?\d{3,4}\b|(?:\+?\s?6)?0[3-9]\d?[\s-]?\d{3,4}[\s-]?\d{4}\b|\+\d{1,3}[\s-]?\d{2,4}[\s-]?\d{3,4}[\s-]?\d{3,4}\b/g;
const digits = (s) => String(s || '').replace(/\D/g, '');
function readPhone(text, ours) {
  const own = (ours.phones || []).map((p) => digits(p).slice(-8)).filter(Boolean);
  const all = (text.match(PHONE) || []).map((s) => s.trim()).filter((s) => !own.includes(digits(s).slice(-8)));
  return all.find((s) => /^\+?\s?6?0?\s?-?1\d/.test(s.replace(/\s/g, ''))) || all[0] || '';
}

// ---------- "Label: value" lines ----------
const LABELS = [
  ['company_name', /^(?:company|company name|name of company|organi[sz]ation|syarikat|nama syarikat|公司|公司名称|公司名字|公司名)$/],
  ['company_address', /^(?:company address|billing address|office address|address|alamat|公司地址|账单地址|地址)$/],
  ['contact_name', /^(?:name|full name|your name|contact|contact name|contact person|person in charge|pic|attn|nama|姓名|名字|全名|联络人|联系人|联络人全名)$/],
  ['contact_salutation', /^(?:salutation|title|how should we address you|称呼|怎么称呼您)$/],
  ['contact_phone', /^(?:phone|phone number|phone no|contact no|contact number|tel|tel no|telephone|mobile|mobile no|mobile number|hp|hp no|h\/p|handphone|whatsapp|whatsapp no|no telefon|电话|手机|联络电话|联系电话|电话号码|手机号码)$/],
  ['contact_position', /^(?:position|job title|designation|role|jawatan|职位)$/],
  ['event_type', /^(?:occasion|event type|type of event|event|event name|活动类型|活动)$/],
  ['when', /^(?:date|event date|date of event|preferred date|tarikh|date and time|date & time|date\/time|time|event time|start time|start and end time|masa|日期|活动日期|时间|活动时间|日期和时间|开始和结束时间)$/],
  ['venue', /^(?:venue|venue name|event venue|location|event location|place|lokasi|tempat|地点|活动地点|场地|场地名称)$/],
  ['venue_address', /^(?:venue address|event address|delivery address|场地地址|活动地址)$/],
  ['setting', /^(?:at your venue,? or at our store|在您的场地[，,]?还是我们的店)$/],
  ['pax', /^(?:pax|no of pax|number of pax|number of guests|no of guests|number of people|guests|headcount|estimated pax|expected pax|bilangan|人数)$/],
  ['guest_type', /^(?:type of guests|who are the guests|guest type|客群|客人是哪一类)$/],
  ['durian', /^(?:durian|durians|durian type|durian types|durian varieties|type of durian|types of durian|durian varieties you would like|榴莲|榴莲种类|想要的榴莲种类)$/],
  ['durian_allowed', /^(?:is durian allowed at the venue|durian allowed|场地可以吃榴莲吗)$/],
  ['budget', /^(?:budget|estimated budget|预算)$/],
];
const labelKey = (s) => {
  const k = s.toLowerCase().replace(/[（(][^)）]*[)）]/g, '').replace(/[?？.*#]/g, '').replace(/\s+/g, ' ').trim();
  return (LABELS.find(([, re]) => re.test(k)) || [])[0];
};
function readLabels(text) {
  const out = {};
  const lines = text.split('\n').map((l) => l.replace(/^[\s>*•·\-–]+/, '').replace(/^\d{1,2}[.)]\s*/, '').trim());
  lines.forEach((line, i) => {
    const m = /^([^:：]{1,80})\s*[:：]\s*(.*)$/.exec(line);
    const key = m && labelKey(m[1]);
    if (!key) return;
    // "Date: Mon, 28 Dec 2026" in the header of a forwarded or quoted email.
    if (key === 'when' && [lines[i - 1], lines[i + 1]].some((x) => /^(?:from|to|cc|sent|subject)\s*:/i.test(x || ''))) return;
    let value = m[2].trim();
    if (/address$/.test(key)) { // an address may run over the next lines
      for (let j = i + 1; j < Math.min(lines.length, i + 4) && lines[j] && !/^[^:：]{1,80}[:：]/.test(lines[j]); j++) value += (value ? ', ' : '') + lines[j];
      value = value.replace(/,\s*,/g, ',');
    }
    if (!value || /^(?:n\/?a|nil|-+|tbc|tbd|\?)$/i.test(value)) return;
    if (key === 'when') out.when = (out.when ? out.when + ' ' : '') + value;
    else if (!out[key]) out[key] = clip(value, 300);
  });
  return out;
}

// ---------- People and companies ----------
const TITLES = [[/^(?:mr|encik|en|先生)$/i, 'Mr'], [/^(?:ms|miss|cik|小姐|女士)$/i, 'Ms'], [/^(?:mrs|puan|pn|madam|mdm|太太)$/i, 'Mrs'], [/^dr$/i, 'Dr'],
  [/^dato['’]?\s*sri$/i, "Dato' Sri"], [/^(?:dato|datuk)['’]?$/i, "Dato'"], [/^datin$/i, 'Datin'], [/^tan sri$/i, 'Tan Sri'], [/^puan sri$/i, 'Puan Sri']];
const TITLE_WORDS = "(Dato['’]?\\s*Sri|Tan Sri|Puan Sri|Dato['’]?|Datuk|Datin|Mrs|Mr|Ms|Miss|Mdm|Madam|Dr|Encik|Puan|Cik)";
const toTitle = (s) => { const k = String(s || '').replace(/\.$/, '').trim(); return (TITLES.find(([re]) => re.test(k)) || [])[1] || ''; };
// "Ms. Tan Mei Ling" -> { contact_salutation: 'Ms', contact_name: 'Tan Mei Ling' }
function splitName(s) {
  const raw = clip(String(s || '').replace(/https?:\S+|[<>"]/g, ''), 80);
  let m = new RegExp(`^${TITLE_WORDS}\\b\\.?['’]?\\s+(.+)$`, 'i').exec(raw);
  if (m) return { contact_salutation: toTitle(m[1]), contact_name: m[2].trim() };
  m = new RegExp(`^(.+?)\\s*\\(\\s*${TITLE_WORDS}\\.?\\s*\\)$`, 'i').exec(raw);
  if (m) return { contact_salutation: toTitle(m[2]), contact_name: m[1].trim() };
  m = /^(.{1,10}?)(先生|小姐|女士|太太)$/.exec(raw);
  if (m) return { contact_salutation: toTitle(m[2]), contact_name: m[1].trim() };
  return { contact_name: raw };
}
const COMPANY_END = '(?:Sdn\\.?\\s*Bhd\\.?|Berhad|Bhd\\.?|Pte\\.?\\s*Ltd\\.?|PLT|LLP|Enterprise|Holdings)';
const looksPerson = (s) => /^[\p{L}][\p{L}'’.\-/ ]{1,50}$/u.test(s || '') && !new RegExp(COMPANY_END, 'i').test(s) && !/\b(?:admin|sales|info|marketing|team|support|enquiry|department|hr|office|account|purchasing)\b/i.test(s);
const JOB = /\b(?:manager|executive|director|assistant|officer|coordinator|secretary|head of|engineer|supervisor|founder|ceo|cfo|coo|admin(?:istrator)?|specialist|consultant|lead|president|planner|accountant|hr)\b|经理|主任|秘书|助理|总监|老板|执行员/i;

function readCompany(text, ours) {
  const own = (ours.names || []).map((n) => n.toLowerCase());
  const mine = (n) => own.some((o) => o && (n.toLowerCase().includes(o) || o.includes(n.toLowerCase())));
  for (const m of text.matchAll(new RegExp(`((?:[A-Z0-9][\\w&.'’()\\-]*[ \\t]+(?:(?:and|of|&)[ \\t]+)?){1,7}${COMPANY_END})(?![a-z])`, 'g'))) {
    const n = clip(m[1].replace(/^(?:From|At|We|I|Hi|Dear|The)\s+(?=[A-Z])/, ''), 120);
    if (!mine(n)) return n;
  }
  const zh = /([\u4e00-\u9fffA-Za-z&()（） ]{2,30}?(?:有限公司|公司|集团))/.exec(text.replace(/我们公司|贵公司|公司(?:地址|名|活动|年会|晚宴|同事|员工)/g, ' '));
  if (zh) { const n = zh[1].replace(/^.*(?:我是|我们是|来自|代表)/, '').trim(); if (n.length > 2 && !mine(n)) return clip(n, 120); }
  return '';
}

// ---------- Choices on the form ----------
const EVENT_TYPE = [[/annual dinner|年会|周年晚宴/i, 'Annual Dinner'], [/team[\s-]?building|团建/i, 'Team Building'], [/product launch|产品发布/i, 'Product Launch'],
  [/wedding|婚礼|婚宴/i, 'Wedding'], [/(?:open(?:ing)?|grand opening) ceremony|grand opening|office opening|开幕|开张/i, 'Open Ceremony'], [/birthday|生日/i, 'Birthday'], [/family gathering|家庭聚会/i, 'Family Gathering'], [/private (?:party|event)|house party/i, 'Private'],
  [/corporate|company event|staff (?:appreciation|event|party|gathering)|client appreciation|公司活动|员工活动/i, 'Corporate']];
const GUEST_TYPE = [[/\bvips?\b|management|directors|贵宾|管理层/i, 'VIP / 管理层'], [/factory|production workers|\bworkers\b|工厂|工人/i, 'Worker / 工厂'], [/foreign(?:ers)?\b|overseas|international (?:clients|guests)|tourists|外国/i, '外国客户'],
  [/\bstaffs?\b|employees|colleagues|team members|员工|同事/i, '一般员工'], [/\bfamily\b|\bfriends\b|relatives|家人|亲友|朋友/i, '家庭亲友']];
const REGION = [[/kuala lumpur|\bKL\b|吉隆坡/i, 'KL'], [/selangor|petaling jaya|\bPJ\b|shah alam|subang|klang|puchong|cyberjaya|雪兰莪/i, 'Selangor'], [/putrajaya|布城/i, 'Putrajaya'], [/negeri sembilan|seremban|nilai|森美兰/i, 'Negeri Sembilan'],
  [/melaka|malacca|马六甲/i, 'Melaka'], [/johor|\bJB\b|柔佛|新山/i, 'Johor'], [/penang|pulau pinang|butterworth|槟城/i, 'Penang'], [/\bperak\b|ipoh|霹雳|怡保/i, 'Perak'], [/pahang|kuantan|genting|bentong|raub|彭亨|云顶/i, 'Pahang']];
const pickOne = (table, text) => (table.find(([re]) => re.test(text)) || [])[1] || '';
// The customer's own words behind a choice, e.g. "petaling jaya" for Selangor.
const wordsFor = (table, v, text) => { const t = table.find(([, x]) => x === v); const m = t && t[0].exec(text); return m ? m[0] : ''; };
const readRegion = (text) => { const r = pickOne(REGION, text); return REGIONS.includes(r) ? r : ''; };
const AT_OURS = /\b(?:your|dury dury|alor)\s+(?:store|shop|outlet|restaurant|place|premises)\b|jalan alor|dine[\s-]?in|in[\s-]store|你们的?店|到店/i;
const AT_THEIRS = /\b(?:our|my|the|client'?s?)\s+(?:office|venue|premises|factory|house|home|place|site|hall|condo|building)\b|on[\s-]?site|我们的?(?:办公室|场地|公司|工厂)|我家|上门/i;
function readSetting(text) {
  if (AT_OURS.test(text)) return 'instore';
  if (AT_THEIRS.test(text)) return 'onsite';
  return '';
}
function readAllowed(text) {
  if (/^\s*no\b|不可以|不能|durians? (?:is|are) not (?:allowed|permitted)|no durians? allowed/i.test(text)) return '不可以';
  if (/outdoor|户外/i.test(text)) return '可以 · 户外';
  if (/indoor|室内/i.test(text)) return '可以 · 室内';
  return '';
}

// ---------- Products ----------
const ALIASES = [[/musang\s*king|mao\s*shan\s*wang|\bmsw\b|\bmk\b|\bd\s?197\b|猫山王/i, /musang king/i], [/black\s*thorn|\bd\s?200\b|ochee|黑刺/i, /black thorn/i], [/\bxo\b|\bd\s?24\b/i, /\bXO\b/],
  [/\bd\s?101\b/i, /D101/], [/red\s*prawn|udang\s*merah|\bd\s?175\b|红虾/i, /red prawn/i], [/\btekka\b|\bd\s?160\b|竹脚/i, /tekka/i],
  [/mangosteens?|山竹/i, /^mangosteen/i], [/rambutans?|红毛丹/i, /^rambutan/i], [/jackfruits?|波罗蜜/i, /^jackfruit/i], [/\bguavas?\b|番石榴/i, /^guava/i], [/\bpomelos?\b|柚子/i, /^pomelo/i], [/\bbananas?\b|香蕉/i, /^banana/i],
  [/coconuts?|椰子/i, /^fresh coconut/i], [/\bcendol\b|煎蕊/i, /^cendol/i], [/durian mochi|榴莲麻糬/i, /^durian mochi/i], [/durian pancakes?|榴莲班戟/i, /^durian pancake/i], [/shine muscat/i, /^shine muscat/i],
  [/canop(?:y|ies)|\btents?\b|帐篷/i, /^canopy/i], [/air[\s-]?coolers?|冷风机/i, /^air cooler/i], [/gensets?|generators?|发电机/i, /^genset/i], [/tables?\s*(?:and|&|\+)\s*chairs?|桌椅/i, /^round table/i], [/live station/i, /^live station/i], [/videograph(?:y|er)|摄影师/i, /^videography/i]];
// -> { productId: qty } ; qty 0 = wanted, amount not said (the form then suggests one).
function readItems(text, cat) {
  const out = {};
  const all = [...cat.durian, ...cat.fruit, ...cat.service];
  for (const [re, name] of ALIASES) {
    const p = all.find((x) => name.test(x.name));
    if (!p) continue;
    for (const m of text.matchAll(new RegExp(re.source, 'gi'))) {
      const before = text.slice(Math.max(0, m.index - 24), m.index);
      if (/\b(?:no|not|without|except|don'?t (?:want|need|like))\s+(?:\w+\s+)?$|(?:不要|不用|不需要)[^，,。\n]{0,4}$/i.test(before)) continue;
      const q = /(\d+(?:\.\d+)?)\s*(?:kgs?|kilos?|公斤)\s*(?:of\s+|的)?$/i.exec(before) || /^\s*(?:\([^)]*\)\s*)?[-:x×]?\s*(\d+(?:\.\d+)?)\s*(?:kgs?|kilos?|公斤)/i.exec(text.slice(m.index + m[0].length));
      out[p.id] = q && p.unit === 'kg' ? Number(q[1]) : (out[p.id] || 0);
    }
  }
  return out;
}

// Is this a customer asking for an event, or a sales pitch / newsletter?
function looksEnquiry(subject, text) {
  const s = `${subject || ''}\n${text}`.replace(/https?:\S+|\b\S+@\S+|\bwww\.\S+|\bdurydury\.com\S*|dury\s*dury/gi, ' ');
  if (/\bSEO\b|backlinks?|guest post|google ranking|rank(?:ing)? (?:your|on)|web(?:site)? (?:design|development|traffic)|lead generation|unsubscribe|digital marketing|we (?:offer|provide|specialize|specialise)|our (?:services|solutions|company offers)|crypto|loan offer/i.test(s)) return false;
  const durian = /durian|榴莲|榴槤|musang king|猫山王|black thorn/i.test(s);
  const ask = [/quot(?:e|ation)|报价|price|价钱|价格|多少钱/i, /buffet|cater|自助/i, /\bevent\b|party|dinner|gathering|活动|聚会/i, /\d\s*(?:pax|people|guests|人)/i, /enquir|inquir|询问|interested|book(?:ing)?\b|预订/i].filter((re) => re.test(s)).length;
  return durian ? ask >= 1 : ask >= 3;
}

/* Read one email. m = { subject, text (new part), full (whole email), name, addr }; ref = the day it was sent (YYYY-MM-DD);
   ours = { names, phones } of our own company; cat = products on the form.
   Returns { enquiry, fields, items, quotes } — quotes[field] = the words it came from. */
function readEmail(m, { ref, cat, ours = {} }) {
  const text = String(m.text || '').replace(/\r/g, '');
  const all = `${m.subject || ''}\n${text}`.replace(/https?:\S+/g, ' ');
  const f = {}; const quotes = {};
  const set = (k, v, quote) => { if ((v || v === 0) && !f[k]) { f[k] = v; quotes[k] = clip(quote || v, 120); } };
  // Answers typed after our own questions often sit in the quoted part, so labels are read from the whole email too.
  const L = { ...readLabels(String(m.full || '').replace(/\r/g, '')), ...readLabels(text) };

  const labelled = L.contact_name ? splitName(L.contact_name) : null;
  if (labelled && looksPerson(labelled.contact_name)) { set('contact_salutation', labelled.contact_salutation); set('contact_name', labelled.contact_name); }
  if (L.contact_salutation) set('contact_salutation', toTitle(L.contact_salutation));
  const self = /(?:my name is|this is|i am|i['’]m)\s+((?:(?:Mr|Ms|Mrs|Dr)\.?\s+)?[A-Z][a-z]+(?:\s+[A-Z][a-zA-Z'’]*){0,4})/.exec(text);
  const lines = text.split('\n').map((x) => x.trim());
  const end = lines.findIndex((x) => /^(?:(?:best|kind|warm(?:est)?|many)?\s*(?:regards|thanks|wishes)|thank you|yours\s+\w+|sincerely|cheers|谢谢|此致)[\s,.!，。]*$/i.test(x));
  const sign = end >= 0 ? lines.slice(end + 1).filter(Boolean).slice(0, 8) : [];
  const signName = sign[0] && looksPerson(splitName(sign[0]).contact_name) && sign[0].split(/\s+/).length <= 6 ? splitName(sign[0]) : null;
  if (signName) set('contact_salutation', signName.contact_salutation, sign[0]);
  const header = splitName(m.name);
  if (looksPerson(header.contact_name) && /\s|[\u4e00-\u9fff]/.test(header.contact_name)) { set('contact_name', header.contact_name); set('contact_salutation', header.contact_salutation); }
  if (signName) set('contact_name', signName.contact_name);
  if (self) { const s = splitName(self[1]); set('contact_name', s.contact_name); set('contact_salutation', s.contact_salutation); }
  const zh = /([\u4e00-\u9fff])(先生|小姐|女士|太太)/.exec(text);
  if (zh && !f.contact_name) { set('contact_name', zh[1], zh[0]); set('contact_salutation', toTitle(zh[2]), zh[0]); }
  if (looksPerson(header.contact_name)) set('contact_name', header.contact_name);

  set('company_name', L.company_name || readCompany(all, ours));
  if (!f.company_name) { const from = /\bfrom\s+([A-Z][\w&'’-]*(?:\s+[A-Z][\w&'’-]*){0,4})(?=\s*(?:[.,\n(]|and\b|we\b|here\b|$))/.exec(text); if (from && self && !readRegion(from[1])) set('company_name', from[1]); }
  set('contact_phone', readPhone(L.contact_phone || '', ours) || readPhone(all, ours));
  set('contact_position', L.contact_position || clip((sign.slice(1).find((x) => JOB.test(x) && x.length < 60 && !new RegExp(COMPANY_END, 'i').test(x)) || '').split(/[|,]/).find((x) => JOB.test(x)), 80));
  const isAddress = (x) => /\b\d{5}\b/.test(x) && /[A-Za-z\u4e00-\u9fff]{3}/.test(x);
  const k = sign.findIndex(isAddress);
  set('company_address', L.company_address || (k >= 0 ? clip([sign[k - 1] && /^(?:no\.?|lot|level|unit|suite|jalan|\d)/i.test(sign[k - 1]) ? sign[k - 1] : '', sign[k]].filter(Boolean).join(', ').replace(/,\s*,/g, ','), 300) : ''));

  const body = end >= 0 ? `${m.subject || ''}\n${lines.slice(0, end).join('\n')}` : all;
  const d = L.when ? readDate(L.when, ref, true) : {};
  const date = d.event_date || d.event_date_text ? d : readDate(body, ref, false);
  set('event_date', date.event_date, date.raw); set('event_date_text', date.event_date_text);
  let time = L.when ? readTime(L.when) : {};
  if (!time.event_start) time = readTime(body);
  set('event_start', time.event_start, time.raw); set('event_end', time.event_end, time.raw);

  if (L.venue && isAddress(L.venue) && !L.venue_address) { set('venue', L.venue.split(',')[0]); set('venue_address', L.venue); }
  set('venue', L.venue); set('venue_address', L.venue_address);
  if (!f.venue) {
    const v = /\b(?:venue (?:is|will be)(?: at)?|held at|(?:event|party|dinner) (?:is |will be )?at|located at|address is)\s+(?:the\s+)?([A-Z0-9][^\n.;]{3,120})/.exec(body);
    if (v) { const s = v[1].split(/\s+(?:on|for|from|with)\s+(?=\d|[a-z])/)[0].replace(/[,\s]+$/, ''); if (isAddress(s)) { set('venue', s.split(',')[0]); set('venue_address', s); } else set('venue', clip(s, 120)); }
  }
  set('region', readRegion([f.venue, f.venue_address].filter(Boolean).join(' ')) || readRegion(body));
  const pax = L.pax ? readPax(L.pax, true) : readPax(body);
  set('pax', pax.pax, pax.raw);
  set('event_type', pickOne(EVENT_TYPE, `${L.event_type || ''}\n${body}`));
  set('guest_type', pickOne(GUEST_TYPE, L.guest_type || '') || pickOne(GUEST_TYPE, body));
  set('setting', (L.setting && (/\b(?:your|alor|store)\b|店/i.test(L.setting) && !/\b(?:our|my)\b|我们/i.test(L.setting) ? 'instore' : 'onsite')) || (f.venue ? (/jalan alor|dury dury/i.test(f.venue) ? 'instore' : 'onsite') : '') || readSetting(body));
  set('durian_allowed', L.durian_allowed ? readAllowed(L.durian_allowed) : '');
  const b = /\bRM\s?([\d,]+(?:\.\d+)?)\s*(k)?/i.exec(L.budget || (/budget|预算/i.test(body) ? body.slice(body.search(/budget|预算/i)) : ''));
  if (b) set('budget', Number(b[1].replace(/,/g, '')) * (b[2] ? 1000 : 1), b[0]);
  // Say which words a picked choice came from.
  const said = `${f.venue || ''}\n${f.venue_address || ''}\n${Object.values(L).join('\n')}\n${body}`;
  for (const [key, table] of [['region', REGION], ['event_type', EVENT_TYPE], ['guest_type', GUEST_TYPE]]) if (f[key]) quotes[key] = clip(wordsFor(table, f[key], said), 120);
  if (f.setting) quotes.setting = clip(L.setting || f.venue || ((f.setting === 'instore' ? AT_OURS : AT_THEIRS).exec(body) || [''])[0], 120);
  if (f.durian_allowed) quotes.durian_allowed = clip(L.durian_allowed, 120);
  const items = readItems(`${body}\n${L.durian || ''}`, cat);
  return { enquiry: looksEnquiry(m.subject, text), fields: f, items, quotes };
}

module.exports = { readEmail, findDates, readDate, readTime, readPax, readLabels, looksEnquiry, digits, clip };
