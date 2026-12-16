'use strict';
const fs = require('fs'), path = require('path'), os = require('os'), assert = require('assert/strict');
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-')), state = path.join(root, 'state');
  Object.assign(process.env, { MOST_REPO_ROOT: root, MOST_STATE_DIR: state, MOST_CLIENT: 'claude', MOST_NOTIFY: 'off',
    MOST_KIMI_WORK_ROOT: path.join(root, 'copies'), MOST_KIMI_TEMP_ROOT: path.join(root, 'temp'), MOST_CODEX_JOBS_DIR: '', MOST_CODEX_ARCHIVE_DIR: '', MOST_PROBE_ONLY: '1' });
  fs.mkdirSync(state, { recursive: true }); const folder = path.join(root, 'material'); fs.mkdirSync(folder); fs.writeFileSync(path.join(folder, 'data.txt'), 'исходный материал');
  const store = require('../common/members-store').create(state); store.read();
  function active(on = true) { store.update(store.read().rev, n => { const m = n.members.find(m => m.id === 'kimi'); m.adapter_params.path = process.execPath; m.state = on ? 'active' : 'paused'; m.pause = on ? null : { kind: 'manual', scope: 'participant', since: new Date().toISOString(), until: null, next_probe: null }; }, { action: 'test', who: 'claude', reason: 'проверка' }); }
  // Тесты профилей и отказов задают отдельные сочетания способностей в изолированном реестре.
  function roles(patch) { store.update(store.read().rev, n => { Object.assign(n.members.find(m => m.id === 'kimi').roles, patch); }, { action: 'test', who: 'claude', reason: 'роли для теста' }); }
  function probe() { const cli = require('../common/kimi-launch').identity(process.execPath); const p = { ...cli, version: '2.7.2', policy: require('../common/kimi-launch').POLICY, status: 'passed', delivery: true, parsing: true, detection: true, mcp: true }; fs.writeFileSync(path.join(state, 'kimi-compatibility.json'), JSON.stringify(p)); return p; }
  return { root, state, folder, store, active, roles, probe };
}
async function run(tests) {
  let passed = 0, failed = 0;
  for (const [name, fn] of tests) try { await fn(); passed++; console.log('OK ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + e.stack); }
  console.log('Итого: пройдено ' + passed + ', провалено ' + failed + ', пропущено 0'); process.exitCode = failed ? 1 : 0;
}
// Готовность сервера ждём по СВЕЖЕМУ маркеру restart-servers/<pid>.json (mtime не раньше момента перед connect).
// В одном наборе kimi-server десятки серверов запускаются и закрываются в общей state-папке, оставляя старые маркеры;
// под нагрузкой полного прогона Windows переиспользует только что освободившийся pid, и прежний serverReady по одному лишь
// существованию файла возвращался на чужом (устаревшем) маркере, пока свежий сервер ещё снимал дерево процессов (pending)
// — тогда kimi_send падал с «сервер ещё готовится». Свежий серверAsync всегда перезаписывает маркер уже после снятия
// pending, поэтому ожидание mtime свежего файла принимает только готовый сервер и не ослабляет ни одной проверки.
async function serverReadyFresh(stateDir, pid, since, ms = 120000) {
  if (!pid) throw Error('serverReady: не передан pid транспорта сервера.');
  const file = path.join(stateDir, 'restart-servers', pid + '.json'), end = Date.now() + ms;
  while (Date.now() < end) {
    try { if (fs.statSync(file).mtimeMs >= since) return true; } catch {}
    await new Promise(r => setTimeout(r, 50));
  }
  throw Error('Сервер моста не подготовился за ' + ms + ' мс: нет свежего маркера ' + file + ' (mtime ≥ ' + since + ').');
}
async function client(f, client = 'claude', extra = {}) {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js'), { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({ command: process.execPath, args: [__filename, '--server'], stderr: 'pipe', env: { ...process.env, NODE_ENV: 'test', MOST_CLIENT: client, MOST_PROBE_ONLY: '1', MOST_PROBE_GUEST: 'full', ...extra } });
  const c = new Client({ name: 'kimi-test', version: '1' }); const since = Date.now(); await c.connect(transport); if (client === 'claude') await serverReadyFresh(f.state, transport.pid, since);
  return c;
}
function cards(f) { const dir = path.join(f.state, 'kimi-jobs'); return fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => fs.existsSync(path.join(dir, n, 'card.json'))).map(n => JSON.parse(fs.readFileSync(path.join(dir, n, 'card.json'), 'utf8'))) : []; }
async function wait(f, id, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const j = cards(f).find(j => j.id === id); if (j && !['queued', 'running', 'cancelling'].includes(j.status)) return j; await new Promise(r => setTimeout(r, 50)); }
  throw Error('Нет конечного состояния ' + id);
}
const text = r => (r.content || []).map(c => c.text || '').join('\n');
// Kimi CLI 2.7.2 передаёт toolTimeoutMs в SDK отдельно от startupTimeoutMs.
function callMcp(client, entry, name, args) {
  return client.callTool({ name, arguments: args }, undefined, { timeout: entry.toolTimeoutMs ?? 60000 });
}
async function fake() {
  if (process.argv.includes('--version')) { process.stdout.write('kimi 2.7.2\n'); return; }
  if (process.argv.includes('--help')) { process.stdout.write('fake kimi: -m --output-format stream-json -p\n'); return; }
  const argv = process.argv.slice(2), prompt = argv[argv.indexOf('-p') + 1];
  const name = /most-kimi-task-[a-zA-Z0-9_-]+\.md/.exec(prompt)?.[0]; assert(name);
  const input = fs.readFileSync(path.join(process.cwd(), name), 'utf8');
  const sha = require('../common/kimi-launch').sha;
  // team-v56 А1: профиль передаётся через --agent-file; инструменты берём из него. Фиксируем профиль и очищенную среду CLI.
  const agentFile = argv.includes('--agent-file') ? argv[argv.indexOf('--agent-file') + 1] : null;
  const tools = []; if (agentFile && fs.existsSync(agentFile)) for (const line of fs.readFileSync(agentFile, 'utf8').split('\n')) { const m = /^\s*-\s*([A-Za-z0-9_]+)\s*$/.exec(line); if (m) tools.push(m[1]); }
  // 2.7.2: наличие имени в agent-file ещё не делает схему доступной модели.
  const configFile = path.resolve('.kimi-code/mcp.json');
  const servers = fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile)).mcpServers : {};
  const visible = (s, tool) => process.env.KIMI_CODE_TRUST_WORKSPACE === '1' &&
    process.env.KIMI_CODE_EXPERIMENTAL_TOOL_SELECT === '1' && servers[s]?.deferred === true &&
    servers[s].enabledTools.includes(tool) && tools.includes('mcp__' + s + '__' + tool);
  fs.writeFileSync(path.join(process.env.TEMP, 'observed.json'), JSON.stringify({ argv, effort: process.env.KIMI_MODEL_THINKING_EFFORT, cwd: process.cwd(), env: { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR },
    agentFile, agentSha256: agentFile && fs.existsSync(agentFile) ? sha(fs.readFileSync(agentFile)) : null, tools, inputSha256: sha(input), tail: input.includes('КОНТРОЛЬНЫЙ ХВОСТ'), bytes: Buffer.byteLength(input),
    hasPath: !!process.env.PATH, secret: process.env.FAKE_SECRET_V56 || null, authority: process.env.MOST_AUTHORITY || null, nodeOptions: process.env.NODE_OPTIONS || null, trust: process.env.KIMI_CODE_TRUST_WORKSPACE || null, mostKeys: Object.keys(process.env).filter(k => /^MOST_/i.test(k)).sort() }));
  // team-v58 §9: штатная проверка совместимости (tools/kimi-probe.js) шлёт длинный файл-поручение с уникальной меткой
  // «МЕТКА-ДОСТАВКИ: <нонс>» в самой последней строке и просит вернуть её. Подставной CLI находит метку и возвращает её
  // дословно финальным текстом — так проверка delivery подтверждается без живого kimi.exe. MOST_FAKE_PROBE_FAIL=delivery
  // заставляет вернуть не тот текст (проверка не подтверждается — запись не создаётся).
  // Метка — в САМОЙ ПОСЛЕДНЕЙ строке файла; в head есть пример «МЕТКА-ДОСТАВКИ: <код>», поэтому берём ПОСЛЕДНЕЕ совпадение.
  const deliveryMatches = [...input.matchAll(/МЕТКА-ДОСТАВКИ:\s*([0-9a-fA-F-]{8,})/g)];
  const deliveryMark = deliveryMatches.length ? deliveryMatches[deliveryMatches.length - 1] : null;
  if (deliveryMark) {
    const out = e => process.stdout.write(JSON.stringify(e) + '\n');
    out({ role: 'meta', type: 'system.version', version: '2.7.2' });
    out({ role: 'assistant', tool_calls: [{ type: 'function', function: { name: 'Read' } }] });
    out({ role: 'assistant', content: process.env.MOST_FAKE_PROBE_FAIL === 'delivery' ? 'метку не нашёл' : deliveryMark[1] });
    return;
  }
  if (input.includes('загрузи объявленный инструмент статуса DeepSeek')) {
    const out = e => process.stdout.write(JSON.stringify(e) + '\n');
    out({ role: 'meta', type: 'system.version', version: process.env.MOST_FAKE_PROBE_FAIL === 'version' ? '2.7.3' : '2.7.2' });
    if (!visible('deepseek', 'deepseek_status')) { out({ role: 'assistant', content: 'Не вижу MCP' }); return; }
    const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
    const client = new Client({ name: 'probe-test', version: '1' });
    try {
      await client.connect(new StdioClientTransport(servers.deepseek));
      const response = await callMcp(client, servers.deepseek, 'deepseek_status', {});
      const content = response.content[0].text;
      out({ role: 'assistant', tool_calls: [{ id: 'm1', function: { name: 'mcp__deepseek__deepseek_status' } }] });
      out({ role: 'tool', tool_call_id: 'm1', content });
      out({ role: 'assistant', content });
    } finally { await client.close(); }
    return;
  }
  const scenario = /FAKE:([a-z-]+)/.exec(input)?.[1] || 'success';
  if (scenario === 'orphan') {
    // Подставной снимок: живой процесс набора представляет пережившего родителя потомка.
    fs.writeFileSync(path.join(process.env.TEMP, 'child.json'), JSON.stringify({ pid: Number(process.env.MOST_FAKE_ORPHAN_PID), ppid: process.pid }));
  }
  const emit = e => process.stdout.write(JSON.stringify(e) + '\n');
  if (scenario === 'empty') return;
  if (scenario === 'broken') { process.stdout.write('{bad\n'); return; }
  if (scenario === 'model-error') { process.stdout.write(fs.readFileSync(path.join(__dirname, 'fixtures/kimi/model-error.ndjson'))); process.stderr.write(fs.readFileSync(path.join(__dirname, 'fixtures/kimi/model-error.stderr.txt'))); process.exitCode = 7; return; }
  // team-v60: исчерпан 5-часовой лимит подписки Kimi — провайдерская строка в stderr и код 1 (как у живого kimi.exe).
  if (scenario === 'quota') { emit({ role: 'meta', type: 'system.version', version: '2.7.2' }); process.stderr.write("error: failed to run prompt: provider.api_error: You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends.\n"); process.exitCode = 1; return; }
  if (['wire-quota', 'log-quota', 'wire-rate', 'wire-old-quota'].includes(scenario)) {
    const jobId = name.slice('most-kimi-task-'.length, -'.md'.length);
    const wd = scenario === 'wire-quota' ? 'wd_hashed' : 'wd_' + jobId + '_abc';
    const dir = path.join(process.env.MOST_FAKE_KIMI_HOME, 'sessions', wd, 'session_' + jobId);
    const log = path.join(dir, 'logs', 'kimi-code.log');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const secret = 'Authorization: Bearer fake-secret https://example.invalid/?token=fake-secret';
    fs.writeFileSync(log, scenario === 'log-quota'
      ? 'WARN llm request failed statusCode=429 quota_exhausted retryable=false ' + secret + '\nWARN Prompt turn ended with reason: failed'
      : 'INFO turn ended');
    if (scenario !== 'log-quota') {
      const wire = path.join(dir, 'agents', 'main', 'wire.jsonl');
      fs.mkdirSync(path.dirname(wire), { recursive: true });
      const exhausted = { code: 'provider.api_error', name: 'APIProviderQuotaExhaustedError', message: secret,
        details: { statusCode: 429, api_key: 'fake-secret' }, retryable: false };
      const rate = { code: 'provider.api_error', name: 'APIProviderRateLimitError', details: { statusCode: 429 }, retryable: true };
      const ended = { type: 'turn.ended', reason: 'failed', error: scenario === 'wire-rate' ? rate : exhausted };
      const events = scenario === 'wire-old-quota' ? [ended, { type: 'turn.begin' }, { ...ended, error: rate }] : [ended];
      fs.writeFileSync(wire, events.map(event => JSON.stringify(event)).join('\n') + '\n');
    }
    emit({ role: 'meta', type: 'system.version', version: '2.7.2' });
    process.stderr.write('Prompt turn ended with reason: failed\n' + (scenario === 'wire-quota' ? 'See log: ' + log + '\n' : ''));
    process.exitCode = 1;
    return;
  }
  // Обычный сбой без признаков квоты и код 1 — должен остаться failed с «код 1».
  if (scenario === 'fail-code') { process.stderr.write('error: failed to run prompt: internal error\n'); process.exitCode = 1; return; }
  // team-v61 (п.1): слово «quota» в ТЕКСТЕ ОТВЕТА (parsed.text) при обычном сбое не делает квоту — должно остаться failed.
  if (scenario === 'text-quota') { emit({ role: 'meta', type: 'system.version', version: '2.7.2' }); emit({ role: 'assistant', content: 'The quota column stores a number; rate limit of the table is irrelevant.' }); process.stderr.write('error: failed to run prompt: internal error\n'); process.exitCode = 1; return; }
  if (scenario === 'wait' || scenario === 'child' || scenario === 'late') {
    if (scenario === 'child') {
      const child = require('child_process').spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { windowsHide: true, stdio: 'ignore' });
      fs.writeFileSync(path.join(process.env.TEMP, 'child.json'), JSON.stringify({ pid: child.pid, ppid: process.pid }));
    }
    emit({ role: 'meta', type: 'system.version', version: '2.7.2' });
    if (scenario === 'late') emit({ role: 'assistant', content: 'НЕ ПРИНЯТО: 1 блокирующих' });
    setInterval(() => {}, 1000); return;
  }
  if (scenario === 'change') {
    const m = JSON.parse(/Карта оригинал → копия:\n(\[[\s\S]*\])\s*$/.exec(input)[1]); fs.writeFileSync(path.join(m[0].copy, 'data.txt'), 'подмена');
  }
  if (scenario === 'refuse' || scenario === 'exit') {
    emit({ role: 'meta', type: 'system.version', version: '2.7.2' }); emit({ role: 'assistant', content: 'ПРИНЯТО' });
    emit({ role: 'assistant', content: 'НЕ ПРИНЯТО: 1 блокирующих' }); if (scenario === 'exit') process.exitCode = 9; return;
  }
  // team-v56 А1: писатель правит оригиналы по карте абсолютных путей. Запись/запуск программы — только если профиль их
  // разрешил (tool_calls сохраняются как доказательство). write-quota: частичная запись и ошибка/квота уже запущенного писателя.
  if (scenario === 'write' || scenario === 'program' || ['write-quota', 'write-fail'].includes(scenario)) {
    const targets = JSON.parse(/Целевые пути \(абсолютные\):\n(\[[\s\S]*\])\s*$/.exec(input)[1]);
    emit({ role: 'meta', type: 'system.version', version: '2.7.2' });
    // team-v56 А2: подсказка продолжения — структурированный session_id (+ неисполняемая строка command/content).
    emit({ role: 'meta', type: 'session.resume_hint', session_id: 'session_fixture', command: 'kimi -r session_fixture', content: 'To resume: kimi -r session_fixture' });
    // Продолжение (--session) не получает профиль/agent-file: право записи помнит сам сеанс, поэтому пишем и без tools,
    // но в отдельный файл — так тест видит, что исполнился именно продолженный сеанс.
    const isCont = argv.includes('--session');
    if (tools.includes('Write') || isCont) { emit({ role: 'assistant', tool_calls: [{ type: 'function', function: { name: 'Write' } }] }); fs.writeFileSync(path.join(targets[0], isCont ? 'kimi-continued.txt' : 'kimi-wrote.txt'), isCont ? 'KIMI_CONTINUED_V56' : 'KIMI_WROTE_V56'); }
    if (scenario === 'program' && tools.includes('Bash')) { emit({ role: 'assistant', tool_calls: [{ type: 'function', function: { name: 'Bash' } }] }); fs.writeFileSync(path.join(targets[0], 'kimi-program.txt'), 'KIMI_PROGRAM_V56'); }
    if (['write-quota', 'write-fail'].includes(scenario)) { emit({ role: 'assistant', content: 'Частично выполнено' }); process.stderr.write(scenario === 'write-quota' ? 'error: quota exceeded\n' : 'error: unfinished write\n'); process.exitCode = 1; return; }
    emit({ role: 'assistant', content: 'ПРИНЯТО: запись выполнена' }); return;
  }
  // team-v56 А3: исходящее поручение через проектный MCP. Если конфиг и доверие есть (совет/текст), имитируем вызов
  // codex_send: создаём дочернюю карточку codex с parentJob из служебной среды MCP (ровно семь полей jobEnv). Для роли
  // «проверка» конфига и доверия нет — делегирование недоступно (CODEX_SEND_UNAVAILABLE).
  if (scenario === 'round') {
    const entry = servers.deepseek;
    const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
    const client = new Client({ name: 'kimi-test', version: '2.7.2' });
    const times = [];
    const call = async (name, args) => {
      assert(visible('deepseek', name));
      emit({ role: 'assistant', tool_calls: [{ id: name, function: { name: 'mcp__deepseek__' + name, arguments: JSON.stringify(args) } }] });
      // Проверяем каждый вызов с пределом CLI по умолчанию, включая повторы и result.
      const start = Date.now();
      const reply = await callMcp(client, {}, name, args);
      const ms = Date.now() - start;
      times.push({ name, ms });
      assert(ms < 60000, name + ': ' + ms + ' мс');
      emit({ role: 'tool', tool_call_id: name, content: text(reply) });
      return reply;
    };
    emit({ role: 'meta', type: 'system.version', version: '2.7.2' });
    try {
      await client.connect(new StdioClientTransport(entry), { timeout: entry.startupTimeoutMs });
      const args = { role: 'совет', task: 'Короткий ответ', reroute: false };
      const start = Date.now(), sent = await call('deepseek_send', args), elapsed = Date.now() - start;
      assert(!sent.isError && elapsed < 60000, text(sent));
      assert.match(text(sent), /В ОЧЕРЕДИ/);
      const id = /Номер поручения: ([a-f0-9-]+)/.exec(text(sent))[1];
      const request_id = /ID запроса .*?: (kimi-[a-f0-9]+)/.exec(text(sent))[1];
      // До ответа send основной сервер в этой пробе ещё не запущен.
      fs.writeFileSync(path.join(process.env.TEMP, 'queued.json'), JSON.stringify({ id, elapsed }));
      for (const retry of [args, { ...args, request_id }]) {
        const same = await call('deepseek_send', retry);
        assert(!same.isError && text(same).includes(id), text(same));
      }
      const conflict = await call('deepseek_send', { ...args, request_id, task: 'Другой вопрос' });
      assert(conflict.isError && text(conflict).includes('REQUEST_ID_CONFLICT'), text(conflict));
      const result = await call('deepseek_result', { id, wait_sec: 30 });
      assert.match(text(result), /ОТВЕТ ПОЛУЧЕН/);
      assert.match(text(result), /ОК/);
      const again = await call('deepseek_send', { reroute: false, task: args.task, role: args.role });
      assert(!again.isError && text(again).includes('возвращено прежнее поручение ' + id +
        ' (те же аргументы в том же поручении)'), text(again));
      fs.writeFileSync(path.join(process.env.TEMP, 'times.json'), JSON.stringify(times));
      emit({ role: 'assistant', content: 'ОК ' + id });
    } finally { await client.close(); }
    return;
  }
  if (scenario === 'delegate') {
    emit({ role: 'meta', type: 'system.version', version: '2.7.2' });
    const mcpFile = path.join(process.cwd(), '.kimi-code', 'mcp.json'), trust = process.env.KIMI_CODE_TRUST_WORKSPACE;
    if (visible('codex', 'codex_send') && visible('codex', 'codex_result')) {
      const cfg = JSON.parse(fs.readFileSync(mcpFile, 'utf8')), codex = cfg.mcpServers.codex, parent = codex.env.MOST_JOB_ID;
      const childDir = path.join(codex.env.MOST_STATE_DIR, 'codex-jobs'); fs.mkdirSync(childDir, { recursive: true });
      const childId = 'kimi-child-' + parent.slice(0, 8);
      fs.writeFileSync(path.join(childDir, childId + '.json'), JSON.stringify({ id: childId, status: 'done', parentJob: parent, from: 'kimi', mcpEnv: codex.env, finishedAt: new Date().toISOString(), exitCode: 0, resultFile: 'r' }));
      emit({ role: 'assistant', tool_calls: [{ type: 'function', id: 'tc_send', function: { name: 'mcp__codex__codex_send' } }] });
      emit({ role: 'tool', tool_call_id: 'tc_send', content: 'codex: поручение ' + childId + ' принято' });
      // team-v56 Л2 (круг 5, М1): модель-родитель запрашивает результат потомка (*_result). Сам по себе этот ответ в потоке
      // БОЛЬШЕ не является следом получения — доказуемую отметку выдачи пишет сервер-получатель в карточку потомка
      // (здесь подставной codex-сервер не запускается, поэтому отметки нет; её запись проверяется в kimi-server).
      emit({ role: 'assistant', tool_calls: [{ type: 'function', id: 'tc_res', function: { name: 'mcp__codex__codex_result', arguments: JSON.stringify({ id: childId }) } }] });
      emit({ role: 'tool', tool_call_id: 'tc_res', content: 'codex ' + childId + ': done\nрезультат потомка получен' });
      emit({ role: 'assistant', content: 'ПРИНЯТО: поручение Codex отправлено и результат получен через MCP' });
    } else emit({ role: 'assistant', content: 'CODEX_SEND_UNAVAILABLE: нет проектного MCP/доверия для делегирования' });
    return;
  }
  // team-v56 А2: чтение с сохранением session.resume_hint для продолжения читателя (--session), без записи.
  if (scenario === 'read-session') {
    emit({ role: 'meta', type: 'system.version', version: '2.7.2' });
    emit({ role: 'meta', type: 'session.resume_hint', session_id: 'read_fixture', command: 'kimi -r read_fixture' });
    emit({ role: 'assistant', content: argv.includes('--session') ? 'ПРОДОЛЖЕНО: чтение продолжено' : 'ПРИНЯТО: материал прочитан' });
    return;
  }
  const bytes = Buffer.from(fs.readFileSync(path.join(__dirname, 'fixtures/kimi/success.ndjson'), 'utf8').replace('2.5.3', '2.7.2'));
  for (let i = 0; i < bytes.length; i += 7) process.stdout.write(bytes.subarray(i, i + 7));
}
// Подмены только тестового сервера: реальные MCP, замки и дочерние процессы остаются.
if (require.main === module && process.argv[2] === '--server') {
  const cp = require('child_process'), spawn = cp.spawn, execFile = cp.execFile;
  const fault = process.env.MOST_FAKE_STOP_FAULT, trace = process.env.MOST_FAKE_STOP_TRACE;
  const event = (name, fields = {}) => { if (trace) fs.appendFileSync(trace, JSON.stringify({ name, ...fields }) + '\n'); };
  let writes = 0, injected = false, kills = 0, fallbackKills = 0;
  if (fault) {
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (typeof to === 'string' && path.basename(to) === 'card.json') {
        const card = JSON.parse(fs.readFileSync(from, 'utf8'));
        // team-v56 А2/Б0: оборванный commit перехода вершины — бросаем на записи карточки-источника decision=continued.
        if (fault === 'continue-commit' && card.decision === 'continued' && !injected) { injected = true; event('continue-commit', { id: card.id }); throw Object.assign(Error('test continue commit fault'), { code: 'EIO' }); }
        if (card.cancellingAt) {
          writes++;
          if (!injected && (fault === 'card-1' && writes === 1 || fault === 'card-2' && writes === 2 || fault === 'retry' && card.status === 'stop_unconfirmed')) {
            injected = true; event('write-failed', { id: card.id, status: card.status, writes });
            throw Object.assign(Error('test stop card write'), { code: 'EIO' });
          }
        }
      }
      return rename(from, to);
    };
    cp.execFile = (file, args, options, callback) => {
      if (file === 'taskkill.exe') {
        event('taskkill', { attempt: ++kills, pid: Number(args[1]) });
        if (fault === 'retry' && kills === 1) { process.nextTick(() => callback(Error('test first taskkill failure'))); return {}; }
      }
      return execFile(file, args, options, callback);
    };
  }
  cp.spawn = (file, args, options) => {
    if (args?.[0] !== __filename) return spawn(file, args, options);
    // team-v56 А1: сервер очищает среду CLI (cliEnv). Возвращаем в подставной CLI только тестовые переключатели MOST_FAKE_*
    // (управление сценарием), не настоящие MOST_*/секреты — их отсутствие проверяет тест очищенной среды.
    options = { ...options, env: { ...options.env, ...Object.fromEntries(Object.entries(process.env).filter(([k]) => /^MOST_FAKE_/i.test(k))) } };
    const barrier = process.env.MOST_FAKE_SPAWN_BARRIER;
    if (barrier) {
      fs.writeFileSync(barrier, JSON.stringify({ id: path.basename(options.env.TEMP) }));
      const end = Date.now() + 30000;
      while (!fs.existsSync(barrier + '.release') && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    const child = spawn(file, args, options), kill = child.kill.bind(child);
    if (fault === 'retry') child.kill = (...args) => {
      event('fallback-kill', { attempt: ++fallbackKills });
      return fallbackKills === 1 ? false : kill(...args);
    };
    return child;
  };
  const cancelTrace = process.env.MOST_FAKE_CANCEL_LOCK_TRACE;
  if (cancelTrace) {
    const locks = require('../common/locks'), waitLock = locks.waitLock;
    locks.waitLock = async (kind, key, info, ms, state) => {
      if (kind !== 'kimi_job') return waitLock(kind, key, info, ms, state);
      const attempt = await locks.tryLock(kind, key, info, state);
      fs.writeFileSync(cancelTrace + '.attempt', JSON.stringify({ ok: attempt.ok, busy: attempt.busy }));
      const lock = attempt.ok ? attempt : await waitLock(kind, key, info, ms, state);
      if (lock.ok) fs.writeFileSync(cancelTrace + '.acquired', fs.readFileSync(path.join(process.env.MOST_STATE_DIR, 'kimi-jobs', key, 'card.json')));
      return lock;
    };
  }
}
if (require.main === module && process.argv[2] === '--server' && process.env.MOST_FAKE_PREPARE_BARRIER) {
  // Синхронная подготовка блокирует один сервер; отмена/подмена приходит через другой MCP-процесс. Барьер — и для чтения
  // (prepare), и для писателя (prepareWrite): так проверяется «отказ до spawn остаётся failed».
  const material = require('../common/kimi-material');
  for (const fn of ['prepare', 'prepareWrite']) {
    const orig = material[fn];
    material[fn] = (job, bundle, profile) => {
      const result = orig(job, bundle, profile), barrier = process.env.MOST_FAKE_PREPARE_BARRIER;
      fs.writeFileSync(barrier, JSON.stringify({ id: job.id, write: !!job.write, ...result.fields }));
      const end = Date.now() + 30000;
      while (!fs.existsSync(barrier + '.release') && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      return result;
    };
  }
}
if (require.main === module) {
  if (process.argv[2] === '--server') require('../servers/kimi/index').start({ command: process.execPath, prefixArgs: [__filename], processTable: async () => {
    if (process.env.MOST_FAKE_INCOMPLETE_TREE === '1') return [];
    const root = process.env.MOST_KIMI_TEMP_ROOT, rows = [{ pid: process.pid, ppid: process.ppid }];
    if (fs.existsSync(root)) for (const id of fs.readdirSync(root)) { const file = path.join(root, id, 'child.json'); if (fs.existsSync(file)) { const p = JSON.parse(fs.readFileSync(file)); try { process.kill(p.pid, 0); rows.push(p); } catch {} } }
    return rows;
  } }).catch(e => { console.error(e); process.exit(1); });
  else fake().catch(e => { console.error(e); process.exit(1); });
}
module.exports = { setup, run, client, cards, wait, text, callMcp };
