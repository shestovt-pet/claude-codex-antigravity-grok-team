'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { randomUUID } = require('node:crypto');
const h = require('./fake-kimi'), f = h.setup();
const migration = require('../common/members-kimi');
const registry = require('../common/members-store');
const release = path.resolve(__dirname, '..');
const kimi = roster => roster.members.find(m => m.id === 'kimi');
const oldRoles = { action: 'team-v56-kimi', who: 'deploy', reason: 'Роли выключены до живой приёмки А3' };
const pause = { kind: 'manual', scope: 'participant', since: '2026-12-10T12:00:00.000Z', until: null, next_probe: null };

function legacy(store) {
  store.update(store.read().rev, roster => {
    Object.assign(kimi(roster).roles, { writer: false, sends: false });
    roster.members.push({ id: 'qwen', title: 'Qwen', family: 'qwen', specialization: 'Чтение', external: true,
      adapter: 'local-http', adapter_params: {}, state: 'active', pause: null,
      roles: { receives: true, sends: false, writer: false, voter: false, conductor: false, fallback_conductor: false, literary: false } });
    // Другие миграции выпуска уже применены, как в реестре установленной базы.
    roster.members = require('../common/members-route-626').forward(require('../common/members-v46').forward(roster)).members;
    const agy = roster.members.find(m => m.id === 'antigravity');
    agy.mcp_allow = [...new Set([...(agy.mcp_allow || []), ...migration.MASKS])];
  }, oldRoles, { phase: 'B' });
}

function assertRights(seat, enabled = true) {
  assert.equal(seat.roles.writer, enabled);
  assert.equal(seat.roles.sends, enabled);
}

function changeMember(action, args = {}) {
  return JSON.parse(require('../common/team-members').run({
    action, id: 'kimi', expected_rev: f.store.read().rev, reason: 'Проверка управления из чата', ...args,
  }));
}

h.run([
  ['Установочный снимок и публикация дают активному Kimi обе роли; второй проход идемпотентен', async () => {
    f.active();
    legacy(f.store);
    const before = f.store.read();
    assertRights(kimi(before), false);
    assert.equal(fs.existsSync(path.join(f.state, 'kimi-acceptance.json')), false);
    const target = migration.installTarget(f.state, before, release);
    assert.equal(target.rev, before.rev + 1);
    assert.equal(target.phase, 'B');
    assertRights(kimi(target));
    assert.equal(kimi(target).state, 'active');
    assert.equal(kimi(target).pause, null);
    assert.deepEqual(target.members.filter(m => m.id !== 'kimi'), before.members.filter(m => m.id !== 'kimi'));
    assertRights(target.members.find(m => m.id === 'qwen'), false);
    const deps = {
      proof: { sourceRegistryRev: before.rev, sourceRegistryHash: migration.digest(before), targetRoster: target, targetRegistryHash: migration.digest(target) },
      processTable: async () => [{ pid: process.pid, ppid: process.ppid, name: 'node.exe', cmd: 'node tests/kimi-rights-628.js', startedAt: pause.since }],
      hold: { fingerprint: pid => ({ pid, startedAt: pause.since }) },
      bootAt: () => 0,
    };
    const op = await migration.install(f.state, release, deps);
    assert(op);
    await migration.complete(f.state, op, async () => {}, deps);
    assert.equal(migration.digest(f.store.read()), migration.digest(target));
    assertRights(kimi(changeMember('list')));
    const events = f.store.history();
    assert.equal(events.at(-1).action, 'kimi-rights-628');
    assert.equal(migration.apply(f.state, target.rev), false);
    assert.deepEqual(f.store.history(), events);
  }],
  ['Миграция сохраняет ручную паузу с цитатой при недействительном старом артефакте', () => {
    const state = path.join(f.root, 'paused-state'), store = registry.create(state);
    legacy(store);
    const quote = 'Поставь Kimi на паузу';
    store.update(store.read().rev, roster => Object.assign(kimi(roster), { state: 'paused', pause }),
      { action: 'pause', who: 'claude', quote, reason: 'Слово владельца' });
    fs.writeFileSync(path.join(state, 'kimi-acceptance.json'), '{');
    const before = store.read();
    assert(migration.apply(state, before.rev));
    const after = store.read();
    assertRights(kimi(after));
    assert.equal(kimi(after).state, 'paused');
    assert.deepEqual(kimi(after).pause, pause);
    assert.equal(store.history().at(-2).quote, quote);
    assert.equal(migration.apply(state, after.rev), false);
  }],
  ['Миграция сохраняет паузу участника, добавленного вручную уже на паузе', () => {
    const state = path.join(f.root, 'manual-add'), store = registry.create(state);
    const roster = require('../common/members-default')(), seat = kimi(roster);
    roster.members = roster.members.filter(m => m.id !== 'kimi');
    store.read({ initialRoster: roster });
    store.update(0, next => next.members.push({ ...seat, pause }),
      { action: 'team_word', who: 'user', quote: 'Добавь Kimi на паузе', reason: 'Ручное добавление' });
    assert(migration.apply(state, 1));
    const updated = kimi(store.read());
    assertRights(updated);
    assert.equal(updated.state, 'paused');
    assert.deepEqual(updated.pause, pause);
  }],
  ['Первая миграция сохраняет явно заданные роли при team_members add с цитатой', () => {
    const state = path.join(f.root, 'quoted-add');
    const store = registry.create(state), first = store.read();
    const quote = 'Верни Kimi без записи, разреши исходящие';
    const { execFileSync } = require('node:child_process');
    execFileSync(process.execPath, ['-e', `
      const store = require('./common/members').store();
      const team = require('./common/team-members');
      const [quote] = process.argv.slice(1);
      const seat = store.read().members.find(member => member.id === 'kimi');
      const run = (action, args) => team.run({
        action, id: 'kimi', expected_rev: store.read().rev, reason: 'Проверка состава', ...args,
      });
      run('remove', { quote: 'Убери Kimi из состава' });
      run('add', { member: { ...seat, roles: { ...seat.roles, writer: false, sends: true } }, quote });
      run('pause', { quote: 'Поставь Kimi на паузу' });
    `, quote], { cwd: release, env: { ...process.env, MOST_STATE_DIR: state }, windowsHide: true });
    const before = store.read();
    assert.equal(before.rev, first.rev + 3);
    assert.deepEqual(store.history().slice(-2).map(event => [event.action, event.quote]),
      [['add', quote], ['pause', 'Поставь Kimi на паузу']]);
    assert.equal(store.history().some(event => event.action === 'kimi-rights-628'), false);
    assert.equal(kimi(before).roles.writer, false);
    assert.equal(kimi(before).roles.sends, true);
    const target = migration.installTarget(state, before, release);
    assert(migration.apply(state, before.rev, target));
    for (const seat of [kimi(target), kimi(store.read())]) {
      assert.deepEqual(seat.roles, kimi(before).roles);
      assert.equal(seat.state, 'paused');
      assert.deepEqual(seat.pause, kimi(before).pause);
    }
  }],
  ['Миграция снимает стартовую паузу из init и включает роли без CLI', () => {
    const state = path.join(f.root, 'initial-state'), store = registry.create(state);
    store.update(store.read().rev, roster => { kimi(roster).adapter_params.path = path.join(f.root, 'missing-kimi.exe'); }, oldRoles);
    const before = store.read();
    assertRights(kimi(before), false);
    assert.equal(kimi(before).state, 'paused');
    assert(migration.apply(state, before.rev));
    assertRights(kimi(store.read()));
    assert.equal(kimi(store.read()).state, 'active');
    assert.equal(kimi(store.read()).pause, null);
  }],
  ['Именной team_send с write=true проходит штатный preflight до подставного Kimi', async () => {
    const route = require('../common/reroute'), tools = new Map(), sent = [];
    route.tools({ registerTool(name, _schema, run) { tools.set(name, run); } }, 'team');
    route.declare('kimi', 'kimi_send', route.fields, args => {
      const id = randomUUID(), card = { id, status: 'done', requestId: args.request_id };
      route.tag(card);
      const bundle = path.join(f.state, 'kimi-jobs', id);
      fs.mkdirSync(bundle, { recursive: true });
      fs.writeFileSync(path.join(bundle, 'card.json'), JSON.stringify(card));
      sent.push(args);
      return { isError: false, content: [{ type: 'text', text: 'Номер поручения: ' + id }] };
    });
    const answer = await tools.get('team_send')({ to: 'kimi', write: true, role: 'текст', folder: f.folder, task: 'Напиши файл', reroute: false });
    assert.equal(answer.isError, false, h.text(answer));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].write, true);
    assert.equal(sent[0].folder, f.folder);
  }],
  ['Запуск автора и советника получает MCP по реестру, запуск проверяющего получает только чтение', async () => {
    f.probe();
    const c = await h.client(f);
    async function run(role, task, write) {
      const request_id = randomUUID();
      const reply = await c.callTool({ name: 'kimi_send', arguments: { role, task, write, request_id, folder: f.folder, reroute: false } });
      assert(!reply.isError, h.text(reply));
      const card = h.cards(f).find(j => j.requestId === request_id);
      assert(card, h.text(reply));
      const result = await h.wait(f, card.id);
      assert.equal(result.status, 'done', result.error);
      return result;
    }
    try {
      const writer = await run('текст', 'FAKE:write', true);
      assert.equal(writer.profileKind, 'writer');
      assert.equal(writer.write, true);
      assert.equal(writer.mcpPolicy, 'project');
      assert(fs.existsSync(path.join(f.folder, 'kimi-wrote.txt')));
      const advice = await run('совет', 'FAKE:success', false);
      assert.equal(advice.profileKind, 'reader');
      assert.equal(advice.mcpPolicy, 'project');
      const profile = fs.readFileSync(advice.profileFile, 'utf8');
      for (const tool of ['claude__claude_send', 'codex__codex_send', 'antigravity__antigravity_send', 'deepseek__deepseek_send', 'team__team_ask']) {
        assert(advice.profileTools.includes('mcp__' + tool), tool);
        assert(profile.includes('  - mcp__' + tool + '\n'), tool);
      }
      const review = await run('проверка', 'FAKE:success', false);
      assert.equal(review.write, false);
      assert.equal(review.previous, null);
      assert.equal(review.mcpPolicy, 'none');
      assert.equal(review.outgoingCount, 0);
      assert.deepEqual(review.profileTools, ['Read', 'Grep', 'Glob']);
      assert(!fs.existsSync(path.join(review.executionFolder, '.kimi-code', 'mcp.json')));
      const denied = await c.callTool({ name: 'kimi_send', arguments: {
        role: 'проверка', task: 'FAKE:write', write: true, folder: f.folder, reroute: false,
      } });
      assert(denied.isError);
      assert.match(h.text(denied), /только чтение/);
    } finally { await c.close(); }
  }],
  ['Гость Antigravity читает появившуюся карточку Kimi через result и status по номеру', async () => {
    const client = await h.client(f, 'antigravity');
    try {
      for (const name of ['kimi_result', 'kimi_status']) {
        const id = randomUUID(), bundle = path.join(f.state, 'kimi-jobs', id);
        const resultFile = path.join(bundle, id + '.result.txt');
        fs.mkdirSync(bundle, { recursive: true });
        fs.writeFileSync(resultFile, 'Готовый результат ' + name);
        const publish = new Promise((resolve, reject) => {
          setTimeout(() => {
            try {
              fs.writeFileSync(path.join(bundle, 'card.json'), JSON.stringify({ id, status: 'done', resultFile }));
              resolve();
            } catch (error) { reject(error); }
          }, 300);
        });
        const [answer] = await Promise.all([client.callTool({ name, arguments: { id } }), publish]);
        assert(!answer.isError, h.text(answer));
        assert(h.text(answer).includes('Готовый результат ' + name), h.text(answer));
      }
    } finally { await client.close(); }
  }],
  ['Явно заданные владельцем роли сохраняются при повторной установке', () => {
    const seat = structuredClone(kimi(f.store.read()));
    const disabled = { ...seat, roles: { ...seat.roles, writer: false, sends: false } };
    changeMember('remove', { quote: 'Убери Kimi из состава' });
    changeMember('add', { member: disabled, quote: 'Верни Kimi без записи и исходящих' });
    assertRights(kimi(changeMember('list')), false);
    const before = f.store.read();
    const target = migration.installTarget(f.state, before, release);
    assert.equal(migration.digest(target), migration.digest(before));
    assert.equal(migration.apply(f.state, before.rev), false);
  }],
]);

