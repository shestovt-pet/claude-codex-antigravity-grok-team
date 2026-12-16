'use strict';
// Один и тот же файл запускается также на базе: node tests/kimi-send-630.js --identity.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const f = require('./team-v16-fixture'), root = path.resolve(__dirname, '..');
const tests = [], test = (name, fn) => tests.push([name, fn]);
const identityOnly = process.argv.includes('--identity');
const at = new Date(Date.now() - process.uptime() * 1000).toISOString();
const live = { status: 'running', childPid: process.pid, childStartedAt: at, startedAt: at, role: 'совет' };
function setup(name) {
  const state = path.join(f.RUN, name), archive = path.join(state, 'archive');
  const registry = require('../common/members-store').create(state);
  registry.update(registry.read().rev, n => {
    for (const m of n.members.filter(m => ['kimi', 'codex', 'deepseek'].includes(m.id))) {
      m.state = 'active'; m.pause = null; m.roles.sends = m.roles.receives = true;
      if (m.id === 'deepseek') m.adapter_params.path = path.join(__dirname, 'fake-dsh.cmd');
    }
  }, { action: 'test', who: 'test', reason: '630' }, { phase: 'B' });
  f.json(path.join(state, 'ready/team.json'), { pid: 7000, release: root });
  return { ...process.env, MOST_STATE_DIR: state, MOST_CODEX_JOBS_DIR: path.join(state, 'codex-jobs'),
    MOST_CODEX_ARCHIVE_DIR: archive, MOST_CLIENT: 'job', MOST_JOB_ID: 'parent', MOST_PROBE_ONLY: '0',
    MOST_DSH_NO_PROFILES: '1', DSH_PATH: path.join(__dirname, 'fake-dsh.cmd'), MOST_TEST_KEEP: '1' };
}
async function call(env, server, name, args) {
  const client = new Client({ name: 'kimi-test', version: '2.7.2' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'servers', server, 'index.js')], env, stderr: 'pipe' });
  try {
    await client.connect(transport);
    try {
      const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 60000 });
      return { refused: !!r.isError, text: r.content.map(c => c.text).join('\n') };
    } catch (e) {
      if (![-32601, -32602].includes(e.code)) throw e;
      return { refused: true, text: e.message };
    }
  } finally { await client.close(); }
}
const send = env => call(env, 'deepseek', 'deepseek_send', { task: 'Проба отправителя', role: 'совет', reroute: false });
for (const kind of ['done', 'cancelled', 'archive', 'foreign', 'missing', 'valid', 'foreign-pid', 'flagged']) {
  test('630: MCP родитель ' + kind, async () => {
    const env = setup(kind), state = env.MOST_STATE_DIR;
    const save = (file, card) => f.json(path.join(state, file), { id: 'parent', ...live, ...card });
    if (kind === 'archive') save('archive/parent.json', { archived: true });
    else if (kind === 'foreign-pid') save('codex-jobs/parent.json', { childPid: 2147483000 });
    else if (kind === 'flagged') save('codex-jobs/parent.json', { archived: true });
    else if (kind === 'foreign') {
      save('kimi-jobs/actual/card.json', { id: 'actual' }); // действительный родитель MCP
      save('codex-jobs/parent.json', { childPid: 2147483000 });
    } else if (kind !== 'missing') save('kimi-jobs/parent/card.json', { status: kind === 'valid' ? 'running' : kind });
    const results = [await send(env), await call(env, 'team', 'team_ask', { text: 'Проба автора' })];
    for (const [i, r] of results.entries()) {
      console.log(kind, i ? 'team_ask' : 'deepseek_send', r.refused ? r.text.split('\n').slice(0, 3).join(' ') : 'разрешено');
    }
    for (const r of results) {
      assert.equal(r.refused, kind !== 'valid', r.text);
      if (['done', 'cancelled'].includes(kind)) assert(r.text.includes('не идёт (' + kind + ')'), r.text);
      if (kind === 'foreign') assert.match(r.text, /разные поручения/);
      if (kind === 'archive' || kind === 'missing') assert.match(r.text, /-32601|-32602/);
    }
    if (kind !== 'valid') {
      for (const dir of ['deepseek-jobs', 'inbox', 'routes']) {
        const d = path.join(state, dir);
        assert(!fs.existsSync(d) || !fs.readdirSync(d).some(n => n.endsWith('.json')), d);
      }
    }
  });
}
test('630: формат хранилища и приоритет папки совпадают с job-chain', () => {
  const identity = require('../common/job-identity'), chain = require('../common/job-chain');
  const stores = f.stores.roots();
  f.json(path.join(stores.codex, 'pair.json'), { id: 'pair', status: 'done' });
  f.json(path.join(stores.codex, 'pair/card.json'), { id: 'pair', status: 'running' });
  f.json(path.join(stores.antigravity, 'wrong.json'), { id: 'wrong', status: 'running' });
  f.json(path.join(stores.antigravity, 'normal/card.json'), { id: 'normal', status: 'running' });
  for (const id of ['pair', 'wrong', 'normal']) {
    process.env.MOST_JOB_ID = id;
    const rows = chain.cards().filter(j => j.id === id);
    assert.deepEqual(identity.currentJob(), rows[0] || null);
    assert.equal(rows.length, id === 'wrong' ? 0 : 1);
    if (rows.length) assert.equal(rows[0].status, 'running');
  }
});
if (!identityOnly) {
  for (const guest of [true, false]) test('630: битая посторонняя карточка, ' + (guest ? 'гость' : 'поручение'), async () => {
    const env = setup(guest ? 'guest' : 'job');
    if (guest) { env.MOST_CLIENT = 'codex'; delete env.MOST_JOB_ID; }
    else f.json(path.join(env.MOST_STATE_DIR, 'kimi-jobs/parent/card.json'), { ...live, id: 'parent' });
    f.write(path.join(env.MOST_STATE_DIR, 'deepseek-jobs/broken.json'), '{');
    const r = await send(env);
    assert(!r.refused, r.text);
    assert.match(r.text, /В ОЧЕРЕДИ/);
  });
  test('630: нечитаемый предок не считается посторонней карточкой', async () => {
    const env = setup('bad-ancestor');
    f.json(path.join(env.MOST_STATE_DIR, 'kimi-jobs/parent/card.json'), { ...live, id: 'parent', parentJob: 'ancestor' });
    f.write(path.join(env.MOST_STATE_DIR, 'codex-jobs/ancestor.json'), '{');
    const r = await send(env);
    assert(r.refused && r.text.includes('не читаются'), r.text);
    assert(!fs.existsSync(path.join(env.MOST_STATE_DIR, 'job-chain/parent/parent')));
  });
  test('630: persist=false сохраняет изменения для следующего persist=true', () => {
    const dir = f.stores.roots().deepseek;
    const tag = require('crypto').createHash('sha1').update(dir).digest('hex').slice(0, 8);
    const index = path.join(process.env.MOST_STATE_DIR, 'scan-index', path.basename(dir) + '-' + tag + '.json');
    const before = fs.existsSync(index) && fs.readFileSync(index, 'utf8');
    f.json(path.join(dir, 'later.json'), { id: 'later', status: 'done' });
    f.stores.scan('deepseek', false, { persist: false });
    assert.equal(fs.existsSync(index) && fs.readFileSync(index, 'utf8'), before);
    f.stores.scan('deepseek', false, { persist: true });
    assert.equal(JSON.parse(fs.readFileSync(index)).entries['later.json'].j.id, 'later');
  });
  test('630: порядок вложенных свойств schema при повторе из Kimi', async () => {
    const env = setup('sorted');
    f.json(path.join(env.MOST_STATE_DIR, 'kimi-jobs/parent/card.json'), { ...live, id: 'parent' });
    // У qwen_send есть произвольное поле schema. Только гостевая очередь, без HTTP и исполнителя.
    const registry = require('../common/members-store').create(env.MOST_STATE_DIR);
    registry.update(registry.read().rev, n => n.members.push({ id: 'qwen', title: 'Qwen', family: 'qwen',
      specialization: 'Чтение', external: true, adapter: 'local-http', adapter_params: {
        base_url: 'http://127.0.0.1:8091/v1', model: 'thinkingcap-qwen4', timeout_ms: 900000 },
      roles: { receives: true, sends: false, voter: false, writer: false, literary: false, conductor: false, fallback_conductor: false },
      state: 'active', pause: null }), { action: 'test', who: 'test', reason: '630' }, { phase: 'B' });
    const first = { task: 'Проба порядка', role: 'совет', reroute: false,
      schema: { type: 'object', anyOf: [{ title: '1', properties: { x: {}, y: {} } }, { type: 'string' }] } };
    const again = { ...first, schema: { anyOf: [{ properties: { y: {}, x: {} }, title: '1' }, { type: 'string' }], type: 'object' } };
    const start = await call(env, 'qwen', 'qwen_send', first);
    assert(!start.refused, start.text);
    const id = /Номер поручения: ([\w-]+)/.exec(start.text)?.[1];
    assert(id, start.text);
    const replay = await call(env, 'qwen', 'qwen_send', again);
    assert(!replay.refused && replay.text.includes('возвращено прежнее поручение ' + id + ' (те же аргументы в том же поручении)'), replay.text);
    const dir = path.join(env.MOST_STATE_DIR, 'qwen-jobs');
    assert.deepEqual(fs.readdirSync(dir).filter(n => fs.existsSync(path.join(dir, n, 'card.json'))), [id]);
    again.schema.anyOf.reverse();
    const changed = await call(env, 'qwen', 'qwen_send', again);
    assert(!changed.refused && !changed.text.includes(id), changed.text);
    assert.equal(fs.readdirSync(dir).filter(n => fs.existsSync(path.join(dir, n, 'card.json'))).length, 2);
    // Даже уже существующий запрос не обходит повторную проверку родителя.
    f.json(path.join(env.MOST_STATE_DIR, 'kimi-jobs/parent/card.json'), { ...live, id: 'parent', status: 'done' });
    const expired = await call(env, 'qwen', 'qwen_send', first);
    assert(expired.refused && expired.text.includes('не идёт'), expired.text);
  });
  test('630: проба team не запускает cleanup и afterDeploy', async () => {
    const env = setup('probe');
    Object.assign(env, { MOST_CLIENT: 'claude', MOST_TEST_CHAT_ORIGIN: 'proven', MOST_PROBE_ONLY: '1' });
    delete env.MOST_JOB_ID;
    const spy = path.join(env.MOST_STATE_DIR, 'spy.cjs'), events = spy + '.log';
    f.write(spy, [
      "const mark = s => require('fs').appendFileSync(" + JSON.stringify(events) + ", s + '\\n');",
      "require(" + JSON.stringify(require.resolve('../common/restart-hold')) + ").cleanup = async () => mark('cleanup');",
      "require(" + JSON.stringify(require.resolve('../common/team')) + ").Team.prototype.afterDeploy = async () => mark('afterDeploy');",
      "mark('ready');"
    ].join('\n'));
    const client = new Client({ name: 'probe-test', version: '1' });
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath,
        args: ['-r', spy, path.join(root, 'servers/team/index.js')], env, stderr: 'pipe' }));
      await client.listTools();
      await new Promise(resolve => setTimeout(resolve, 5500));
      await client.listTools();
      assert.equal(fs.readFileSync(events, 'utf8').trim(), 'ready');
    } finally { await client.close(); }
  });
}
f.run(tests);
