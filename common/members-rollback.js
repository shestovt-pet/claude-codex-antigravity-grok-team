'use strict';
const fs = require('fs'), path = require('path');
function changes(state) {
  const store = require('./members-store').create(state);
  if (![store.file, store.good, store.log].some(file => fs.existsSync(file))) return [];
  // Даже начальная инициализация создаёт формат, которого база не понимает.
  // Повреждение читается через last-good; утрата обоих снимков запрещает откат.
  const snapshot = store.read({ initialize: false });
  return [{ rev: snapshot.rev, phase: snapshot.phase }];
}
function blockers(state, releases) {
  const entries = changes(state);
  if (require('./members-kimi').recorded(state) && (!releases.length || releases.some(r => !require('./members-kimi').compatible(r))))
    return ['Журнал содержит kimi-cli: возврат на старый код запрещён; только исправление вперёд или аварийная пауза Kimi тем же новым кодом.'];
  if (!entries.length) return [];
  // remove оставляет запись removed, а старый код проверяет также все снимки из журнала.
  const store = require('./members-store').create(state);
  const hasLocal = snapshot => snapshot?.members.some(m => m.adapter === 'local-http');
  if ((hasLocal(store.read({ initialize: false })) || store.history().some(e => hasLocal(e.after))) &&
      (!releases.length || releases.some(r => !supportsLocal(r))))
    return ['Реестр или его журнал содержит local-http: откат на выпуск без поддержки Qwen запрещён. Удаление участника сохраняет историю.'];
  if (releases.length && releases.every(r => fs.existsSync(path.join(r, 'common', 'members-store.js')))) return [];
  return entries.map(e => 'members.json: phase ' + e.phase + ', rev ' + e.rev);
}
function supportsLocal(release) {
  try { return /['"]local-http['"]/.test(fs.readFileSync(path.join(release, 'common', 'members-store.js'), 'utf8')); }
  catch { return false; }
}
function assert(state, releases) {
  const reasons = blockers(state, releases);
  if (reasons.length) throw Error('Откат ниже кандидата А запрещён: существует реестр с phase. Мешающие записи: ' + reasons.join('; '));
}
module.exports = { blockers, assert, changes };
