'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { once } = require('node:events');
const { performance } = require('node:perf_hooks');
const { Worker } = require('node:worker_threads');
const { readCard, readJobCard } = require('../common/cards');
const h = require('./fake-kimi'), f = h.setup();

function cardPath(id) { return path.join(f.state, 'kimi-jobs', id, 'card.json'); }

async function publishAfterReadBegins(file, card) {
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(`
    const fs = require('node:fs');
    const { parentPort, workerData: { file, card, gate } } = require('node:worker_threads');
    parentPort.postMessage('ready');
    if (Atomics.wait(gate, 0, 0, 5000) === 'timed-out') throw Error('Чтение не началось');
    setTimeout(() => fs.writeFileSync(file, JSON.stringify(card)), 300);
  `, { eval: true, workerData: { file, card, gate } });
  const exited = once(worker, 'exit');
  await once(worker, 'message');
  return async read => {
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    try { return await read(); }
    finally { assert.deepEqual(await exited, [0]); }
  };
}

h.run([
  ['Комплект читается, если card.json появляется примерно через 300 мс', async () => {
    const file = cardPath('delayed');
    const legacy = path.join(path.dirname(path.dirname(file)), 'delayed.json');
    const card = { id: 'delayed', status: 'done' };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const withPublisher = await publishAfterReadBegins(file, card);
    const started = performance.now();
    assert.deepEqual(await withPublisher(() => readJobCard(legacy, file)), card);
    assert(performance.now() - started >= 280);
  }],
  ['Без папки поручения исходный ENOENT возвращается менее чем за 200 мс', () => {
    const file = cardPath('no-directory');
    const started = performance.now();
    assert.throws(() => readJobCard(file), { code: 'ENOENT', path: file });
    assert(performance.now() - started < 200);
  }],
  ['Пустая папка ждёт карточку около двух секунд, затем возвращает ENOENT', () => {
    const file = cardPath('empty-directory');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const started = performance.now();
    assert.throws(() => readJobCard(file), { code: 'ENOENT', path: file });
    const elapsed = performance.now() - started;
    assert(elapsed >= 1950 && elapsed < 3500, 'Ожидание заняло ' + elapsed + ' мс');
  }],
  ['Перебор пропускает пустой комплект, точный запрос читает существующую плоскую карточку', () => {
    const bundle = cardPath('legacy');
    const legacy = path.join(path.dirname(path.dirname(bundle)), 'legacy.json');
    fs.mkdirSync(path.dirname(bundle), { recursive: true });
    const card = { id: 'legacy', status: 'done' };
    fs.writeFileSync(legacy, JSON.stringify(card));
    const started = performance.now();
    assert.throws(() => readCard(bundle), { code: 'ENOENT' });
    assert.deepEqual(readJobCard(legacy, bundle), card);
    assert(performance.now() - started < 200);
  }],
  ['team_result передаёт точный запрос по номеру комплекта, пока card.json недоступен', async () => {
    const file = cardPath('team-result');
    const card = { id: 'team-result', status: 'done' };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const route = require('../common/reroute'), tools = new Map();
    route.tools({ registerTool(name, _schema, run) { tools.set(name, run); } }, 'team');
    route.declare('kimi', 'kimi_result', { id: require('zod').z.string() }, ({ id }) => readJobCard(cardPath(id)));
    const withPublisher = await publishAfterReadBegins(file, card);
    assert.deepEqual(await withPublisher(() => tools.get('team_result')({ id: card.id })), card);
  }],
]);
