'use strict';
// team-v58 §9: штатная проверка совместимости Kimi (tools/kimi-probe.js) на ПОДСТАВНОМ CLI (tests/fake-kimi.js) —
// живой kimi.exe НЕ запускается. Четыре подтверждены → запись launch.recordCompatibility создана; одна не подтверждена →
// записи нет. Отказы: MOST_PROBE_ONLY=1, MOST_JOB_ID, отсутствие CLI.
const fs = require('fs'), path = require('path');
const assert = require('assert/strict');
// setup() задаёт MOST_STATE_DIR ДО require модулей выпуска (paths.js фиксирует stateDir при загрузке) — поэтому состояние
// пробы изолировано в один каталог, а не берётся из реального state клона.
const h = require('./fake-kimi');
const f = h.setup();
const { probe } = require('../tools/kimi-probe');
const launch = require('../common/kimi-launch');
const FAKE = path.join(__dirname, 'fake-kimi.js');
const compatFile = path.join(f.state, 'kimi-compatibility.json');

// Подставной CLI запускается как `node fake-kimi.js <argv>` — prefixArgs кладёт путь к нему перед argv CLI.
const withEnv = (patch, fn) => {
  const save = {};
  for (const k of Object.keys(patch)) { save[k] = process.env[k]; if (patch[k] === undefined) delete process.env[k]; else process.env[k] = patch[k]; }
  return Promise.resolve().then(fn).finally(() => { for (const k of Object.keys(save)) { if (save[k] === undefined) delete process.env[k]; else process.env[k] = save[k]; } });
};
const kimiPath = p => f.store.update(f.store.read().rev, n => { const m = n.members.find(m => m.id === 'kimi'); m.adapter_params.path = p; m.state = 'active'; m.pause = null; }, { action: 'test', who: 'claude', reason: 'путь CLI' });

h.run([
  ['630: у вызова подставного Kimi отдельный таймаут, зависший send получает -32001', async () => {
    const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
    const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
    const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'kimi-test', version: '2.7.2' });
    const slow = new McpServer({ name: 'deepseek', version: '1' });
    slow.registerTool('deepseek_send', { inputSchema: {} }, () => new Promise(() => {}));
    try {
      await slow.connect(b);
      await client.connect(a);
      const opts = { startupTimeoutMs: 120000, toolTimeoutMs: 50 };
      await assert.rejects(h.callMcp(client, opts, 'deepseek_send', {}), e => e.code === -32001);
      const echo = { callTool: (args, schema, options) => options.timeout };
      assert.equal(h.callMcp(echo, { startupTimeoutMs: 120000 }, 'deepseek_send', {}), 60000);
    } finally { await client.close(); await slow.close(); }
  }],
  ['Четыре проверки подтверждены подставным CLI → запись совместимости создана штатной функцией', async () => {
    f.active(); try { fs.unlinkSync(compatFile); } catch {}
    assert.equal(launch.binary(), fs.realpathSync(process.execPath), 'CLI из реестра — подставной node');
    const r = await withEnv({ MOST_PROBE_ONLY: undefined, MOST_JOB_ID: undefined }, () =>
      probe({ workRoot: path.join(f.root, 'probe-ok') }, { prefixArgs: [FAKE], timeoutMs: 60000 }));
    assert.equal(r.delivery, true, 'delivery подтверждена'); assert.equal(r.parsing, true, 'parsing подтверждена'); assert.equal(r.detection, true, 'detection подтверждена');
    assert.equal(r.recorded, true, 'запись создана');
    const compat = await withEnv({ MOST_PROBE_ONLY: undefined }, () => launch.compatibility());
    assert(compat, 'compatibility() вернула запись');
    assert.equal(compat.mcp, true);
    assert.equal(compat.evidence.mcp, r.nonces.mcp);
    assert.equal(compat.version, '2.7.2');
    fs.writeFileSync(compatFile, JSON.stringify({ ...compat, version: '2.5.3', sha256: 'старый' }));
    const cp = require('child_process'), exec = cp.execFile;
    let launches = 0;
    cp.execFile = (...args) => { launches++; return exec(...args); };
    const status = (client = 'kimi-test', jobs = []) => launch.versionStatus(process.execPath, f.state, [FAKE], jobs, client);
    try {
      await withEnv({ MOST_PROBE_ONLY: undefined, MOST_PROBE_GUEST: undefined }, async () => {
        assert.match(await status('most_probe'), /изменился SHA-256/);
        await withEnv({ MOST_PROBE_GUEST: 'full' }, () => status());
        assert.equal(launches, 0);
        await withEnv({ MOST_PROBE_ONLY: '1' }, () => status());
        assert.equal(launches, 0);
        const counted = cp.execFile;
        cp.execFile = (...args) => args.at(-1)(Error('разовый сбой --version'));
        try { assert.match(await status(), /^не определена/); }
        finally { cp.execFile = counted; }
        for (const result of await Promise.all([status(),status()]))
          assert.match(result, /2\.7\.2.*версия изменилась.*2\.5\.3.*новая проба/);
        assert.equal(launches, 1);
        assert.match(await status(), /^2\.7\.2/);
        const cards = ['2.7.3','2.7.4'].map((kimiVersion,i) => ({cli:compat,kimiVersion,finishedAt:new Date(i*1000).toISOString()}));
        assert.match(await status('kimi-test',cards), /^2\.7\.4/);
        fs.writeFileSync(compatFile, JSON.stringify(compat));
        assert.match(await status(), /^2\.7\.2.*MCP проверен/);
        assert.equal(launches, 1);
        fs.writeFileSync(compatFile, JSON.stringify({ ...compat, version: '2.5.3', sha256: 'старый' }));
      });
    } finally { cp.execFile = exec; }
    assert.equal(compat.policy, launch.POLICY); assert.equal(compat.delivery, true); assert.equal(compat.parsing, true); assert.equal(compat.detection, true);
    assert.equal(compat.evidence.delivery, r.nonces.delivery, 'нонс доставки записан в evidence');
  }],
  ...['deferred', 'select', 'version'].map(fault => ['Проба не засчитана без ' + fault, async () => {
    f.active();
    const spawn = (file, args, opts) => {
      const fileName = path.join(opts.cwd, '.kimi-code/mcp.json');
      if (fs.existsSync(fileName)) {
        if (fault === 'deferred') {
          const cfg = JSON.parse(fs.readFileSync(fileName));
          cfg.mcpServers.deepseek.deferred = false;
          fs.writeFileSync(fileName, JSON.stringify(cfg));
        }
        if (fault === 'select') delete opts.env.KIMI_CODE_EXPERIMENTAL_TOOL_SELECT;
        if (fault === 'version') opts.env.MOST_FAKE_PROBE_FAIL = fault;
      }
      return require('child_process').spawn(file, args, opts);
    };
    const r = await withEnv({ MOST_PROBE_ONLY: undefined, MOST_JOB_ID: undefined }, () =>
      probe({ workRoot: path.join(f.root, fault) }, { prefixArgs: [FAKE], spawn }));
    assert(r.delivery && r.parsing && !r.mcp && !r.recorded);
    assert.equal(launch.compatibility(process.execPath), null);
  }]),
  ['Одна проверка не подтверждена (delivery) → записи нет', async () => {
    f.active(); try { fs.unlinkSync(compatFile); } catch {}
    // Подставному CLI через обёртку spawn передаём MOST_FAKE_PROBE_FAIL (cliEnv его бы отфильтровал) — он вернёт не ту метку.
    const cp = require('child_process');
    const spawn = (file, args, opts) => cp.spawn(file, args, { ...opts, env: { ...opts.env, MOST_FAKE_PROBE_FAIL: 'delivery' } });
    const r = await withEnv({ MOST_PROBE_ONLY: undefined, MOST_JOB_ID: undefined }, () =>
      probe({ workRoot: path.join(f.root, 'probe-fail') }, { prefixArgs: [FAKE], spawn, timeoutMs: 60000 }));
    assert.equal(r.delivery, false, 'delivery не подтверждена'); assert.equal(r.parsing, true, 'parsing при этом подтверждена');
    assert.equal(r.recorded, false, 'запись НЕ создана');
    assert(!fs.existsSync(compatFile), 'файл совместимости не записан');
    const compat = await withEnv({ MOST_PROBE_ONLY: undefined }, () => launch.compatibility());
    assert.equal(compat, null, 'compatibility() — null');
  }],
  ['Отказ: MOST_PROBE_ONLY=1 (техническая проба живой kimi.exe не запускает)', async () => {
    f.active();
    await assert.rejects(withEnv({ MOST_PROBE_ONLY: '1', MOST_JOB_ID: undefined }, () => probe({ workRoot: path.join(f.root, 'p1') }, { prefixArgs: [FAKE] })), /MOST_PROBE_ONLY/);
  }],
  ['Отказ: MOST_JOB_ID задан (запускает человек или дирижёр из чата, не поручение)', async () => {
    f.active();
    await assert.rejects(withEnv({ MOST_PROBE_ONLY: undefined, MOST_JOB_ID: 'job-1' }, () => probe({ workRoot: path.join(f.root, 'p2') }, { prefixArgs: [FAKE] })), /MOST_JOB_ID/);
  }],
  ['Отказ: CLI отсутствует (adapter_params.path не существует)', async () => {
    // Явно ставим несуществующий путь (не полагаемся на запасной C:\...\.kimi-code\bin\kimi.exe — живой kimi не трогаем).
    kimiPath(path.join(f.root, 'нет-такого-kimi.exe'));
    await assert.rejects(withEnv({ MOST_PROBE_ONLY: undefined, MOST_JOB_ID: undefined }, () => probe({ workRoot: path.join(f.root, 'p3') }, { prefixArgs: [FAKE] })), /CLI Kimi не найден/);
    f.active();
  }],
]);
