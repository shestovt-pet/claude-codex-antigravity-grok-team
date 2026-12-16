'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { serverReady } = require('./runner-support');
const h = require('./fake-kimi'), f = h.setup();
process.env.MOST_TEST_CHAT_ORIGIN = 'proven';
f.active();
require('../common/members-kimi').apply(f.state, f.store.read().rev);
f.probe();
f.store.update(f.store.read().rev, roster => {
  roster.members.find(m => m.id === 'deepseek').roles.receives = true;
}, { action: 'test', who: 'test', reason: 'advice-627' }, { phase: 'B' });
const mc = require('../common/model-choice'), route = require('../common/reroute');
const scratch = require('../common/scratch-folder');
const task = 'Проверь правку правил. Исправление засчитано, когда читатель назвал ход. Логический краш-тест, провалы класса I, метод проверки. Файлы не менять, ничего не запускать.';
const attachment = path.join(f.folder, 'data.txt');
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('Явный совет с кодовыми словами у всех участников, с вложением и без него', () => {
  assert.equal(mc.codeRequest(task), true);
  for (const member of Object.keys(mc.TABLE)) {
    for (const files of [undefined, ['E:\\x\\ведущий.md']]) {
      const args = { role: 'совет', files, task };
      assert.equal(mc.classify(member, args), files ? 'read' : member === 'kimi' ? 'advice' : 'review', member);
      assert.equal(mc.classify(member, { ...args, write: true }), 'write', member);
    }
  }
  assert.equal(mc.classify('antigravity', { mode: 'edit', file: 'a.js', task }), 'write');
  assert.equal(mc.classify('codex', { role: 'совет', write: true, full_access: true, task: 'Запусти тесты' }), 'run');
  const implicit = { task };
  scratch.ensure(implicit);
  assert.equal(implicit.role, 'совет');
  assert.equal(mc.classify('codex', implicit), 'write', 'служебная роль не меняет класс запроса к писателю');
});

test('Служебная папка для проверки с вложениями и прежние условия для голоса по этапу', () => {
  const role = 'проверка', files = ['a.md'];
  assert.equal(scratch.scratchAllowed({ role, files }), true);
  assert.equal(scratch.scratchAllowed({ role, files: [] }), false);
  assert.equal(scratch.scratchAllowed({ role }), false);
  assert.equal(scratch.scratchAllowed({ role, files, write: true }), false);
  const stage = { role, files, work: 'example', stage: 'one' };
  assert.equal(scratch.scratchAllowed(stage), false);
  assert.equal(scratch.scratchAllowed({ ...stage, text: 'Материал для голоса' }), true);
});

test('team_send ставит именной совет читателям и сохраняет допуск писателя', async () => {
  const tools = new Map(), sent = [];
  route.tools({ registerTool(name, _schema, run) { tools.set(name, run); } }, 'team');
  const send = tools.get('team_send');
  for (const member of ['antigravity', 'kimi', 'codex']) {
    const cards = path.join(f.state, member === 'antigravity' ? 'jobs' : member + '-jobs');
    fs.mkdirSync(cards, { recursive: true });
    route.declare(member, member + '_send', route.fields, args => {
      const id = randomUUID(), choice = mc.choose(member, args);
      const card = { id, status: 'done', requestId: args.request_id };
      route.tag(card);
      fs.writeFileSync(path.join(cards, id + '.json'), JSON.stringify(card));
      sent.push({ member, id, args, routeState: route.dispatch() });
      return { isError: false, content: [{ type: 'text', text: 'Номер поручения: ' + id + '\n' + mc.line(member, choice) }] };
    });
  }
  for (const args of [
    { to: 'antigravity', role: 'совет', files: [attachment] },
    { to: 'kimi', role: 'совет', files: [attachment] },
    { to: 'kimi', files: [attachment] },
    { to: 'kimi' },
    { to: 'antigravity' },
  ]) {
    const response = await send({ task, reroute: false, ...args });
    assert.equal(response.isError, false, h.text(response));
    const last = sent.at(-1);
    assert.equal(last.member, args.to);
    assert.equal(last.args.role, 'совет');
    assert.equal(last.args.write, undefined);
    assert.equal(last.routeState.args.role, args.role, 'исходная роль сохранена для отпечатка запроса');
    assert.doesNotMatch(last.routeState.class, /^(write|run)$/);
    assert.ok(h.text(response).includes(last.id));
    assert.match(h.text(response), /модель и уровень: (?:gemini-4-hydrogen-low|kimi[^ \n]* (?:low|high)) .*класс: (?:read|review|advice)/);
  }
  const writing = await send({ to: 'kimi', task, role: 'совет', folder: f.folder, write: true, reroute: false });
  assert.equal(writing.isError, false, h.text(writing));
  assert.equal(sent.at(-1).member, 'kimi');
  assert.equal(sent.at(-1).routeState.class, 'write');
  const count = sent.length;
  for (const flags of [{ write: true }, { full_access: true }]) {
    const response = await send({ to: 'antigravity', task, role: 'совет', reroute: false, ...flags });
    assert.equal(response.isError, true, h.text(response));
    assert.match(h.text(response), /роль писателя не включена/);
  }
  const edit = await route.send('antigravity', 'antigravity', { task, mode: 'edit', file: 'a.js', reroute: false });
  assert.equal(edit.isError, true, h.text(edit));
  assert.match(h.text(edit), /запуск и запись требуют допуска писателя/);
  assert.equal(sent.length, count);
  const automatic = await send({ task });
  assert.equal(automatic.isError, false, h.text(automatic));
  assert.equal(sent.at(-1).member, 'codex');
  assert.equal(sent.at(-1).routeState.class, 'write');
  assert.match(h.text(automatic), /gpt-6\.3-astra high .*класс: write/);
});

async function connect(member) {
  if (member === 'kimi') return h.client(f);
  const transport = new StdioClientTransport({
    command: process.execPath, args: [path.join(__dirname, '..', 'servers', member, 'index.js')], stderr: 'pipe',
    env: { ...process.env, NODE_ENV: 'test', CODEX_PATH: path.join(__dirname, 'fake-codex.js'),
      DSH_PATH: path.join(__dirname, 'fake-dsh.cmd'), MOST_DSH_NO_PROFILES: '1', MOST_DSH_VERSION: '1.2.3' },
  });
  const client = new Client({ name: 'advice-627', version: '1' });
  await client.connect(transport);
  try { if (member !== 'team') await serverReady(f.state, transport.pid); }
  catch (error) { await client.close(); throw error; }
  return client;
}

function send(client, member, args) {
  return client.callTool({ name: member + '_send', arguments: args });
}

function acceptedId(response) {
  assert.ok(!response.isError, h.text(response));
  const id = /Номер поручения: (\S+)/.exec(h.text(response))?.[1];
  assert.ok(id, h.text(response));
  return id;
}

function card(member, id) {
  return JSON.parse(fs.readFileSync(path.join(f.state, member + '-jobs', id + '.json'), 'utf8'));
}

test('Повтор request_id через другой маршрут возвращает ту же карточку со служебной папкой', async () => {
  const args = { task, role: 'совет', request_id: 'advice-627-scratch-repeat', reroute: false };
  const codex = await connect('codex');
  let id;
  try { id = acceptedId(await send(codex, 'codex', args)); }
  finally { await codex.close(); }
  const scratchRoot = path.join(f.state, 'scratch');
  const folder = card('codex', id).folder;
  assert.equal(path.dirname(folder), scratchRoot);
  assert.ok(fs.statSync(folder).isDirectory());
  const folders = fs.readdirSync(scratchRoot);
  const team = await connect('team');
  try {
    // У team_send другой ключ маршрута. Тот же request_id проверяет приём у самого Codex.
    const repeated = await send(team, 'team', { ...args, to: 'codex' });
    const reply = h.text(repeated);
    assert.doesNotMatch(reply, /REQUEST_ID_CONFLICT/);
    assert.ok(!repeated.isError, reply);
    // В ответе team_send за 64-значным номером маршрута идёт UUID карточки Codex.
    const repeatedId = /^Номер поручения: ([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/im.exec(reply)?.[1];
    assert.equal(repeatedId, id, reply);
    const matchingCards = route.cards('codex').filter(job => job.requestId === args.request_id);
    assert.deepEqual(matchingCards.map(job => job.id), [id]);
    assert.equal(card('codex', id).folder, folder);
    assert.deepEqual(fs.readdirSync(scratchRoot), folders);
  } finally { await team.close(); }
});

test('Именное поручение без роли при паузе Kimi перебрасывается как совет без записи', async () => {
  assert.equal(f.store.read().members.find(m => m.id === 'kimi').roles.writer, true);
  f.active(false);
  try {
    const team = await connect('team');
    try {
      const response = await send(team, 'team', { to: 'kimi', task });
      const job = card('deepseek', acceptedId(response));
      const dispatched = route.routeFor(job.routeId);
      assert.equal(dispatched.args.role, undefined);
      assert.deepEqual(dispatched.reroute.map(({ from, to }) => [from, to]), [['kimi', 'deepseek']]);
      assert.equal(job.role, 'совет');
      assert.notEqual(job.write, true);
      assert.match(job.modelChoiceLine, /класс: review\)/);
    } finally { await team.close(); }
  } finally { f.active(); }
});

test('Автовыбор писателя сохраняет класс write в настоящей карточке после подстановки роли и папки', async () => {
  const team = await connect('team');
  try {
    const response = await send(team, 'team', { task: 'Напиши код функции сложения двух чисел.' });
    const job = card('codex', acceptedId(response));
    assert.equal(job.routeSelection, 'auto');
    assert.equal(job.taskClass, 'write');
    assert.equal(job.role, 'совет');
    assert.equal(path.dirname(job.folder), path.join(f.state, 'scratch'));
    assert.match(job.modelChoiceLine, /класс: write\)/);
    assert.notEqual(job.write, true);
  } finally { await team.close(); }
});

test('Явный совет с кодовыми словами у настоящих серверов остаётся без класса записи', async () => {
  for (const [member, cls] of [['codex', 'review'], ['deepseek', 'review'], ['kimi', 'advice']]) {
    const client = await connect(member);
    try {
      const id = acceptedId(await send(client, member, { task, role: 'совет', reroute: false }));
      const job = member === 'kimi' ? await h.wait(f, id) : card(member, id);
      assert.equal(job.role, 'совет');
      assert.match(job.modelChoiceLine, new RegExp('класс: ' + cls + '\\)'));
      assert.notEqual(job.write, true);
    } finally { await client.close(); }
  }
});

test('Короткий вопрос без роли сохраняет у Kimi класс simple и уровень low', async () => {
  const client = await connect('kimi');
  try {
    const id = acceptedId(await send(client, 'kimi', { task: 'Сколько будет 2+2?', reroute: false }));
    const job = await h.wait(f, id);
    assert.equal(job.role, 'совет');
    assert.equal(job.effort, 'low');
    assert.match(job.modelChoiceLine, /класс: simple\)/);
  } finally { await client.close(); }
});

for (const member of ['kimi', 'codex', 'deepseek']) {
  test(member + '_send: проверка с вложением без folder', async () => {
    const client = await connect(member);
    try {
      const args = { task: 'FAKE:success', role: 'проверка', reroute: false };
      const refused = await send(client, member, args);
      assert.equal(refused.isError, true, h.text(refused));
      assert.match(h.text(refused), /Нужна абсолютная существующая папка/);
      const response = await send(client, member, { ...args, files: [attachment] });
      const id = acceptedId(response);
      assert.match(h.text(response), /модель и уровень: .+класс: review/);
      const job = member === 'kimi' ? await h.wait(f, id) : card(member, id);
      assert.equal(path.dirname(job.requestedFolder || job.folder), path.join(f.state, 'scratch'));
      assert.equal(job.role, 'проверка');
      assert.deepEqual(job.attachmentNames, [attachment]);
      if (member === 'kimi') assert.equal(job.status, 'done');
    } finally { await client.close(); }
  });
}

h.run(tests);
