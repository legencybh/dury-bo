// Dury BO backup receiver. Lives in the owner's own Google account (script.google.com).
// Dury BO sends its backup here once a day; this saves it in the Drive folder below.
var KEY = '__KEY__';
var FOLDER = 'Dury BO Backup';
var EXCEL = 'Dury BO Summary.xlsx'; // the file to open and read; only the newest one is kept
var KEEP_DAYS = 30;    // keep every backup this long
var KEEP_MONTHS = 12;  // after that, keep the first backup of each month this long

function doPost(e) {
  var out;
  try { out = save(JSON.parse(e.postData.contents)); } catch (err) { out = { ok: false, error: String(err && err.message || err) }; }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function save(b) {
  if (!b || b.key !== KEY) return { ok: false, error: 'bad key' };
  if (b.files) return { ok: true, files: b.files.map(saveDocument) };
  var excel = b.name === EXCEL;
  if (!excel && !/^dury-bo-[0-9-]+\.db\.gz(\.part\d+of\d+)?$/.test(b.name)) return { ok: false, error: 'bad name' };
  var folder = getFolder();
  var file = folder.createFile(Utilities.newBlob(Utilities.base64Decode(b.data), excel ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/gzip', b.name));
  if (file.getSize() !== b.size) { file.setTrashed(true); return { ok: false, error: 'incomplete upload' }; }
  if (b.last) tidy(folder, new Date());
  if (excel) {
    var same = folder.getFilesByName(EXCEL);
    while (same.hasNext()) { var old = same.next(); if (old.getId() !== file.getId()) old.setTrashed(true); }
  }
  var account = '';
  try { account = folder.getOwner().getEmail(); } catch (err) { /* only used to show which account this is */ }
  return { ok: true, name: b.name, size: file.getSize(), folder: folder.getUrl(), account: account };
}

// Quotations, invoices and payment slips, each in its own subfolder. A newer version of the same document takes the
// place of the old one (b.old = the file saved last time).
var TYPES = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };
function saveDocument(b) {
  if (['Quotations', 'Invoices', 'Payment Slips'].indexOf(b.dir) < 0 || !TYPES[b.type]) throw new Error('bad file');
  var folder = getFolder(b.dir);
  var file = folder.createFile(Utilities.newBlob(Utilities.base64Decode(b.data), b.type, b.name));
  if (file.getSize() !== b.size) { file.setTrashed(true); throw new Error('incomplete upload'); }
  if (b.old) {
    try {
      var old = DriveApp.getFileById(b.old), parents = old.getParents();
      while (parents.hasNext()) if (parents.next().getId() === folder.getId()) old.setTrashed(true);
    } catch (err) { /* already deleted by hand */ }
  }
  return { id: file.getId(), size: file.getSize() };
}

// The backup folder, or one of its subfolders. Found again by its id, so it may be renamed or moved.
function getFolder(sub) {
  var props = PropertiesService.getScriptProperties();
  var name = sub ? 'folder ' + sub : 'folder';
  var id = props.getProperty(name);
  if (id) {
    try { var f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; } catch (err) { /* deleted: make a new one */ }
  }
  var made = sub ? getFolder().createFolder(sub) : DriveApp.createFolder(FOLDER);
  props.setProperty(name, made.getId());
  return made;
}

// Old backups go to the Drive bin. Only files this script saved are touched.
function tidy(folder, now) {
  var day = 24 * 3600 * 1000, old = [], it = folder.getFiles();
  while (it.hasNext()) {
    var f = it.next(), at = f.getDateCreated();
    if (/^dury-bo-[0-9-]+\.db\.gz/.test(f.getName()) && now - at > KEEP_DAYS * day) old.push({ f: f, at: at, set: f.getName().split('.db.gz')[0] });
  }
  old.sort(function (a, b) { return a.at - b.at; });
  var first = {};
  old.forEach(function (x) {
    var month = x.at.toISOString().slice(0, 7);
    if (!first[month]) first[month] = x.set;
    if (first[month] !== x.set || now - x.at > KEEP_MONTHS * 31 * day) x.f.setTrashed(true);
  });
}
