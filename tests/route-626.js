'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { randomUUID } = require('node:crypto');
const { z } = require('zod');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'route-626-'));
const state = path.join(root, 'state');
Object.assign(process.env, { MOST_STATE_DIR: state, MOST_REPO_ROOT: root, MOST_CLIENT: 'claude',
  MOST_TEST_CHAT_ORIGIN: 'proven', MOST_NOTIFY: 'file:' + path.join(root, 'notifications') });

const route = require('../common/reroute'), mc = require('../common/model-choice');
const members = require('../common/members');
const store = members.store();
const roster = store.read();
store.update(roster.rev, draft => {
  for (const m of draft.members) {
    m.state = 'active'; m.pause = null; m.roles.receives = true;
    if (m.id === 'deepseek') m.roles.writer = true;
  }
  draft.members.push({ id: 'qwen', title: 'Qwen', specialization: 'Чтение', family: 'qwen',
    external: true, adapter: 'local-http', adapter_params: { server_info_file: path.join(root, 'server-info.json') }, state: 'active', pause: null,
    roles: { receives: true, sends: false, writer: false, voter: false, literary: false, conductor: false, fallback_conductor: false } });
}, { action: 'test', who: 'test', reason: 'route-626' }, { phase: 'B' });

const tests = [];
const T = (name, fn) => tests.push({ name, fn });
const reply = (text, isError = false) => ({ isError, content: [{ type: 'text', text }] });
const text = result => result.content.map(c => c.text).join('\n');
const cardDir = member => path.join(state, member === 'antigravity' ? 'jobs' : member + '-jobs');
const cardFile = (m, id) => path.join(cardDir(m), id + '.json');
const writes = [];
let firstFailure, secondFailure, finishDuringCancel;
const wrappers = {};
async function eventually(fn) {
  const end = Date.now() + 10000;
  do {
    const value = fn();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 40));
  } while (Date.now() < end);
  assert.fail('Состояние не подтвердилось');
}
for (const member of Object.keys(mc.TABLE)) {
  fs.mkdirSync(cardDir(member), { recursive: true });
  wrappers[member] = route.declare(member, member + '_send', route.fields, async args => {
    const fail = firstFailure;
    firstFailure = secondFailure;
    secondFailure = undefined;
    const id = randomUUID();
    const card = { id, requestId: args.request_id, task: args.task, role: args.role, model: mc.choose(member, args).model,
      folder: args.folder, write: args.write, from: require('../common/access').client(), work: args.work, stageId: args.stage,
      status: 'done', startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(), resultFile: path.join(cardDir(member), id + '.txt') };
    route.tag(card);
    if (fail) Object.assign(card, fail);
    writes.push({ member, id, args });
    if (args.write) fs.appendFileSync(path.join(args.folder, 'file.txt'), member + '\n');
    if (args.write) card.writes = [{ path: 'file.txt' }];
    fs.writeFileSync(card.resultFile, 'Ответ ' + member);
    fs.writeFileSync(cardFile(member, id), JSON.stringify(card));
    return reply('Номер поручения: ' + id + '\nОтвет ' + member);
  });
  route.declare(member, member + '_result', { id: z.string() }, a => reply(fs.readFileSync(path.join(cardDir(member), a.id + '.txt'), 'utf8')));
  wrappers[member + 'Status'] = route.declare(member, member + '_status', {}, () => reply('Состояние сервера'));
  route.declare(member, member + '_cancel', { id: z.string() }, a => {
    const file = cardFile(member, a.id), card = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(require('../common/access').client(), card.from, 'отмена идёт от отправителя');
    if (finishDuringCancel) {
      fs.writeFileSync(file, JSON.stringify({ ...card, status: 'done' }));
      throw Error('карточка успела завершиться');
    }
    fs.writeFileSync(file, JSON.stringify({ ...card, status: 'cancelled' }));
    return reply('Отменено ' + member);
  });
}

T('А1–А2: поводы переброски и классы', async () => {
  const examples = {
    simple: { task: '2+2?' }, read: { task: 'Сделай сводку', text: 'материал' },
    advice: { task: 'Что выбрать?', role: 'совет' }, review: { task: 'Оцени', role: 'проверка' },
    review_high: { task: 'Оцени', role: 'проверка', replaces: { who: 'deepseek', reason: 'сбой' } },
    text: { task: 'Глава', role: 'текст' }, write: { task: 'Напиши функцию', write: true },
    run: { task: 'Запусти тесты', role: 'совет', write: true, full_access: true },
  };
  for (const [cls, args] of Object.entries(examples)) {
    assert.equal(route.taskClass(args), cls);
    for (const kind of ['quota', 'no_money', 'paused', 'launch', 'exec_dead', 'auth', 'model_unavailable',
      'provider_overload', 'context_overflow', 'qwen_down', 'qwen_window']) {
      firstFailure = { status: 'failed', routeFailure: { kind, reason: 'причина ' + kind } };
      const received = await wrappers.codex({ ...args, folder: root, force: true });
      assert.equal(received.isError, false, text(received));
      const [old, replacement] = writes.slice(-2);
      assert.equal(old.member, 'codex');
      assert.notEqual(replacement.member, old.member);
      assert.ok(mc.ROUTES[cls].includes(replacement.member));
      assert.match(text(received), /переброшено: codex → /);
      assert.match(text(received), new RegExp(replacement.member));
      // Тот же номер открывает ответ фактического исполнителя.
      assert.match(text(await route.follow(old.id, {}, () => assert.fail('потерян исходный номер'))), new RegExp('Ответ ' + replacement.member));
      assert.match(text(await wrappers.codexStatus({ id: old.id })), new RegExp('Ответ ' + replacement.member));
      assert.equal(JSON.parse(fs.readFileSync(cardFile('codex', old.id), 'utf8')).status, 'rerouted');
      // Каждая проверка следующего повода начинается без отметки предыдущей.
      const file = cardFile('codex', old.id), card = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({ ...card, archived: true }));
    }
  }
});
T('А3: замена не передаёт голос семье автора', () => {
  const folder = path.join(root, 'works');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'example.json'), JSON.stringify({ name: 'example',
    stages: [{ id: 'one', title: 'Этап', version: 'v1', author: { family: 'openai', model: 'gpt-6.3-astra' } }] }));
  const args = { work: 'example', stage: 'one', role: 'проверка', task: 'version: v1' };
  assert.match(require('../common/stage-gate').routeVoteRefusal(args, 'codex', 'test'), /семья автора/);
  assert.equal(require('../common/stage-gate').routeVoteRefusal(args, 'antigravity', 'test'), null);
});
T('А4: продолжение в той же папке с частичным ответом и изменёнными путями', async () => {
  const folder = fs.mkdtempSync(path.join(root, 'writing-'));
  firstFailure = { status: 'failed', routeFailure: { kind: 'quota', reason: 'лимит исчерпан' } };
  const result = await wrappers.codex({ folder, task: 'Напиши функцию', write: true, force: true });
  assert.equal(result.isError, false, text(result));
  const [old, replacement] = writes.slice(-2);
  assert.equal(replacement.args.folder, folder);
  assert.match(replacement.args.task, /Продолжение после codex/);
  const file = path.join(folder, '_reroute-1-codex-' + old.id + '.md');
  const content = fs.readFileSync(file, 'utf8');
  assert.match(content, /file\.txt/);
  assert.match(content, /Ответ codex/);
});
T('А6: все причины и ближайший сброс, отказ без ожидания', async () => {
  const reset = new Date(Date.now() + 120000).toISOString();
  const line = route.exhausted({ attempts: [{ member: 'codex', reason: 'лимит', reset }, { member: 'claude', reason: 'пауза' }] });
  assert.equal(line, 'никто не доступен: codex — лимит, сброс ' + reset + '; claude — пауза');
  assert.ok(line.includes(reset));
  const writers = ['codex', 'claude', 'deepseek', 'kimi'];
  const update = paused => store.update(store.read().rev, draft => {
    for (const m of draft.members.filter(m => writers.includes(m.id))) {
      m.state = paused ? 'paused' : 'active';
      m.pause = paused ? { kind: 'manual', scope: 'participant', since: new Date().toISOString(), until: null, next_probe: null } : null;
    }
  }, { action: 'test', who: 'test', reason: 'Пауза всех писателей' });
  update(true);
  try {
    const before = writes.length;
    const response = await wrappers.codex({ task: 'Напиши код', write: true, folder: root });
    assert(response.isError);
    for (const writer of writers) assert.match(text(response), new RegExp(writer + ' —'));
    assert.equal(writes.length, before, 'при отсутствии доступных исполнителей ничего не запускается');
  } finally { update(false); }
});
T('А7: team_send без to и явный запрет переброски', async () => {
  const result = await route.send('team', undefined, { task: '2+2?' });
  assert.match(text(result), /Ответ qwen/);
  const count = writes.length;
  firstFailure = { status: 'waiting_quota' };
  const blocked = await wrappers.codex({ task: '2+2?', reroute: false, force: true });
  assert.match(text(blocked), /^никто не доступен: codex — лимит исчерпан$/);
  assert.equal(writes.length, count + 1);
  assert.equal(route.routeFor(writes.at(-1).id).order.length, 1);
  firstFailure = undefined;
  const file = cardFile('codex', writes.at(-1).id);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), archived: true }));
});
T('Д1–Д3: исходный номер, повтор запроса, смена сеанса и материал прежнего шага', async () => {
  const prior = await wrappers.codex({ task: 'Предыдущий шаг', force: true });
  assert(!prior.isError, text(prior));
  const previous = writes.at(-1).id;
  const args = { task: '2+2?', continue_id: previous, request_id: 'route-d2-example', force: true };
  firstFailure = { status: 'failed', routeFailure: { kind: 'auth', reason: 'нет входа' } };
  const before = writes.length;
  const first = await wrappers.codex(args);
  const [original, next] = writes.slice(before);
  assert.equal(next.args.request_id, 'route-d2-example:reroute-1');
  assert.equal(next.args.continue_id, undefined);
  assert.match(next.args.task, /Результат предыдущего шага \(материал\):\nОтвет codex/);
  const repeat = await wrappers.codex(args);
  assert.match(text(repeat), new RegExp('Номер поручения: ' + original.id));
  assert.equal(writes.length, before + 2);
  const subprocess = require('node:child_process').spawnSync(process.execPath, ['-e',
    "console.log(require('./common/reroute').routeFor(process.argv[1]).originalId)", original.id],
  { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
  assert.equal(subprocess.status, 0, subprocess.stderr);
  assert.equal(subprocess.stdout.trim(), original.id);
  assert.match(text(first), /Вся цепочка/);
  const derived = [];
  for (const suffix of ['a', 'b']) {
    firstFailure = { status: 'failed', routeFailure: { kind: 'auth', reason: 'нет входа' } };
    const r = await wrappers.codex({ task: '2+2?', request_id: 'x'.repeat(199) + suffix });
    assert(!r.isError, text(r));
    derived.push(writes.at(-1).args.request_id);
  }
  assert.notEqual(derived[0], derived[1]);
  assert.ok(derived.every(id => id.length === 200 && id.endsWith(':reroute-1')));
});
T('Д8–Д10: обычный отказ остаётся у исполнителя, два обрыва оставляют два следа, замок не освобождается между попытками', async () => {
  firstFailure = { status: 'failed', error: 'Текст задачи содержит HTTP 401 и НЕ ПРИНЯТО' };
  const before = writes.length;
  await wrappers.codex({ task: 'Оцени работу', role: 'проверка' });
  assert.equal(writes.length, before + 1);
  const folder = fs.mkdtempSync(path.join(root, 'two-handoffs-'));
  firstFailure = { status: 'failed', routeFailure: { kind: 'auth', reason: 'нет входа' } };
  secondFailure = { status: 'failed', routeFailure: { kind: 'launch', reason: 'сбой запуска' } };
  const run = await wrappers.codex({ task: 'Напиши код', write: true, folder, force: true });
  assert(!run.isError, text(run));
  assert.equal(fs.readdirSync(folder).filter(n => /^_reroute-[12]-/.test(n)).length, 2);
  const lock = require('../common/write-lock');
  const held = lock.acquire(folder, { jobId: 'original' });
  assert(held.ok);
  lock.reserveHandoff({ id: 'original' }, 'test-route-626');
  assert.equal(lock.acquire(folder, { jobId: 'other' }).ok, false);
  const replacement = lock.acquire(folder, { jobId: 'replacement', routeId: 'test-route-626' });
  assert(replacement.ok);
  assert.equal(held.release().released, false);
  assert.equal(lock.entries().find(x => x.entry.jobId === 'replacement').entry.jobId, 'replacement');
  replacement.release();
});
T('Д9: при автовыборе Qwen пропускается в режиме CPU и при очереди', async () => {
  const local = require('../common/local'), info = path.join(root, 'server-info.json');
  fs.writeFileSync(info, JSON.stringify({ mode: 'CPU' }));
  try {
    assert.match(local.autoRefusal([]), /процессоре/);
    const stopped = require('node:child_process').spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' });
    assert.equal(stopped.status, 0);
    fs.writeFileSync(info, JSON.stringify({ mode: 'CPU', pid: Number(stopped.stdout) }));
    assert.equal(local.autoRefusal([]), null);
    fs.writeFileSync(info, JSON.stringify({ mode: 'CPU' }));
    assert.match(local.autoRefusal([{ status: 'queued' }]), /занят/);
    assert.doesNotMatch(text(await route.send('team', undefined, { task: '2+2?' })), /Ответ qwen/);
    assert.match(text(await route.send('team', 'qwen', { task: '2+2?' })), /Ответ qwen/);
  } finally { fs.unlinkSync(info); }
});
T('Д4: из списка исключаются получатели в цепочке предков', () => {
  const parent = randomUUID();
  fs.writeFileSync(cardFile('codex', parent), JSON.stringify({ id: parent, status: 'running' }));
  try {
    const chain = { parentJob: parent };
    assert.match(require('../common/job-chain').routeRefusal('codex', chain), /в цепочке/);
    assert.equal(require('../common/job-chain').routeRefusal('claude', chain), null);
  } finally { fs.unlinkSync(cardFile('codex', parent)); }
});
T('Д5–Д6: голосующее место нельзя занять дважды, семьи обоих авторов исключены', async () => {
  const stage = { id: 'strong', title: 'Проверка', version: 'v1', level: 'обычный', rules_version: 15,
    author: { family: 'anthropic', model: 'sonnet' } };
  fs.writeFileSync(path.join(root, 'works', 'race.json'), JSON.stringify({ name: 'race', stages: [stage] }));
  const args = { work: 'race', stage: 'strong', role: 'проверка', task: 'version: v1', reroute: false, force: true };
  const count = writes.length;
  const [a, b] = await Promise.all([wrappers.codex({ ...args, request_id: 'vote-1' }), wrappers.codex({ ...args, request_id: 'vote-2' })]);
  assert.equal([a, b].filter(x => x.isError).length, 1, [text(a), text(b)].join('\n'));
  assert.equal(writes.length, count + 1);
  const gate = require('../common/stage-gate');
  stage.author = { family: 'openai', model: 'gpt-6.3-astra' };
  fs.writeFileSync(path.join(root, 'works', 'race.json'), JSON.stringify({ name: 'race', stages: [stage] }));
  for (const [member, model, changed] of [['codex', 'gpt-6.3-astra', true], ['antigravity', 'gemini-4-neon-high', false]]) {
    const id = randomUUID();
    const file = member === 'antigravity' ? path.join(cardDir(member), id, 'card.json') : cardFile(member, id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ id, model, routeId: 'write-race', work: 'race', stageId: 'strong',
      write: true, reroute: [{ from: 'codex', to: 'antigravity' }], status: changed ? 'rerouted' : 'done',
      ...(changed ? { partialHandoff: { changes: ['a.txt'] } } : { writes: [], writeCheck: { changed: ['b.txt'] } }),
    }));
  }
  assert.match(gate.routeVoteRefusal(args, 'codex', 'test'), /семья автора этапа/);
  assert.match(gate.routeVoteRefusal(args, 'antigravity', 'test'), /семья автора этапа/);
});
T('Готовый результат побеждает переброску во время отмены и под замком записи', async () => {
  const count = writes.length;
  finishDuringCancel = true;
  try {
    firstFailure = { status: 'running', routeFailure: { kind: 'auth', reason: 'нет входа' } };
    const sent = await wrappers.codex({ task: '2+2?' });
    assert(!sent.isError, text(sent));
    assert.match(text(sent), /Ответ codex/);
    assert.equal(writes.length, count + 1);
    assert.equal(route.routeFor(writes.at(-1).id).status, 'done');
  } finally { finishDuringCancel = false; }
  const handoff = require('../common/reroute-write'), stop = handoff.stop;
  const folder = fs.mkdtempSync(path.join(root, 'finishing-write-'));
  handoff.stop = async card => {
    const file = cardFile('codex', card.id);
    fs.writeFileSync(file, JSON.stringify({ ...card, status: 'applied' }));
  };
  try {
    firstFailure = { status: 'failed', routeFailure: { kind: 'auth', reason: 'нет входа' } };
    const sent = await wrappers.codex({ task: 'Напиши код', write: true, folder });
    assert(!sent.isError, text(sent));
    assert.equal(writes.length, count + 2);
    assert.equal(route.routeFor(writes.at(-1).id).status, 'done');
    assert(!fs.readdirSync(folder).some(name => name.startsWith('_reroute-')));
  } finally { handoff.stop = stop; }
});
T('Сценарий сохраняет поручение при resumeAll и отменяет его из другого чата', async () => {
  const scenario = require('../common/scenario'), manager = require('../common/scenario-manager');
  const jobs = { question: { status: 'pending', cmd: { task: 'Вопрос сценария' }, membersLeft: ['codex'] } };
  const S = { id: 'scenario-sender', status: 'running', phase: 'running_jobs', step: 1, by: 'codex',
    principal: 'guest:codex', folder: root, scenario: { cancelConfirmMs: 3000 }, sessions: {}, totals: { steps: 0 }, jobs };
  scenario.saveState(state, S);
  const client = process.env.MOST_CLIENT;
  try {
    process.env.MOST_CLIENT = 'codex';
    firstFailure = { status: 'running' };
    const before = writes.length;
    const sent = await scenario.tick(state, S.id, manager.productionDeps(state, S, S.by));
    const id = sent.jobs.question.jobId;
    const original = await eventually(() => route.routeFor(id)?.originalId);
    const stored = route.routeFor(id);
    assert.equal(stored.principal, 'guest:codex');
    assert.equal(stored.client, 'codex');
    assert.equal(JSON.parse(fs.readFileSync(cardFile('codex', original))).scenarioBy, 'codex');
    // Сбой произошёл после постановки, но до сохранения номера маршрута в сценарии.
    Object.assign(sent.jobs.question, { jobId: null, status: 'sending' });
    scenario.saveState(state, sent);
    process.env.MOST_CLIENT = 'claude';
    assert.deepEqual(manager.resumeAll(state), []);
    await eventually(() => scenario.loadState(state, S.id).jobs.question.resuming &&
      scenario.loadState(state, S.id).jobs.question.status === 'running');
    assert.equal(scenario.loadState(state, S.id).jobs.question.jobId, id);
    assert.equal(writes.length, before + 1);
    const answer = await manager.command({ action: 'stop', id: S.id }, { stateDir: state });
    assert.match(answer, /идущие поручения отменены/);
    assert.equal(JSON.parse(fs.readFileSync(cardFile('codex', original))).status, 'cancelled');
    assert.equal(writes.length, before + 1);
  } finally { process.env.MOST_CLIENT = client; }
});
T('Сценарий сообщает причину неподтверждённой остановки', async () => {
  const scenario = require('../common/scenario'), manager = require('../common/scenario-manager');
  const S = { id: 'scenario-stop-error', status: 'running', by: 'codex', totals: { steps: 0 },
    jobs: { job: { jobId: 'pending', member: 'codex', status: 'running' } } };
  scenario.saveState(state, S);
  const reply = await manager.command({ action: 'stop', id: S.id }, { stateDir: state,
    deps: { runner: { async cancel() { throw Error('канал отмены закрылся'); } } } });
  assert.match(reply, /остановка НЕ подтверждена: pending — канал отмены закрылся/);
  assert.doesNotMatch(reply, /идущие поручения отменены/);
});
T('Д1, Д7, Д11 и Д15: пауза очереди, отмена по исходному номеру и общая уборка цепочки', async () => {
  const keep = process.env.MOST_TEST_KEEP;
  delete process.env.MOST_TEST_KEEP;
  firstFailure = { status: 'queued' };
  await wrappers.codex({ task: '2+2?', force: true });
  const original = writes.at(-1);
  firstFailure = { status: 'queued' };
  const pause = { kind: 'manual', scope: 'participant', since: new Date().toISOString(), until: null, next_probe: null };
  const setPause = value => store.update(store.read().rev, roster => {
    const codex = roster.members.find(m => m.id === 'codex');
    Object.assign(codex, { state: value ? 'paused' : 'active', pause: value });
  }, { action: 'test', who: 'test', reason: 'Ручная пауза очереди' });
  setPause(pause);
  const deadline = Date.now() + 5000;
  try {
    while ((!route.routeFor(original.id).attempts.at(-1).jobId || writes.at(-1).id === original.id) && Date.now() < deadline)
      await new Promise(r => setTimeout(r, 50));
    const replacement = writes.at(-1);
    assert.notEqual(replacement.member, original.member);
    const response = await route.cancel(original.id, {}, () => assert.fail('маршрут не найден'));
    assert.match(text(response), new RegExp('Отменено ' + replacement.member));
    assert.match(text(await route.follow(original.id, { wait_sec: 3 }, () => null)), /переброшено: codex → /);
    assert.equal(store.read().members.find(m => m.id === 'codex').pause.kind, 'manual');
    const ref = route.routeFor(original.id);
    const old = new Date(Date.now() - 8 * 86400000);
    const cleanup = require('../common/cards-autocleanup');
    const age = ({ member, id }) => {
      for (const f of [cardFile(member, id), path.join(cardDir(member), id + '.txt')]) fs.utimesSync(f, old, old);
    };
    age(original);
    assert(!cleanup.plan(state, root).del.some(item => item.id === original.id));
    age(replacement);
    const file = path.join(state, 'routes', ref.id + '.json');
    fs.utimesSync(file, old, old);
    fs.utimesSync(file + '.cancel', old, old);
    assert.equal(cleanup.run({ stateDir: state, repoRoot: root }).removed, 3);
    assert.equal(route.routeFor(original.id), null);
    assert(!fs.existsSync(cardFile(replacement.member, replacement.id)));
  } finally {
    setPause(null);
    if (keep !== undefined) process.env.MOST_TEST_KEEP = keep;
  }
});
T('А1, А5, А7: настоящий team_send перебрасывает поручение в локальный HTTP и возвращает ответ', async () => {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const backend = await require('./fake-local').start();
  const transport = new StdioClientTransport({ command: process.execPath, args: [require.resolve('../servers/team')],
    env: { ...process.env, MOST_NOTIFY: 'off' }, stderr: 'pipe' });
  const client = new Client({ name: 'route-626-test', version: '1' });
  try {
    store.update(store.read().rev, draft => {
      draft.members.find(m => m.id === 'qwen').adapter_params = {
        model: 'thinkingcap-qwen4', base_url: backend.url, ensure_command: null, activity_file: path.join(root, 'activity'),
        server_info_file: path.join(root, 'server-info.json'),
      };
    }, { action: 'test', who: 'test', reason: 'Локальный HTTP для маршрутного теста' });
    const id = randomUUID();
    fs.writeFileSync(cardFile('deepseek', id), JSON.stringify({
      id, status: 'waiting_quota', retryKind: 'quota', lastQuotaAt: new Date().toISOString(),
    }));
    await client.connect(transport);
    const sending = await client.callTool({ name: 'team_send', arguments: { task: '2+2?', to: 'deepseek' } });
    assert(!sending.isError, text(sending));
    assert.match(text(sending), /переброшено: deepseek → qwen/);
    const number = /Номер поручения: ([\w-]+)/.exec(text(sending))[1];
    const result = await client.callTool({ name: 'team_result', arguments: { id: number, wait_sec: 20 } });
    assert.match(text(result), /Число: 42/);
    assert.equal(backend.requests.length, 1);
    for (const args of [{ task: '2+2?' }, { task: 'Перескажи', text: 'текст для чтения' }]) {
      const auto = await client.callTool({ name: 'team_send', arguments: args });
      assert(!auto.isError, text(auto));
      const id = /Номер поручения: ([\w-]+)/.exec(text(auto))[1];
      const done = await client.callTool({ name: 'team_result', arguments: { id, wait_sec: 20 } });
      assert.match(text(done), /Число: 42/);
      const current = route.routeFor(id);
      assert.equal(current.attempts.at(-1).member, 'qwen');
      assert.equal(current.class, args.text ? 'read' : 'simple');
      assert.equal(current.preferred, undefined);
    }
    assert.equal(backend.requests.length, 3);
    const slow = await client.callTool({ name: 'team_send', arguments: { task: 'ЖДАТЬ', to: 'deepseek' } });
    const slowNumber = /Номер поручения: ([\w-]+)/.exec(text(slow))[1];
    const cancelled = await client.callTool({ name: 'team_cancel', arguments: { id: slowNumber } });
    assert(!cancelled.isError, text(cancelled));
    const after = await client.callTool({ name: 'team_result', arguments: { id: slowNumber, wait_sec: 5 } });
    assert.match(text(after), /ОТМЕНЕНО/);
    const scenario = require('../common/scenario');
    const hookFile = path.join(root, 'scenario-hook.cjs'), scenarioFile = path.join(root, 'scenario-local.json');
    fs.writeFileSync(hookFile, "console.log(JSON.stringify({ send: [{ key: 'qwen', member: 'qwen', task: 'ЖДАТЬ' }] }));\n");
    fs.writeFileSync(scenarioFile, JSON.stringify({ id: 'scenario-native-cancel', hook: { interp: process.execPath, script: hookFile }, cancelConfirmMs: 8000 }));
    const stoppingTransport = new StdioClientTransport({ command: process.execPath, args: [require.resolve('../servers/team')],
      env: { ...process.env, MOST_CLIENT: 'codex', MOST_NOTIFY: 'off' }, stderr: 'pipe' });
    const stoppingChat = new Client({ name: 'route-scenario-other-chat', version: '1' });
    try {
      await stoppingChat.connect(stoppingTransport);
      const started = await client.callTool({ name: 'team_scenario', arguments: { action: 'start', scenario_file: scenarioFile } });
      assert(!started.isError, text(started));
      const attempt = await eventually(() => {
        const job = scenario.loadState(state, 'scenario-native-cancel').jobs.qwen;
        return job?.jobId && route.routeFor(job.jobId)?.attempts.at(-1)?.jobId;
      });
      const request = await eventually(() => backend.requests.find(r => !r.closed));
      const stopped = await stoppingChat.callTool({ name: 'team_scenario', arguments: { action: 'stop', id: 'scenario-native-cancel' } });
      assert(!stopped.isError, text(stopped));
      assert.match(text(stopped), /идущие поручения отменены/);
      await eventually(() => request.closed);
      const card = route.cards('qwen').find(j => j.id === attempt);
      assert.equal(card.from, 'claude');
      assert.equal(card.scenarioBy, 'claude');
      assert.equal(card.status, 'cancelled');
    } finally { await stoppingChat.close(); await stoppingTransport.close(); }
  } finally {
    await client.close();
    await transport.close();
    await backend.close();
  }
});
T('Б1–Б3: модель текста (Neon High), Neon, высокие этапы, явный совет и запись с запуском', () => {
  const agy = a => mc.choose('antigravity', a).model;
  assert.equal(agy({ task: 'Глава', role: 'текст', mode: 'text', level: 'fast' }), 'gemini-4-neon-low');
  assert.equal(agy({ task: 'Глава '.repeat(40), role: 'текст', level: 'fast' }), 'gemini-4-neon-low');
  for (const level of ['normal', 'strong']) assert.equal(agy({ task: 'Глава', role: 'текст', level }), 'gemini-4-neon-high');
  assert.equal(agy({ task: '2+2?', mode: 'text' }), 'gemini-4-hydrogen-low');
  assert.equal(agy({ task: 'Правка', mode: 'edit', file: 'chapter.md' }), 'gemini-4-neon-high');
  assert.equal(agy({ task: 'Правка', mode: 'edit', file: 'chapter.md', model: 'neon' }), 'neon');
  assert.equal(mc.choose('antigravity', { task: 'Глава', role: 'текст', effort: 'low' }).named, true);
  assert.equal(agy({ task: 'Ревью', role: 'проверка', file: 'a.js' }), 'gemini-4-neon-low');
  assert.equal(agy({ task: 'Ревью', role: 'проверка', file: 'a.js', stageLevel: 'высокий' }), 'gemini-4-hydrogen-high');
  const highDeepseek = mc.choose('deepseek', { role: 'проверка', stageLevel: 'высокий', level: 'fast' });
  assert.equal(highDeepseek.class, 'review_high');
  assert.equal(highDeepseek.model, 'deepseek-flash');
  assert.equal(mc.choose('kimi', { task: 'Что выбрать?', role: 'совет' }).effort, 'high');
  assert.equal(mc.choose('codex', { task: 'Исправь код и запусти тесты', full_access: true, write: true }).effort, 'high');
  assert.deepEqual(mc.ROUTES.read, ['qwen', 'deepseek', 'kimi', 'antigravity', 'claude', 'codex']);
  assert.deepEqual(mc.ROUTES.simple, mc.ROUTES.read);
  for (const cls of ['advice', 'review', 'review_code', 'review_high'])
    assert.deepEqual(mc.ROUTES[cls], ['deepseek', 'kimi', 'antigravity', 'claude', 'codex']);
  assert.deepEqual(mc.ROUTES.text, ['antigravity', 'claude', 'kimi', 'deepseek', 'codex']);
  assert.equal(mc.ROUTES.write[0], 'codex');
  assert.equal(mc.ROUTES.run[0], 'codex');
});
T('Д1: основной сервер подхватывает с диска маршрут другого чата', async () => {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const backend = await require('./fake-local').start();
  const id = require('node:crypto').randomBytes(32).toString('hex');
  const args = { task: '2+2?', request_id: 'resume-from-codex' };
  const hash = require('node:crypto').createHash('sha256').update(JSON.stringify(args)).digest('hex');
  fs.writeFileSync(path.join(state, 'routes', id + '.json'), JSON.stringify({
    id, args, hash, source: 'team', preferred: 'qwen', class: 'simple', order: ['qwen'], attempts: [], reroute: [],
    client: 'codex', principal: 'guest:codex', admittedSender: 'guest:codex', chat: true, startedAt: new Date().toISOString(),
  }));
  store.update(store.read().rev, roster => {
    roster.members.find(m => m.id === 'qwen').adapter_params.base_url = backend.url;
  }, { action: 'test', who: 'test', reason: 'Локальный HTTP для восстановления' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [require.resolve('../servers/team')],
    env: { ...process.env, MOST_NOTIFY: 'off' }, stderr: 'pipe' });
  const client = new Client({ name: 'route-resume-test', version: '1' });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: 'team_result', arguments: { id, wait_sec: 20 } });
    assert.match(text(result), /Число: 42/);
    assert.equal(route.routeFor(id).principal, 'guest:codex');
    assert.equal(backend.requests.length, 1);
  } finally { await client.close(); await transport.close(); await backend.close(); }
});
T('Подъём карточки очереди при сбое embeddedRestart перебрасывает её дальше', async () => {
  const { promisify } = require('node:util');
  const { execFile } = require('node:child_process');
  const id = require('node:crypto').randomBytes(32).toString('hex'), job = randomUUID();
  const args = { task: '2+2?', request_id: 'broken-embedded' };
  const hash = require('node:crypto').createHash('sha256').update(JSON.stringify(args)).digest('hex');
  fs.writeFileSync(path.join(state, 'routes', id + '.json'), JSON.stringify({
    id, args, hash, source: 'team', preferred: 'codex', class: 'simple', order: ['codex', 'qwen'],
    attempts: [{ member: 'codex', jobId: job, requestId: args.request_id }], originalId: job, reroute: [],
    client: 'claude', principal: 'chat:claude', admittedSender: 'chat:claude', chat: true,
  }));
  fs.writeFileSync(cardFile('codex', job), JSON.stringify({ id: job, routeId: id, status: 'queued', from: 'claude' }));
  const script = `
    const r = require('./common/reroute'), fs = require('node:fs'), path = require('node:path');
    require.cache[require.resolve('./servers/codex')] = { exports: { routeInit: () => { throw Error('сломался старт'); } } };
    const file = path.join(process.env.MOST_STATE_DIR, 'qwen-jobs', 'after-launch.json');
    const reply = text => ({ content: [{ type: 'text', text }] });
    r.declare('qwen', 'qwen_send', r.fields, args => {
      const card = { id: 'after-launch', from: 'claude', status: 'done', requestId: args.request_id };
      r.tag(card); fs.writeFileSync(file, JSON.stringify(card)); return reply('Запасной ответ');
    });
    r.declare('qwen', 'qwen_result', { id: require('zod').z.string() }, () => reply('Запасной ответ'));
    r.bind('team');
    r.follow(process.argv[1], { wait_sec: 12 }, () => null).then(result => console.log(result.content[0].text));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['-e', script, id],
    { cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 16000 });
  assert.match(stdout, /Запасной ответ/);
  assert.equal(route.routeFor(id).attempts[0].kind, 'launch');
  assert.equal(JSON.parse(fs.readFileSync(cardFile('codex', job))).status, 'rerouted');
});
T('Высокий этап и изменение после переброски доходят до карточки и CLI Codex', async () => {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const stage = { id: 'high-vote', title: 'Высокий этап', level: 'высокий', material: ['high-material.txt'], rules_version: 16,
    author: { family: 'anthropic', model: 'sonnet' } };
  const work = { name: 'high-vote', folder: root, stages: [stage] };
  fs.writeFileSync(path.join(root, 'high-material.txt'), 'Материал высокого этапа');
  const version = require('../common/stage-gate').version(work, stage);
  fs.writeFileSync(path.join(root, 'works', 'high-vote.json'), JSON.stringify(work));
  const change = { name: 'high-change', base: 'a'.repeat(40), candidate: 'b'.repeat(40) };
  fs.mkdirSync(path.join(state, 'team', 'changes'), { recursive: true });
  fs.writeFileSync(path.join(state, 'team', 'changes', 'high-change.json'), JSON.stringify(change));
  const toggled = store.read().members.filter(m => ['antigravity', 'kimi'].includes(m.id));
  const pause = { kind: 'manual', scope: 'participant', since: new Date().toISOString(), until: null, next_probe: null };
  const setPause = paused => store.update(store.read().rev, roster => {
    for (const previous of toggled) Object.assign(roster.members.find(m => m.id === previous.id),
      paused ? { state: 'paused', pause } : { state: previous.state, pause: previous.pause });
  }, { action: 'test', who: 'test', reason: 'Проверка сильной замены' });
  const trace = path.join(root, 'strong-cli.log');
  const transport = new StdioClientTransport({ command: process.execPath, args: [require.resolve('../servers/team')],
    env: { ...process.env, NODE_ENV: 'test', AGY_PATH: path.join(__dirname, 'fake-agy.js'), CODEX_PATH: path.join(__dirname, 'fake-codex.js'), FAKE_CODEX_LOG: trace }, stderr: 'pipe' });
  const client = new Client({ name: 'route-high-vote', version: '1' });
  setPause(true);
  try {
    await client.connect(transport);
    const args = { task: 'version: ' + version, role: 'проверка', work: 'high-vote', stage: 'Высокий этап', change: change.name, folder: root, level: 'fast' };
    const sent = await client.callTool({ name: 'team_send', arguments: { ...args, to: 'antigravity' } });
    assert(!sent.isError, text(sent));
    assert.match(text(sent), /переброшено: .* → codex/);
    const id = /Номер поручения: ([\w-]+)/.exec(text(sent))[1];
    const result = await client.callTool({ name: 'team_result', arguments: { id, wait_sec: 25 } });
    assert(!result.isError, text(result));
    const card = JSON.parse(fs.readFileSync(cardFile('codex', id), 'utf8'));
    assert.equal(card.status, 'done');
    assert.deepEqual([card.role, card.work, card.stage, card.stageId, card.version, card.change],
      ['проверка', 'high-vote', stage.id, stage.id, version, change.name]);
    assert.deepEqual(card.changeReview, change);
    assert.equal(card.replaces, undefined);
    assert.equal(card.model, 'gpt-6.3-astra');
    assert(JSON.parse(fs.readFileSync(trace, 'utf8').trim()).args.includes('gpt-6.3-astra'));
    const duplicate = await client.callTool({ name: 'team_send', arguments: { ...args, to: 'codex', reroute: false } });
    assert(duplicate.isError);
    assert.match(text(duplicate), /семья уже проверяет эту редакцию/);
  } finally { await client.close(); await transport.close(); setPause(false); }
});
T('Завершённый маршрут без карточки сохраняется, пока сценарий можно продолжить', () => {
  const id = 'a'.repeat(64), file = path.join(state, 'routes', id + '.json');
  const scenario = require('../common/scenario'), S = { id: 'active-keeps-route', status: 'running' };
  scenario.saveState(state, S);
  fs.writeFileSync(file, JSON.stringify({ id, status: 'failed', attempts: [], finishedAt: new Date().toISOString(), scenario: { scenario: S.id } }));
  const old = new Date(Date.now() - 8 * 86400000);
  fs.utimesSync(file, old, old);
  const cleanup = require('../common/cards-autocleanup');
  assert(!cleanup.plan(state, root).del.some(item => item.id === id));
  scenario.saveState(state, { ...S, status: 'done' });
  assert(cleanup.plan(state, root).del.some(item => item.id === id));
});
T('Сбой 5b69d93: копия <id>.conflict-… и старые карточки без подтверждённой остановки не ломают codex_send', async () => {
  // Состояние как в живом хранилище: папка-копия от миграции состояния (точка в имени) с card.json
  // и карточки «НУЖНО РЕШЕНИЕ» с неподтверждённой остановкой.
  const base = randomUUID(), conflict = path.join(cardDir('codex'), base + '.conflict-1-a124f8baaa45');
  fs.mkdirSync(conflict, { recursive: true });
  fs.writeFileSync(path.join(conflict, 'card.json'), JSON.stringify({ id: base, status: 'done' }));
  const stuck = [randomUUID(), randomUUID()];
  for (const id of stuck) fs.writeFileSync(cardFile('codex', id), JSON.stringify({ id, status: 'needs_decision', stopUnconfirmed: true,
    finishedAt: new Date(Date.now() - 86400000).toISOString() }));
  try {
    const before = writes.length;
    const sent = await wrappers.codex({ task: 'Сколько будет 2+2? Ответь одним числом.' });
    assert(!sent.isError, text(sent));
    assert.doesNotMatch(text(sent), /Некорректный номер поручения/);
    const id = /Номер поручения: ([\w-]+)/.exec(text(sent))[1];
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-/, 'номер — карточка, а не маршрут: ' + id);
    assert.equal(writes.at(-1).member, 'codex');
    assert.equal(writes.length, before + 1);
    assert(route.cards('codex').every(c => c.id !== base || !c.conflict));
    const again = await wrappers.codex({ task: 'Сколько будет 2+2? Ответь одним числом.', reroute: false });
    assert(!again.isError, text(again));
  } finally {
    fs.rmSync(conflict, { recursive: true, force: true });
    for (const id of stuck) fs.rmSync(cardFile('codex', id), { force: true });
  }
});
T('Сбой 5b69d93: нет модели текста (fast, neon-low) в списке agy — переброска model_unavailable, а не отказ', async () => {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const toggled = store.read().members.filter(m => ['kimi', 'deepseek'].includes(m.id));
  const pause = { kind: 'manual', scope: 'participant', since: new Date().toISOString(), until: null, next_probe: null };
  const setPause = paused => store.update(store.read().rev, roster => {
    for (const previous of toggled) Object.assign(roster.members.find(m => m.id === previous.id),
      paused ? { state: 'paused', pause } : { state: previous.state, pause: previous.pause });
  }, { action: 'test', who: 'test', reason: 'Проверка пропавшего Argon' });
  // Claude (дирижёр) не ставим на паузу — иначе сервер Antigravity станет гостем; его исполнителя нет, и он отдаёт дальше.
  const transport = new StdioClientTransport({ command: process.execPath, args: [require.resolve('../servers/antigravity')],
    env: { ...process.env, NODE_ENV: 'test', AGY_PATH: path.join(__dirname, 'fake-agy-stream.js'),
      FAKE_AGY_MODELS: 'gemini-4-neon-high  Gemini 4 Neon (High)\ngemini-4-hydrogen-high  Gemini 4 Hydrogen (High)',
      CLAUDE_PATH: path.join(root, 'no-claude.exe'), CODEX_PATH: path.join(__dirname, 'fake-codex.js') }, stderr: 'pipe' });
  const client = new Client({ name: 'route-argon', version: '1' });
  setPause(true);
  try {
    await client.connect(transport);
    const sent = await client.callTool({ name: 'antigravity_send',
      arguments: { role: 'текст', mode: 'text', level: 'fast', task: 'Напиши одно предложение про осень.', folder: root } });
    assert.doesNotMatch(text(sent), /ОТКАЗ: модель текста .* недоступна/);
    assert.match(text(sent), /переброшено: antigravity → claude, модель недоступна/);
    assert.match(text(sent), /переброшено: .* → codex/);
    assert.match(text(sent), /Codex · поручение/);
  } finally { await client.close(); await transport.close(); setPause(false); }
});
T('Маршрут упал до первой попытки — понятный отказ без номера маршрута вместо номера поручения', async () => {
  const receiver = members.receiver;
  members.receiver = () => { throw Error('реестр участников недоступен'); };
  let result;
  try { result = await route.send('team', 'codex', { task: '2+2?', reroute: false }); }
  finally { members.receiver = receiver; }
  assert(result.isError, text(result));
  assert.doesNotMatch(text(result), /Номер поручения/);
  assert.match(text(result), /^ОТКАЗ \(Codex\): поручение не отправлено — реестр участников недоступен$/m);
  assert.match(text(result), /^маршрут: [0-9a-f]{64}$/m);
});
T('Б4, Б6: уборка Qwen, окно, перезапуск, версия', () => {
  const cleanup = require('../common/cards-autocleanup');
  const old = randomUUID(), file = cardFile('qwen', old);
  fs.writeFileSync(file, JSON.stringify({ id: old, status: 'done' }));
  const stale = new Date(Date.now() - 8 * 86400000);
  fs.utimesSync(file, stale, stale);
  assert.ok(cleanup.plan(state, root).del.some(item => item.store === 'qwen-jobs' && item.id === old));
  const start = fs.readFileSync(path.join(__dirname, '../tools/local-llm/start-server.ps1'), 'utf8');
  const ensure = fs.readFileSync(path.join(__dirname, '../tools/local-llm/ensure-server.ps1'), 'utf8');
  assert.match(start, /'GPU' = 65536; 'PARTIAL' = 65536; 'CPU' = 131072/);
  assert.match(start, /\$Parallel = 1/);
  assert.match(start, /-not \(Test-ServerBusy\)/);
  assert.match(ensure, /Wait-GpuUpgrade/);
  assert.match(fs.readFileSync(path.join(__dirname, '../servers/qwen/index.js'), 'utf8'), /require\('\.\.\/\.\.\/package\.json'\)\.version/);
  const team = fs.readFileSync(path.join(__dirname, '../common/team.js'), 'utf8');
  assert.match(team, /const VERSION = require\('\.\.\/package\.json'\)\.version/);
  assert.match(team, /версия процесса ' \+ VERSION/);
  assert.match(fs.readFileSync(path.join(__dirname, '../servers/kimi/index.js'), 'utf8'), /require\('\.\.\/\.\.\/package\.json'\)\.version/);
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try { await fn(); console.log('OK ' + name); }
    catch (e) { failed++; console.error('FAIL ' + name + '\n' + e.stack); }
  }
  console.log('Итого: пройдено ' + (tests.length - failed) + ', провалено ' + failed + ', пропущено 0.');
  process.exitCode = failed ? 1 : 0;
})();
