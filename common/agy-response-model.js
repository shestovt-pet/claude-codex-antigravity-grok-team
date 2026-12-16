'use strict';
// agy, локальная база конкретного разговора. Из protobuf читаем только поля
// генерации ChatModelMetadata.response_model (19) и response_model_full (22).
// Поле 21 — название настройки, не подтверждение уровня ответа.
const fs = require('fs'), path = require('path'), os = require('os');
const invalid = () => { throw Error('Неизвестный формат метаданных agy'); };
function fields(bytes, wanted, steps) {
  const values = new Map();
  let pos = 0;
  function number() {
    let n = 0;
    for (let shift = 0; shift <= 63 && pos < bytes.length; shift += 7) {
      const b = bytes[pos++];
      if (shift === 63 && b > 1) invalid();
      n += (b & 127) * 2 ** shift;
      if (b < 128) return n;
    }
    invalid();
  }
  while (pos < bytes.length) {
    const tag = number(), key = Math.floor(tag / 8), type = tag % 8;
    if (!key || tag > 0xffffffff) invalid();
    if (wanted.includes(key) && (values.has(key) || type !== 2)) invalid();
    // CortexStepGeneratorMetadata.step_indices — repeated uint32, допускает packed и unpacked.
    if (steps && key === 2) {
      if (type === 0) { steps.push(number()); continue; }
      if (type !== 2) invalid();
      const length = number(), end = pos + length;
      if (end > bytes.length) invalid();
      while (pos < end) steps.push(number());
      if (pos !== end) invalid();
      continue;
    }
    if (type === 0) { number(); continue; }
    const size = type === 2 ? number() : type === 1 ? 8 : type === 5 ? 4 : -1;
    if (size < 0 || size > bytes.length - pos) invalid();
    if (wanted.includes(key)) values.set(key, bytes.subarray(pos, pos + size));
    pos += size;
  }
  return values;
}
function decode(data, steps) {
  try {
    const chat = fields(Buffer.from(data), [1], steps).get(1);
    if (!chat) return null;
    const response = fields(chat, [19, 22]);
    const full = response.get(22)?.toString();
    const model = full || response.get(19)?.toString();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model || '') || model === 'unknown') return null;
    return { model, field: 'agy.gen_metadata.chat_model_metadata.response_model' + (full ? '_full' : '') };
  } catch { return null; }
}
function query(id, dir, read) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id || '')) return null;
  let db;
  try {
    const file = path.join(dir || path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations'), id + '.db');
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) return null;
    db = new (require('node:sqlite').DatabaseSync)(file, { readOnly: true, allowExtension: false });
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN');
    const meta = db.prepare('SELECT cascade_id FROM trajectory_meta LIMIT 2').all();
    if (meta.length !== 1 || meta[0].cascade_id !== id) return null;
    return read(db, stat);
  } catch { return null; }
  finally { try { db?.close(); } catch {} }
}
// Не брать результат предыдущего хода при продолжении или обрыве записи.
function hasSteps(db) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='steps'").get();
}
function before(previousId, dir) {
  const start = Date.now();
  if (!previousId) return { start };
  return query(previousId, dir, db => ({ start, previousId,
    index: db.prepare('SELECT max(idx) AS n FROM gen_metadata').get().n ?? -1,
    lastStep: hasSteps(db) ? db.prepare('SELECT max(idx) AS n FROM steps').get().n ?? -1 : -1 }));
}
const MAX_BYTES = 32 * 1024 * 1024;
function responseStep(db, mark, output) {
  // PLANNER_RESPONSE=15, DONE=3. Сравнение с полным ответом до снятия меток моста.
  if (!output?.trim() || !hasSteps(db)) return null;
  const rows = db.prepare('SELECT idx, step_format, length(step_payload) AS bytes FROM steps WHERE idx > ? AND step_type=15 AND status=3 ORDER BY idx DESC')
    .all(mark.lastStep ?? -1);
  const get = db.prepare('SELECT step_payload FROM steps WHERE idx=?');
  const normalize = s => s.replace(/\r\n/g, '\n').trim();
  const answer = normalize(output);
  for (const row of rows) {
    if (!Number.isSafeInteger(row.idx) || row.step_format !== 0 || !row.bytes || row.bytes > MAX_BYTES) continue;
    const planner = fields(Buffer.from(get.get(row.idx).step_payload), [20]).get(20);
    if (!planner) continue;
    const parts = fields(planner, [1, 8]); // response, modified_response
    if ([...parts.values()].some(b => normalize(b.toString()) === answer)) return row.idx;
  }
  return null;
}
function after(id, mark, dir, output) {
  if (!mark || (mark.previousId && mark.previousId !== id)) return null;
  return query(id, dir, (db, stat) => {
    if (!mark.previousId && (!Number.isFinite(stat.birthtimeMs) || stat.birthtimeMs <= 0 ||
        !Number.isFinite(mark.start) || stat.birthtimeMs < mark.start)) return null;
    const rows = db.prepare('SELECT idx, length(data) AS bytes FROM gen_metadata WHERE idx > ? ORDER BY idx').all(mark.index ?? -1);
    if (!rows.length) return null;
    const get = db.prepare('SELECT data FROM gen_metadata WHERE idx=?');
    const seen = new Set(), linked = [];
    let last, incomplete = false, hasLinks = false, step;
    try { step = responseStep(db, mark, output); } catch { step = null; }
    for (const row of rows) {
      const steps = [];
      const value = Number.isSafeInteger(row.idx) && row.bytes > 0 && row.bytes <= MAX_BYTES
        ? decode(get.get(row.idx).data, steps) : null;
      if (steps.length) hasLinks = true;
      if (steps.includes(step)) linked.push(value);
      if (!value) incomplete = true;
      else { seen.add(value.model); last = value; }
    }
    // Не приписывать ответу служебную генерацию. Без связи требуется единогласие всех новых строк.
    const result = hasLinks ? (linked.length === 1 ? linked[0] : null) :
      (!incomplete && seen.size === 1 ? last : null);
    return { model: result?.model ?? null, field: result?.field ?? null, observedModels: [...seen] };
  });
}
module.exports = { before, after, decode };
