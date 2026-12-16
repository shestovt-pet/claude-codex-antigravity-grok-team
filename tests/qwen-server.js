'use strict';
const assert = require('assert/strict'), fs = require('fs'), os = require('os'), path = require('path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { probe } = require('../common/probe');
const { serverReady } = require('./runner-support');
const fake = require('./fake-local');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-')), state = path.join(root, 'state');
const material = path.join(root, 'материал.txt'), jobs = path.join(state, 'qwen-jobs');
const activityFile = path.join(root, 'last-used.txt'), oldStamp = new Date('2000-01-01T00:00:00Z');
const serverInfo = path.join(root, 'server-info.json'), missingServerInfo = path.join(root, 'нет-server-info.json');
const renameFixture = path.join(root, 'rename-fixture.js'), renameMarker = path.join(root, 'card-rename-blocked.txt');
const ensureMode = path.join(root, 'ensure-mode.txt'), ensureLog = path.join(root, 'ensure-log.jsonl');
const ensureScript = `
  const fs = require('fs');
  const [modeFile, log, arg] = process.argv.slice(1);
  const mode = fs.readFileSync(modeFile, 'utf8');
  fs.appendFileSync(log, JSON.stringify({ mode, arg, pid: process.pid }) + '\\n');
  if (mode === 'fail') {
    process.stderr.write('отказ обёртки ' + 'ы'.repeat(2400) + ' конец');
    process.exitCode = 7;
  } else if (mode === 'wait') {
    process.stderr.write('обёртка ждёт');
    setInterval(() => {}, 1000);
  } else {
    process.stdout.write('started mode=GPU wait=0.1s\\r\\n');
  }
`;
const serverFile = require.resolve('../servers/qwen');
const model = 'thinkingcap-qwen4';
const tools = ['qwen_cancel', 'qwen_result', 'qwen_send', 'qwen_status'];
Object.assign(process.env, { MOST_REPO_ROOT: root, MOST_STATE_DIR: state, MOST_CLIENT: 'claude', MOST_JOB_ID: '',
  MOST_NOTIFY: 'off', MOST_TEST_CHAT_ORIGIN: 'proven' });
fs.writeFileSync(material, 'НЕ ВКЛЮЧАТЬ\r\nПрочитанная строка\r\nНЕ ВКЛЮЧАТЬ');
fs.writeFileSync(ensureMode, 'ok');
fs.writeFileSync(ensureLog, '');
fs.writeFileSync(serverInfo, '\uFEFF' + JSON.stringify({ mode: 'CPU', n_ctx_slot: 16384, parallel: 4 }));
fs.writeFileSync(renameFixture, `
  const fs = require('fs'), path = require('path'), rename = fs.renameSync;
  const marker = ${JSON.stringify(renameMarker)};
  fs.renameSync = (src, dst) => {
    if (path.basename(dst) === 'card.json' && !fs.existsSync(marker)) {
      const card = JSON.parse(fs.readFileSync(src, 'utf8'));
      if (card.status === 'done' && card.task === 'Проба записи карточки') {
        fs.writeFileSync(marker, card.id);
        throw Object.assign(Error('Карточка занята чтением'), { code: 'EBUSY' });
      }
    }
    return rename(src, dst);
  };
`);
const registry = require('../common/members-store').create(state);
registry.read();

function update(fn) {
  return registry.update(registry.read().rev, fn, { action: 'test', who: 'claude', reason: 'Проверка Qwen' });
}
function params(patch) {
  update(roster => Object.assign(roster.members.find(m => m.id === 'qwen').adapter_params, patch));
}
const ensureCalls = () => fs.readFileSync(ensureLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
function setPause(paused) {
  update(roster => {
    const member = roster.members.find(m => m.id === 'qwen');
    member.state = paused ? 'paused' : 'active';
    member.pause = paused ? { kind: 'manual', scope: 'participant', since: new Date().toISOString(), until: null, next_probe: null } : null;
  });
}
const text = r => r.content.map(c => c.text).join('\n');
const read = id => JSON.parse(fs.readFileSync(path.join(jobs, id, 'card.json'), 'utf8'));
const count = () => fs.existsSync(jobs) ? fs.readdirSync(jobs, { withFileTypes: true }).filter(e => e.isDirectory()).length : 0;
const call = (name, args = {}, client = main) => client.callTool({
  name: 'qwen_' + name, arguments: name === 'send' ? { reroute: false, ...args } : args,
});
async function send(task, args = {}) {
  const response = await call('send', { task, ...args });
  if (response.isError) assert.match(text(response), /^никто не доступен: qwen —/);
  const id = /Номер поручения: ([\w-]+)/.exec(text(response))?.[1] || response._meta?.routeJobId;
  assert(id, text(response));
  return id;
}
async function connect(client = 'claude') {
  const env = { ...process.env, MOST_CLIENT: client };
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--require', renameFixture, serverFile], env, stderr: 'pipe' });
  const c = new Client({ name: 'qwen-test', version: '1' });
  await c.connect(transport);
  clients.push(c);
  if (client === 'claude') await serverReady(state, transport.pid);
  return c;
}
async function waitFor(fn) {
  const end = Date.now() + 20000;
  let value;
  do {
    value = fn();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < end);
  assert.fail('Ожидаемое состояние не наступило.');
}

const clients = [];
let backend, main, other, resetActivity = false;
const tests = [
  ['реестр включает сервер в установку без права голоса и записи', () => {
    const members = require('../common/members');
    assert(members.serversForInstall().includes('qwen'));
    assert(!members.voters().some(m => m.id === 'qwen'));
    assert(!members.canWrite('qwen'));
    const { family } = require('../common/model-family');
    for (const id of [model, 'Qwen4', 'bottlecapai/ThinkingCap-Qwen4-35B-A3B-GGUF']) assert.equal(family(id), 'qwen');
    const choice = require('../common/model-choice');
    for (const cls of choice.CLASSES) assert.equal(choice.TABLE.qwen[cls].model, model);
    for (const level of choice.LEVEL_NAMES) assert.equal(choice.choose('qwen', { level }).model, model);
  }],
  ['проба установки без обращения к бэкенду объявляет наборы Claude и гостей', async () => {
    const access = require('../common/access');
    const before = backend.requests.length;
    for (const client of ['claude', 'codex', 'antigravity', 'deepseek', 'kimi']) {
      const { tools: offered } = await probe(serverFile, { ...process.env, MOST_CLIENT: client,
        MOST_PROBE_ONLY: '1', MOST_PROBE_GUEST: 'full', MOST_TEST_CHAT_ORIGIN: '' }, 20000, { allowEmpty: true });
      const actual = offered.map(t => t.name).sort();
      assert.deepEqual(actual, access.guestTools('qwen', client).sort(), client);
      if (client === 'claude') assert.deepEqual(actual, tools);
    }
    assert.equal(backend.requests.length, before);
    assert.equal(ensureCalls().length, 0);
    assert.equal(count(), 0);
    assert(!fs.existsSync(path.join(state, 'ready')));
    main = await connect();
    other = await connect();
    const listed = (await main.listTools()).tools;
    assert.deepEqual(listed.map(t => t.name).sort(), tools);
    assert.equal(listed.find(t => t.name === 'qwen_send').inputSchema.properties.schema.type, 'object');
  }],
  ['отказ записи, программ, продолжения и голоса до карточки и HTTP', async () => {
    const before = count();
    for (const extra of [{ write: true }, { full_access: true }, { fullAccess: true }, { continue_id: '' }, { continue_id: 'old' }]) {
      const r = await call('send', { task: 'Отказ', files: [path.join(root, 'нет-файла.txt')], ...extra });
      assert(r.isError);
      assert.match(text(r), /не поддерживается: qwen только читает/);
    }
    const r = await call('send', { task: 'Проверка', change: 'candidate' });
    assert(r.isError);
    assert.match(text(r), /не голосует/);
    assert.equal(count(), before);
    assert.equal(backend.requests.length, 0);
  }],
  ['пауза даёт отказ до карточки', async () => {
    setPause(true);
    try {
      const r = await call('send', { task: 'Вопрос' });
      assert(r.isError);
      assert.match(text(r), /qwen — участник на паузе/);
      assert.equal(count(), 0);
    } finally { setPause(false); }
  }],
  ['очередь, материал и files, параметры HTTP, результат и модель ответа', async () => {
    const materialText = 'МАТЕРИАЛ\n' + 'я'.repeat(310000) + '\nКОНЕЦ МАТЕРИАЛА';
    const args = { text: materialText, files: [{ path: material, lines: '2' }], level: 'strong', request_id: 'repeat' };
    const id = await send('Извлеките число', args);
    const r = await call('result', { id, wait_sec: 20 });
    assert(!r.isError, text(r));
    assert.match(text(r), /Число: 42/);
    assert.match(text(r), /provider_reported/);
    assert.match(text(r), /запрошено thinkingcap-qwen4, ответила иная-модель-из-ответа/);
    assert.doesNotMatch(text(r), /скрытое рассуждение/);
    const card = read(id), { temperature, top_p, top_k, stream, messages, model: requested, reasoning_effort } = backend.requests.at(-1).body;
    assert.deepEqual({ temperature, top_p, top_k, stream, requested, reasoning_effort },
      { temperature: 1.0, top_p: 0.95, top_k: 20, stream: false, requested: model, reasoning_effort: 'high' });
    assert.match(text(r), /модель и уровень: thinkingcap-qwen4, рассуждение high/);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].role, 'user');
    const prompt = messages[0].content;
    assert.match(prompt, /Только чтение/);
    assert(prompt.includes(materialText));
    assert(prompt.indexOf('КОНЕЦ МАТЕРИАЛА') < prompt.indexOf('Прочитанная строка'));
    assert.match(prompt, /Прочитанная строка[\s\S]+Поручение:\nИзвлеките число$/);
    assert.doesNotMatch(prompt, /НЕ ВКЛЮЧАТЬ/);
    assert.equal(card.status, 'done');
    assert.equal(card.level, 'strong');
    assert.equal(card.modelConfirmed, false);
    assert.equal(card.provenance.evidence_level, 'provider_reported');
    assert.equal(card.provenance.provider_reported_text_model, 'иная-модель-из-ответа');
    assert.equal(fs.readFileSync(card.resultFile, 'utf8'), 'Число: 42');
    assert.equal(backend.requests.at(-1).body.response_format, undefined);
    assert.deepEqual(backend.preflight.at(-1), { route: '/tokenize', body: { content: prompt } });
    const next = await send('Другой вопрос на том же материале', { ...args, request_id: 'next' });
    await call('result', { id: next, wait_sec: 20 });
    assert.equal(read(next).modelConfirmed, true);
    assert.equal(read(next).reportedModel, model);
    assert.equal(backend.requests.at(-1).body.messages[0].content, prompt.replace(/Извлеките число$/, 'Другой вопрос на том же материале'));
    const before = count();
    assert.equal(await send('Извлеките число', args), id);
    const conflict = await call('send', { task: 'Другой вопрос', ...args });
    assert(conflict.isError);
    assert.match(text(conflict), /REQUEST_ID_CONFLICT/);
    assert.equal(count(), before);
  }],
  ['schema передаётся серверу, JSON сохраняется, повтор учитывает схему', async () => {
    const schema = { type: 'object', properties: { number: { type: 'integer' } }, required: ['number'], additionalProperties: false };
    const args = { schema, request_id: 'schema' };
    const id = await send('Извлеките число в JSON', args);
    const r = await call('result', { id, wait_sec: 20 });
    const card = read(id);
    assert.equal(card.status, 'done');
    assert.match(text(r), /^вывод: по схеме$/m);
    assert.deepEqual(backend.requests.at(-1).body.response_format, { type: 'json_schema', json_schema: { name: 'result', schema } });
    assert.deepEqual(card.schema, schema);
    assert.deepEqual(JSON.parse(fs.readFileSync(card.resultFile, 'utf8')), { number: 42 });
    const before = count();
    assert.equal(await send('Извлеките число в JSON', args), id);
    const conflict = await call('send', { task: 'Извлеките число в JSON', ...args, schema: { type: 'array' } });
    assert(conflict.isError);
    assert.match(text(conflict), /REQUEST_ID_CONFLICT/);
    for (const invalid of [null, [], 'строка']) {
      const bad = await call('send', { task: 'Ошибка параметра', schema: invalid });
      assert(bad.isError, text(bad));
    }
    assert.equal(count(), before);
  }],
  ['неразбираемый JSON даёт failed, расход запроса сохраняется', async () => {
    const id = await send('Неверный JSON', { schema: { type: 'object' } });
    const r = await call('result', { id, wait_sec: 20 });
    const card = read(id);
    assert.equal(card.status, 'failed');
    assert.equal(card.resultFile, undefined);
    assert.match(text(r), /ответ не по схеме/);
    assert.equal(card.tokens.tokens_out, 16);
  }],
  ['метрики llama-server, режим, длина рассуждения и сводка нагрузки', async () => {
    const cards = [];
    for (const [task, cached] of [['Вопрос с метриками', 0], ['Кэш из timings', 25]]) {
      const id = await send(task);
      const r = await call('result', { id, wait_sec: 20 });
      const card = read(id);
      cards.push(card);
      assert.equal(card.status, 'done');
      assert.deepEqual(card.tokens, { tokens_in: 120, tokens_out: 16, tokens_cached: cached });
      assert.deepEqual(card.timings, { prompt_ms: 10, predicted_ms: 200, prompt_per_second: 12000, predicted_per_second: 80 });
      assert.equal(card.server_mode, 'GPU', 'режим берётся из строки ensure');
      assert.equal(card.reasoning_chars, 'скрытое рассуждение'.length);
      assert(Number.isFinite(card.seconds));
      assert.doesNotMatch(JSON.stringify(card) + text(r), /скрытое рассуждение/);
      assert.match(text(r), new RegExp('токены: вход 120 \\(из кэша ' + cached + '\\), выход 16; скорость генерации 80 ток/с; режим сервера GPU'));
    }
    assert.match(require('../common/summary').loadLine(state, { qwen: cards }), /Qwen — 2 поручений, токены: вход 240 \(из кэша 25\), выход 32/);
  }],
  ['окно слота из файла проверяется до генерации, текст и вложение считаются вместе', async () => {
    const before = backend.requests.length, preflight = backend.preflight.length;
    backend.options.tokens = 16384 - 4096 + 1;
    try {
      const id = await send('Слишком много', { text: 'Текст материала', files: [{ path: material, lines: '2' }] });
      const r = await call('result', { id, wait_sec: 20 });
      assert.equal(read(id).status, 'failed');
      assert.match(text(r), /материал 12289 токенов больше окна 16384: разделите на части/);
      assert.equal(backend.requests.length, before);
      const checks = backend.preflight.slice(preflight);
      assert.deepEqual(checks.map(check => check.route), ['/tokenize']);
      assert.match(checks[0].body.content, /Текст материала[\s\S]+Прочитанная строка[\s\S]+Слишком много$/);
      backend.options.tokens--;
      const fits = await send('Ровно по окну');
      await call('result', { id: fits, wait_sec: 20 });
      assert.equal(read(fits).status, 'done');
    } finally { backend.options.tokens = 100; }
  }],
  ['без файла окно берётся из /props, запас на ответ настраивается', async () => {
    params({ server_info_file: missingServerInfo, reserve_tokens: 24 });
    try {
      for (const [props, status] of [[{ default_generation_settings: { n_ctx: 123 }, n_ctx: 200 }, 'failed'],
        [{ n_ctx: 124 }, 'done']]) {
        backend.options.props = props;
        const preflight = backend.preflight.length, before = backend.requests.length;
        const id = await send('Окно из свойств сервера');
        await call('result', { id, wait_sec: 20 });
        assert.equal(read(id).status, status);
        assert.deepEqual(backend.preflight.slice(preflight).map(check => check.route), ['/props', '/tokenize']);
        assert.equal(backend.requests.length, before + Number(status === 'done'));
      }
    } finally {
      backend.options.props = { default_generation_settings: { n_ctx: 262144 } };
      params({ server_info_file: serverInfo, reserve_tokens: 4096 });
    }
  }],
  ['ошибка /tokenize оставляет предупреждение, поручение выполняется', async () => {
    backend.options.tokenizeStatus = 503;
    try {
      const id = await send('Ответ даже без подсчёта токенов');
      const r = await call('result', { id, wait_sec: 20 });
      assert.equal(read(id).status, 'done');
      assert.match(read(id).windowWarning, /\/tokenize \(HTTP 503\)/);
      assert.match(text(r), /Предупреждение: не удалось сосчитать токены Qwen/);
      assert.match(text(r), /Число: 42/);
    } finally { backend.options.tokenizeStatus = 200; }
  }],
  ['краткая блокировка файла карточки не задерживает очередь Qwen', async () => {
    const id = await send('Проба записи карточки');
    const r = await call('result', { id, wait_sec: 20 });
    assert.equal(fs.readFileSync(renameMarker, 'utf8'), id);
    assert.equal(read(id).status, 'done');
    assert.match(text(r), /Число: 42/);
    const next = await send('Следующее поручение после блокировки');
    await call('result', { id: next, wait_sec: 20 });
    assert.equal(read(next).status, 'done');
  }],
  ['ensure предшествует каждому HTTP, stdout и low доходят до карточки и ответа, mtime обновляется дважды', async () => {
    resetActivity = true;
    try {
      for (const [task, level, status] of [['Вопрос', undefined, 'done'], ['СБОЙ', 'normal', 'failed']]) {
        const before = ensureCalls().length;
        fs.utimesSync(activityFile, oldStamp, oldStamp);
        const id = await send(task, { level });
        const r = await call('result', { id, wait_sec: 20 });
        const card = read(id), observed = backend.requests.at(-1);
        assert.equal(observed.ensureCount, before + 1);
        assert.equal(ensureCalls().at(-1).arg, 'аргумент с пробелами & символами');
        assert.equal(observed.body.reasoning_effort, 'low');
        assert.equal(card.status, status);
        assert.equal(card.ensureLine, 'started mode=GPU wait=0.1s');
        assert.match(text(r), /^started mode=GPU wait=0\.1s$/m);
        assert.match(text(r), /модель и уровень: thinkingcap-qwen4, рассуждение low/);
        assert(observed.activityAtRequest > oldStamp.getTime(), 'mtime обновлён до HTTP');
        assert(fs.statSync(activityFile).mtimeMs > oldStamp.getTime(), 'mtime снова обновлён после HTTP');
      }
    } finally { resetActivity = false; }
  }],
  ['выход ensure с ошибкой и таймаут останавливают поручение до HTTP', async () => {
    const before = backend.requests.length;
    try {
      fs.writeFileSync(ensureMode, 'fail');
      let id = await send('Не отправлять');
      let r = await call('result', { id, wait_sec: 20 });
      assert.equal(read(id).status, 'failed');
      assert.equal(read(id).error, 'локальная модель не поднялась: ' + ('отказ обёртки ' + 'ы'.repeat(2400)).slice(0, 2000));
      assert.match(text(r), /локальная модель не поднялась: отказ обёртки/);
      fs.writeFileSync(ensureMode, 'wait');
      params({ ensure_timeout_ms: 750 });
      id = await send('Таймаут запуска');
      r = await call('result', { id, wait_sec: 20 });
      assert.equal(read(id).status, 'failed');
      assert.match(text(r), /локальная модель не поднялась: истёк таймаут запуска \(750 мс\)/);
      assert.equal(backend.requests.length, before);
    } finally {
      params({ ensure_timeout_ms: 330000 });
      fs.writeFileSync(ensureMode, 'ok');
    }
  }],
  ['отмена прерывает ensure и не ждёт замка очереди', async () => {
    const before = backend.requests.length;
    const ensureBefore = ensureCalls().length;
    fs.writeFileSync(ensureMode, 'wait');
    const id = await send('Отменить запуск');
    try {
      const { pid } = await waitFor(() => ensureCalls()[ensureBefore]);
      const lease = await require('../common/locks').waitLock('qwen_queue', 'all', {}, 3000);
      assert(lease.ok, 'замок очереди должен быть доступен во время ensure');
      try {
        const r = await call('cancel', { id }, other);
        assert(!r.isError, text(r));
        assert.equal(read(id).status, 'cancelled');
      } finally { await lease.release(); }
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      assert.equal(backend.requests.length, before);
    } finally {
      if (read(id).status === 'running') await call('cancel', { id });
      fs.writeFileSync(ensureMode, 'ok');
    }
  }],
  ['null отключает ensure, ошибка отметки активности остаётся предупреждением', async () => {
    const before = ensureCalls().length;
    const requests = backend.requests.length;
    params({ ensure_command: null, activity_file: root });
    try {
      const id = await send('Без запуска', { level: 'fast' });
      const r = await call('result', { id, wait_sec: 20 });
      assert.match(text(r), /Число: 42/);
      assert.match(text(r), /Предупреждение: не удалось обновить отметку активности Qwen/);
      const card = read(id);
      assert.equal(card.status, 'done');
      assert.equal(card.ensureLine, undefined);
      assert.equal(card.server_mode, 'CPU');
      assert.match(card.activityWarning, /отметку активности/);
      assert.equal(ensureCalls().length, before);
      assert.equal(backend.requests.length, requests + 1);
      assert.equal(backend.requests.at(-1).body.reasoning_effort, 'low');
    } finally { params({ ensure_command: [process.execPath, '-e', 'process.exit(98)'], activity_file: activityFile }); }
  }],
  ['другой экземпляр отменяет выполняемый HTTP-запрос, отмена очереди не запускает HTTP', async () => {
    const before = backend.requests.length;
    const id = await send('ЖДАТЬ', { level: 'strong' });
    const observed = await waitFor(() => backend.requests[before]);
    assert.equal(read(id).status, 'running');
    const queued = await send('ЕЩЁ В ОЧЕРЕДИ');
    assert.equal(read(queued).status, 'queued');
    assert.match(text(await call('status')), new RegExp(id + ' · running\nмодель и уровень: thinkingcap-qwen4, рассуждение high'));
    const queuedCancel = await call('cancel', { id: queued });
    assert(!queuedCancel.isError, text(queuedCancel));
    assert.equal(read(queued).status, 'cancelled');
    const runningCancel = await call('cancel', { id }, other);
    assert(!runningCancel.isError, text(runningCancel));
    assert.equal(read(id).status, 'cancelled');
    assert.match(read(id).stopConfirmed.basis, /HTTP-запрос/);
    await waitFor(() => observed.closed);
    assert.equal(backend.requests.length, before + 1);
    assert.equal(read(id).resultFile, undefined);
  }],
  ['сбой HTTP и таймаут сохраняют failed', async () => {
    let id = await send('СБОЙ');
    assert.match(text(await call('result', { id, wait_sec: 20 })), /HTTP 503/);
    assert.equal(read(id).status, 'failed');
    update(roster => { roster.members.find(m => m.id === 'qwen').adapter_params.timeout_ms = 250; });
    try {
      id = await send('ЖДАТЬ');
      assert.match(text(await call('result', { id, wait_sec: 20 })), /Истёк таймаут/);
      assert.equal(read(id).status, 'failed');
    } finally {
      update(roster => { roster.members.find(m => m.id === 'qwen').adapter_params.timeout_ms = 900000; });
    }
  }],
  ['недоступный llama-server сохраняет failed и понятную причину', async () => {
    await backend.close();
    const id = await send('Вопрос');
    assert.match(text(await call('result', { id, wait_sec: 20 })), /127\.0\.0\.1:\d+ не отвечает: llama-server не запущен\?/);
    assert.equal(read(id).status, 'failed');
  }],
  ['снятие участника не делает его историю читаемой старым выпуском', () => {
    const old = path.join(root, 'old');
    fs.mkdirSync(path.join(old, 'common'), { recursive: true });
    fs.writeFileSync(path.join(old, 'common', 'members-store.js'), "const ADAPTERS = ['kimi-cli'];\n");
    const rollback = require('../common/members-rollback');
    assert.match(rollback.blockers(state, [old]).join('\n'), /local-http/);
    update(roster => { roster.members.find(m => m.id === 'qwen').state = 'removed'; });
    assert.match(rollback.blockers(state, [old]).join('\n'), /local-http/);
    assert.deepEqual(rollback.blockers(state, [path.join(__dirname, '..')]), []);
  }],
];

async function run() {
  backend = await fake.start(observed => {
    observed.ensureCount = ensureCalls().length;
    if (resetActivity && fs.existsSync(activityFile)) {
      observed.activityAtRequest = fs.statSync(activityFile).mtimeMs;
      fs.utimesSync(activityFile, oldStamp, oldStamp);
    }
  });
  // Настройки в реестре отличаются, чтобы проверить оба переопределения.
  process.env.MOST_LOCAL_URL = backend.url;
  process.env.MOST_LOCAL_ENSURE = JSON.stringify([process.execPath, '-e', ensureScript, ensureMode, ensureLog, 'аргумент с пробелами & символами']);
  update(roster => {
    roster.members.push({ id: 'qwen', title: 'Qwen', family: 'qwen', specialization: 'Чтение', external: true,
      adapter: 'local-http', adapter_params: { base_url: 'http://127.0.0.1:8091/v1', model, timeout_ms: 900000,
        ensure_command: [process.execPath, '-e', 'process.exit(98)'], activity_file: activityFile, server_info_file: serverInfo },
      roles: { receives: true, sends: false, voter: false, writer: false, literary: false, conductor: false, fallback_conductor: false },
      state: 'active', pause: null });
  });
  let passed = 0, failed = 0;
  try {
    for (const [label, test] of tests) {
      try { await test(); passed++; console.log('OK ' + label); }
      catch (e) { failed++; console.log('FAIL ' + label + ': ' + e.stack); }
    }
    console.log('Итого: пройдено ' + passed + ', провалено ' + failed + ', пропущено 0');
    process.exitCode = failed ? 1 : 0;
  } finally {
    await Promise.all(clients.map(c => c.close()));
    await backend.close();
  }
}
run().catch(e => { console.error(e); process.exitCode = 1; });
