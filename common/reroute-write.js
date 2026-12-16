'use strict';

const fs = require('fs'), path = require('path');
const { execFile, spawnSync } = require('child_process');
const { promisify } = require('util');
const { childPids, boundOf } = require('./dead-jobs');
const { createHash } = require('crypto');
const sha = data => createHash('sha256').update(data).digest('hex');

function snapshot(folder) {
  const root = fs.realpathSync(folder), rootStat = fs.lstatSync(root);
  const git = spawnSync('git', ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'],
    { cwd: root, encoding: 'utf8', windowsHide: true });
  const entries = {};
  if (git.status === 0) {
    const records = git.stdout.split('\0').filter(Boolean);
    for (let i = 0; i < records.length; i++) {
      const status = records[i].slice(0, 2), file = records[i].slice(3);
      entries[file] = status;
      if (/[RC]/.test(status)) entries[records[++i]] = status;
    }
  }
  return { root, entries, identity: { dev: rootStat.dev, ino: rootStat.ino } };
}

async function stop(card) {
  const excluded = new Set([process.pid, card.owner?.pid, card.apply?.owner?.pid]);
  const pids = childPids(card).filter(pid => !excluded.has(pid));
  if (!pids.length) {
    if ((!card.stopUnconfirmed && card.status !== 'running') || card.stopConfirmed) return;
    throw Error('У идущего поручения нет подтверждённого номера процесса.');
  }
  const snapshot = require('./stop-confirm').processSnapshot;
  const before = await snapshot();
  const targets = new Set();
  for (const pid of pids) {
    const processRow = before.get(pid);
    if (!processRow) continue;
    const born = Date.parse(processRow.startedAt);
    const upper = boundOf(card, pid, Date.parse(card.finishedAt || card.childStartedAt || card.agyStartedAt));
    const lower = Date.parse(card.startedAt || card.createdAt);
    if (![born, upper, lower].every(Number.isFinite)) throw Error('Не удалось установить принадлежность процесса ' + pid + '.');
    if (born >= lower && born <= upper) targets.add(pid);
  }
  // Запоминаем наблюдаемых потомков перед остановкой корней: после taskkill связь с родителем может исчезнуть.
  for (const row of before.values()) {
    let node = row;
    const seen = new Set();
    while (node && !seen.has(node.pid) && !excluded.has(node.pid)) {
      if (targets.has(node.pid)) { targets.add(row.pid); break; }
      seen.add(node.pid);
      node = before.get(node.ppid);
    }
  }
  const windows = process.platform === 'win32';
  for (const pid of targets) {
    try {
      if (windows) await promisify(execFile)('taskkill.exe', ['/PID', String(pid), '/T'], { windowsHide: true, timeout: 5000 });
      else process.kill(pid, 'SIGTERM');
    } catch { /* Снимок перед принудительной остановкой повторно сверяет владельца PID. */ }
  }
  const stillRunning = targets.size ? await snapshot() : new Map();
  for (const pid of targets) {
    if (stillRunning.get(pid)?.startedAt !== before.get(pid)?.startedAt) continue;
    try {
      if (windows) {
        await promisify(execFile)('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
      } else process.kill(pid, 'SIGKILL');
    } catch { /* Состояние определяет последующий снимок, в том числе при естественном завершении. */ }
  }
  if (targets.size) {
    const after = await snapshot();
    if ([...targets].some(pid => after.get(pid)?.startedAt === before.get(pid)?.startedAt))
      throw Error('Остановка дерева процессов не подтверждена, замок записи сохранён.');
  }
}

function saveHandoff(route, attempt, card) {
  const baseline = route.baseline, folder = fs.realpathSync(card.folder);
  if (!baseline || folder !== baseline.root) throw Error('Папка прерванного поручения отличается от исходной.');
  const after = snapshot(folder);
  if (baseline.identity.dev !== after.identity.dev || baseline.identity.ino !== after.identity.ino)
    throw Error('Исходная папка была заменена, переброска остановлена.');
  const step = route.attempts.filter(a => a.jobId && a.reason).length + 1;
  const file = path.join(folder, '_reroute-' + step + '-' + attempt.member + '-' + card.id + '.md');
  const recorded = [...(card.writes || []), ...(card.writeCheck?.changed || [])].map(p => typeof p === 'string' ? p : p.path)
    .filter(Boolean).map(p => path.isAbsolute(p) ? path.relative(folder, p) : p);
  const gitChanges = Object.keys({ ...baseline.entries, ...after.entries })
    .filter(p => baseline.entries[p] !== after.entries[p]);
  const changes = [...new Set([...gitChanges, ...recorded])]
    .filter(p => p && !path.isAbsolute(p) && p.split(/[\\/]/)[0] !== '..' && !/^_reroute-\d+-/.test(p));
  let partial;
  try { partial = fs.readFileSync(card.lateResultFile || require('./reroute').resultFile(attempt.member, card), 'utf8'); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  const contents = ['Продолжение после ' + attempt.member + ', поручение ' + card.id,
    'Изменённые пути:', ...(changes.length ? changes : ['(нет изменений в пределах снимка)']),
    '', 'Частичный результат:',
    partial || '(исполнитель не оставил частичного ответа)'].join('\n') + '\n';
  try { fs.writeFileSync(file, contents, { flag: 'wx' }); }
  catch (e) {
    if (e.code !== 'EEXIST' || fs.lstatSync(file).isSymbolicLink() || fs.readFileSync(file, 'utf8') !== contents) throw e;
  }
  return { member: attempt.member, jobId: card.id, folder, file, changes,
    sha256: sha(contents) };
}

module.exports = { snapshot, stop, saveHandoff };
