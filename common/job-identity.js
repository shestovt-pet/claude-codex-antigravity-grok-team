'use strict';
// Участник поручения определяется хранилищем карточки, а не MOST_CLIENT или аргументами вызова.
function currentJob() {
  const id = require('./access').routeSender.getStore()?.chain?.parentJob || process.env.MOST_JOB_ID;
  return byId(id);
}
function byId(id) {
  if (!id || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) return null;
  try {
    // Для имени отправителя нужны только файлы его номера. Полная сверка живых
    // процессов, цепочки и подписей остаётся в job-chain при допуске и запуске.
    const fs = require('fs'), path = require('path'), store = require('./team-store'), roots = store.roots();
    let hit = null;
    for (const member of require('./members').scanIds) {
      const dir = roots[member];
      const bundle = path.join(dir, id, 'card.json'), flat = path.join(dir, id + '.json');
      const cardFile = fs.statSync(bundle, { throwIfNoEntry: false }) ? bundle : flat;
      // scan пропускает плоскую копию при наличии card.json. У agy плоских карточек нет.
      if (cardFile === flat && (!fs.statSync(flat, { throwIfNoEntry: false })?.isFile() || store.bundleOnly(member))) continue;
      if (hit || !require('./paths').isInsideReal(cardFile, dir)) return null;
      const job = require('./cards').readCard(cardFile);
      if (job.id !== id) return null;
      hit = { ...job, member, archived: !!job.archived, cardFile };
    }
    return hit;
  } catch { return null; }
}
function memberId(client) {
  if (client === 'job' || client === 'claude-print' && process.env.MOST_JOB_ID)
    return currentJob()?.member || null;
  return client === 'claude-print' ? 'claude' : client;
}
module.exports = { currentJob, memberId, byId };
