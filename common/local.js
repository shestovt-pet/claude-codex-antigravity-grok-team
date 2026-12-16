'use strict';
const fs = require('fs'), path = require('path'), { randomUUID } = require('crypto');
const { spawn } = require('child_process');
const { stateDir } = require('./paths');
const access = require('./access'), locks = require('./locks'), members = require('./members');
const admission = require('./job-admission'), chain = require('./job-chain'), deadlines = require('./chain-deadline');
const attachments = require('./attachments'), prompt = require('./prompt-order'), models = require('./model-choice');
const restartHold = require('./restart-hold'), store = require('./team-store');
const { readCard, readJobCard, guarded } = require('./cards'), { atomic } = require('./team-git');
const { cancelWaiting, jobLock, writeCard } = require('./job-cancel'), scratch = require('./scratch-folder');
const { format } = require('./format');
const { sha256 } = require('./result-receipt');
const usage = require('./usage');

const NAME = 'qwen', TITLE = 'Qwen', ADAPTER = 'local-http';
const DEFAULT_ENSURE = ['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'E:\\local-llm\\ensure-server.ps1', '-TimeoutSec', '300'];
const DEFAULT_ACTIVITY = 'E:\\local-llm\\last-used.txt';
const DEFAULT_SERVER_INFO = 'E:\\local-llm\\server-info.json';
const DEFAULT_RESERVE_TOKENS = 4096;
const ENSURE_OUTPUT_LIMIT = 2000;
const dir = path.join(stateDir, members.adapters[ADAPTER].jobs);
const live = card => ['running', 'cancelling'].includes(card.status);
const pending = card => card.status === 'queued' || live(card);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function autoRefusal(cards) {
  if (cards.some(pending)) return 'Qwen занят';
  const file = members.receiver(NAME)?.adapter_params?.server_info_file || DEFAULT_SERVER_INFO;
  try {
    const info = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (typeof info?.mode === 'string' && info.mode.trim().toUpperCase() === 'CPU') {
      if (Number.isInteger(info.pid) && info.pid > 0) {
        try { process.kill(info.pid, 0); }
        catch (e) { if (e.code === 'ESRCH') return null; }
      }
      return 'Qwen работает на процессоре';
    }
  } catch (e) { if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e; }
  return null;
}

function config() {
  const params = members.receiver(NAME, members.all())?.adapter_params || {};
  const url = new URL(process.env.MOST_LOCAL_URL || params.base_url || 'http://127.0.0.1:8091/v1');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw Error('Некорректный адрес llama-server.');
  const timeout = params.timeout_ms ?? 900000;
  if (!Number.isInteger(timeout) || timeout <= 0 || timeout > 2147483647) throw Error('Некорректный таймаут llama-server.');
  const model = params.model ?? models.TABLE.qwen.simple.model;
  if (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model)) throw Error('Некорректное имя модели Qwen.');
  return { url, timeout, model, params };
}

function reasoningEffort(level) { return level === 'strong' ? 'high' : 'low'; }
function modelLine(model, effort) { return 'модель и уровень: ' + model + ', рассуждение ' + effort; }

function ensureSettings(params) {
  const override = process.env.MOST_LOCAL_ENSURE;
  const command = params.ensure_command === null ? null :
    override === undefined ? params.ensure_command ?? DEFAULT_ENSURE : JSON.parse(override);
  if (command === null) return null;
  if (!Array.isArray(command) || !command.length || !command.every(value => typeof value === 'string') || !command[0].trim())
    throw Error('ensure_command должен содержать исполняемый файл и аргументы.');
  const timeout = params.ensure_timeout_ms ?? 330000;
  if (!Number.isInteger(timeout) || timeout <= 0 || timeout > 2147483647)
    throw Error('Некорректный таймаут запуска локальной модели.');
  return { command, timeout };
}

async function ensureModel(params, signal) {
  try {
    const settings = ensureSettings(params);
    if (!settings) return;
    const { command: [file, ...args], timeout } = settings;
    const timer = AbortSignal.timeout(timeout);
    signal.throwIfAborted();
    const child = spawn(file, args, { windowsHide: true, shell: false, signal: AbortSignal.any([signal, timer]),
      stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', failure;
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk.slice(0, ENSURE_OUTPUT_LIMIT - stdout.length); });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk.slice(0, ENSURE_OUTPUT_LIMIT - stderr.length); });
    child.once('error', error => { failure = error; });
    // close подтверждает завершение процесса и даёт дочитать диагностику.
    const [code, stoppedBy] = await new Promise(resolve => child.once('close', (code, stoppedBy) => resolve([code, stoppedBy])));
    signal.throwIfAborted();
    if (timer.aborted) {
      const reason = 'истёк таймаут запуска (' + timeout + ' мс)';
      throw Error(stderr.trim() ? reason + ' — ' + stderr.trim() : reason);
    }
    if (failure || code !== 0) throw Error(stderr.trim() || failure?.message || (stoppedBy ? 'сигнал ' + stoppedBy : 'код выхода ' + code));
    return stdout.trim().split(/\r?\n/, 1)[0].trim();
  } catch (e) {
    signal.throwIfAborted();
    throw Object.assign(Error('локальная модель не поднялась: ' + e.message.slice(0, ENSURE_OUTPUT_LIMIT)), { routeKind: 'qwen_down' });
  }
}

function markActivity(file, trace) {
  try {
    const fd = fs.openSync(file, 'a');
    try {
      if (!fs.fstatSync(fd).isFile()) throw Error('путь отметки не является файлом');
      const now = new Date();
      fs.futimesSync(fd, now, now);
    } finally { fs.closeSync(fd); }
  } catch (e) {
    trace.activityWarning = 'Предупреждение: не удалось обновить отметку активности Qwen (' + (e.code || e.message) + ').';
  }
}

async function serverJson(url, signal, body) {
  const options = body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  };
  const response = await fetch(url, { ...options, redirect: 'error', signal });
  if (!response.ok) {
    await response.body?.cancel();
    throw Error('HTTP ' + response.status);
  }
  return response.json();
}

async function checkWindow(url, content, signal, params, timeout, trace, requireFit) {
  const base = new URL(url);
  base.pathname = base.pathname.replace(/\/+$/, '').replace(/\/v1$/, '') + '/';
  const endpoint = name => new URL(name, base);
  const requestSignal = () => AbortSignal.any([signal, AbortSignal.timeout(Math.min(timeout, 10000))]);
  const validWindow = size => Number.isSafeInteger(size) && size > 0;
  const warnings = [];
  let info;
  try { info = JSON.parse(fs.readFileSync(params.server_info_file ?? DEFAULT_SERVER_INFO, 'utf8').replace(/^\uFEFF/, '')); }
  catch {}
  if (!trace.serverMode && typeof info?.mode === 'string') trace.serverMode = info.mode.trim();
  let window = info?.n_ctx_slot;
  if (!validWindow(window)) {
    try {
      const props = await serverJson(endpoint('props'), requestSignal());
      const slot = props?.default_generation_settings?.n_ctx;
      window = validWindow(slot) ? slot : props?.n_ctx;
      if (!validWindow(window)) throw Error('размер окна не указан');
    } catch (e) {
      signal.throwIfAborted();
      warnings.push('не удалось узнать размер окна Qwen (' + e.message + ')');
    }
  }
  let tokens;
  try {
    const data = await serverJson(endpoint('tokenize'), requestSignal(), { content });
    if (!Array.isArray(data?.tokens)) throw Error('нет списка токенов');
    tokens = data.tokens.length;
  } catch (e) {
    signal.throwIfAborted();
    warnings.push('не удалось сосчитать токены Qwen через /tokenize (' + e.message + ')');
  }
  if (warnings.length) trace.windowWarning = 'Предупреждение: ' + warnings.join('. ') + '.';
  if (requireFit && (!validWindow(window) || tokens === undefined))
    throw Object.assign(Error('Не удалось подтвердить, что материал помещается в окно Qwen.'), { routeKind: 'qwen_window' });
  if (validWindow(window) && tokens !== undefined && tokens + (params.reserve_tokens ?? DEFAULT_RESERVE_TOKENS) > window) {
    const reader = require('./reroute').nextReader();
    throw Object.assign(Error('материал ' + tokens + ' токенов больше окна ' + window +
      ': разделите на части' + (reader ? ' или передайте ' + reader : '')), { routeKind: 'qwen_window' });
  }
}

function measure(data, message, trace) {
  const cachedUsage = data?.usage?.prompt_tokens_details?.cached_tokens;
  const cached = Number.isFinite(cachedUsage) ? cachedUsage : data?.timings?.cache_n;
  trace.tokens = usage.genericTokens({
    prompt_tokens: data?.usage?.prompt_tokens, completion_tokens: data?.usage?.completion_tokens,
    tokens_cached: cached,
  }) || (Number.isFinite(cached) ? { tokens_cached: cached } : null);
  const timings = Object.fromEntries(['prompt_ms', 'predicted_ms', 'prompt_per_second', 'predicted_per_second']
    .filter(key => Number.isFinite(data?.timings?.[key])).map(key => [key, data.timings[key]]));
  if (Object.keys(timings).length) trace.timings = timings;
  if (typeof message?.reasoning_content === 'string') trace.reasoningChars = message.reasoning_content.length;
}

async function complete(job, signal, check, trace) {
  const { url, timeout, params } = config();
  if (params.reserve_tokens != null && (!Number.isSafeInteger(params.reserve_tokens) || params.reserve_tokens < 0))
    throw Error('reserve_tokens должен быть целым неотрицательным числом.');
  // У HTTP-модели нет доступа к файлам. Даже длинный материал передаётся текстом.
  const material = job.textFile ? fs.readFileSync(job.textFile, 'utf8') : null;
  const content = prompt.build(job, { limit: Infinity, readFile: file => file === job.textFile ? material : fs.readFileSync(file, 'utf8') });
  trace.stopBasis = 'подготовка локальной модели завершена на стороне моста';
  const ensureLine = await ensureModel(params, signal);
  if (ensureLine) {
    trace.serverMode = /(?:^|\s)mode=([^\s]+)/.exec(ensureLine)?.[1];
    await mutate(job.id, card => {
      if (!live(card)) return false;
      card.ensureLine = ensureLine;
      if (trace.serverMode) card.server_mode = trace.serverMode;
    });
  }
  check();
  signal.throwIfAborted();
  const activityFile = params.activity_file ?? DEFAULT_ACTIVITY;
  markActivity(activityFile, trace);
  try {
    await checkWindow(url, content, signal, params, timeout, trace, job.routeReplacement);
    check();
    signal.throwIfAborted();
  } finally { markActivity(activityFile, trace); }
  url.pathname = url.pathname.replace(/\/+$/, '') + '/chat/completions';
  const timer = AbortSignal.timeout(timeout);
  const requestSignal = AbortSignal.any([signal, timer]);
  trace.stopBasis = 'HTTP-запрос завершён на стороне моста';
  try {
    let response;
    try {
      response = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error', signal: requestSignal,
        body: JSON.stringify({ model: job.model, messages: [{ role: 'user', content }],
          stream: false, temperature: 1.0, top_p: 0.95, top_k: 20, reasoning_effort: reasoningEffort(job.level),
          ...(job.schema === undefined ? {} : {
            response_format: { type: 'json_schema', json_schema: { name: 'result', schema: job.schema } },
          }) }),
      });
    } catch (e) {
      if (requestSignal.aborted) throw e;
      throw Object.assign(Error(url.host + ' не отвечает: llama-server не запущен?'), { routeKind: 'qwen_down' });
    }
    if (!response.ok) {
      const details = await response.json().catch(() => null);
      const error = Error('llama-server вернул HTTP ' + response.status + '.');
      error.routeFailure = require('./route-failure').provider({
        statusCode: response.status, code: details?.error?.code, message: details?.error?.message,
      });
      throw error;
    }
    let data;
    try { data = await response.json(); }
    catch (e) {
      if (requestSignal.aborted) throw e;
      throw Error('Не удалось прочитать ответ llama-server.');
    }
    const message = data?.choices?.[0]?.message;
    measure(data, message, trace);
    const text = message?.content;
    if (job.schema !== undefined) {
      if (typeof text !== 'string') throw Error('ответ не по схеме: ожидался JSON.');
      try { JSON.parse(text); }
      catch { throw Error('ответ не по схеме: не удалось разобрать JSON.'); }
    }
    if (typeof text !== 'string' || !text.trim()) throw Error('llama-server вернул пустой ответ.');
    trace.responseModel = data.model;
    return text;
  } catch (e) {
    if (timer.aborted && !signal.aborted) throw Error('Истёк таймаут ответа llama-server (' + timeout + ' мс).');
    throw e;
  } finally { markActivity(activityFile, trace); }
}

function cardFile(id) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw Error('Некорректный номер поручения.');
  return path.join(dir, id, 'card.json');
}
function load(id, retryMissingBundle = false) {
  const card = (retryMissingBundle ? readJobCard : readCard)(cardFile(id));
  if (card.resultFile) card.resultFile = store.resultPath(card, dir);
  return card;
}
function save(card) { require('./reroute').tag(card); writeCard(cardFile(card.id), card); }
function list() {
  return members.receiver(NAME, members.all()) ? store.list(NAME, false).jobs : [];
}
async function mutate(id, update) {
  const lock = await locks.waitLock(jobLock(ADAPTER), id, { jobId: id }, 8000);
  if (!lock.ok) throw Error('Карточка Qwen занята.');
  try {
    const card = load(id), before = { ...card };
    if ((await update(card)) !== false) {
      save(card);
      require('./notify').transition(TITLE, before, card);
    }
    return card;
  } finally { await lock.release(); }
}
function finish(card, status, error) {
  Object.assign(card, { status, error, finishedAt: new Date().toISOString(), launch: 'forbidden' });
}
function confirmCancellation(card, basis) {
  finish(card, 'cancelled', card.stopReason);
  card.stopConfirmed = { basis };
}
async function normalize(card) {
  if (access.guest() || !live(card) || await locks.ownerState(card.owner) !== 'dead') return card;
  return mutate(card.id, async current => {
    if (!live(current) || await locks.ownerState(current.owner) !== 'dead') return false;
    finish(current, 'lost', 'Сервер Qwen завершился. Остановка запроса не подтверждена.');
    current.stopUnconfirmed = true;
  });
}

function reply(card, body, next, error = false) {
  return { content: [{ type: 'text', text: format(TITLE, card, body, next) }], ...(error ? { isError: true } : {}) };
}
function measurementLine(card) {
  const tokens = card.tokens;
  const rows = [];
  if (tokens) rows.push('токены: вход ' + (tokens.tokens_in ?? '—') +
    (tokens.tokens_cached === undefined ? '' : ' (из кэша ' + tokens.tokens_cached + ')') + ', выход ' + (tokens.tokens_out ?? '—'));
  if (card.timings?.predicted_per_second !== undefined) rows.push('скорость генерации ' + card.timings.predicted_per_second + ' ток/с');
  if (card.server_mode) rows.push('режим сервера ' + card.server_mode);
  return rows.join('; ');
}
function view(card, offset = 0) {
  const body = [card.status === 'queued' ? access.queued : card.error, card.modelChoiceLine,
    card.schema === undefined ? null : 'вывод: по схеме', card.ensureLine, card.activityWarning, card.windowWarning, measurementLine(card)];
  if (card.status === 'done') {
    const text = fs.readFileSync(card.resultFile, 'utf8');
    body.push(text.slice(offset, offset + 24000));
    if (offset + 24000 < text.length)
      return reply(card, body.filter(Boolean).join('\n'), 'Вызовите qwen_result с id ' + card.id + ' и from_char ' + (offset + 24000) + '.');
  }
  return reply(card, body.filter(Boolean).join('\n'), pending(card) ? 'Запросите qwen_result с id ' + card.id + '.' : undefined);
}
function refusal(a) {
  if (a.write || a.full_access || a.fullAccess || a.continue_id !== undefined)
    throw Error('не поддерживается: qwen только читает');
  if (a.replaces || a.change) throw Error('Qwen не голосует и не занимает место проверяющего.');
  if (process.env.MOST_PROBE_ONLY === '1') throw Error('Проба Qwen принимает только проверку списка инструментов.');
  if (members.recipientPaused(NAME, a.fallbackWord)) throw Error('Qwen на паузе.');
}

async function send(a) {
  const { model } = config();
  if (a.model !== undefined && a.model !== model) throw Error('Qwen принимает только настроенную модель ' + model + '.');
  const data = attachments.read(a.files, {
    authorize: attachments.guestAuthorizer({ guest: access.guest() && !access.chatSession(), folder: a.folder }),
  });
  // В роли «проверка» вложение также может быть единственным материалом.
  if (data) a.anyRole = true;
  scratch.ensure(a);
  let published = false, admitted;
  try {
    if (!path.isAbsolute(a.folder || '') || !fs.statSync(a.folder).isDirectory()) throw Error('Нужна абсолютная существующая папка.');
    const folder = fs.realpathSync(a.folder);
    const support = require('./brief-support');
    const extra = support.text(support.support(folder, a.opora));
    if (extra) a.text = (a.text || '') + extra;
    await require('./stage-gate').prepareJob(a, NAME);
    const lineage = chain.fields(a), dl = deadlines.applyDeadline(lineage, access.client(), NAME);
    if (dl.error) throw Error(dl.error);
    const id = randomUUID();
    const job = {
      id, folder, task: a.task, schema: a.schema, role: a.role, model, requestedModel: model, modelConfirmed: false,
      level: a.level, modelChoiceLine: modelLine(model, reasoningEffort(a.level)),
      write: false, fullAccess: false, previous: null, voteEligible: false,
      work: a.work, workLabel: a.workLabel, workUnbound: a.workUnbound, stage: a.stage, stageId: a.stageId, stageTitle: a.stageTitle,
      scopeTask: a.scopeTask, gateOrder: a.gateOrder, ownerLabel: a.owner, owner: null, ...lineage,
      from: require('./job-identity').memberId(access.client()) || access.client(), fromChat: access.chatSession() ? access.client() : undefined,
      deadline: dl.deadline || undefined, status: 'queued', startedAt: new Date().toISOString(), rev: members.rev(),
      chars_in: a.task.length + (a.text?.length || 0) + (data?.chars || 0),
    };
    const values = Object.entries({
      folder: scratch.folderValue(a, folder), task: sha256(a.task), text: a.text === undefined ? undefined : sha256(a.text),
      files: data?.hash, role: a.role, level: a.level, model, work: a.work, workLabel: a.workLabel,
      stage: a.stage, owner: a.owner, parentJob: lineage.parentJob, opora: a.opora,
    });
    // Повтор поручения без схемы сохраняет отпечаток карточки предыдущей версии.
    if (a.schema !== undefined) values.push(['schema', sha256(JSON.stringify(a.schema))]);
    admitted = await admission.begin({ adapter: ADAPTER, access, requestId: a.request_id, values, newJobId: id });
    if (admitted.duplicate) {
      try { return view(load(admitted.jobId)); }
      catch (e) {
        if (e.code !== 'ENOENT') throw e;
        return reply({ id: admitted.jobId, status: 'queued', requestId: admitted.requestId }, 'Поручение уже принято к постановке.');
      }
    }
    job.admissionId = admitted.admissionId;
    job.requestId = admitted.requestId;
    job.provenance = require('./provenance').forJob(job, NAME);
    await restartHold.locked(stateDir, async () => {
      refusal(a);
      const bundle = path.dirname(cardFile(id));
      fs.mkdirSync(bundle, { recursive: true });
      attachments.attach(job, data, path.join(bundle, 'attachments.txt'));
      if (a.text !== undefined) {
        job.textFile = path.join(bundle, 'input.txt');
        fs.writeFileSync(job.textFile, a.text, 'utf8');
      }
      save(job);
      published = true;
      if (!admission.commit(stateDir, job.admissionId)) {
        await mutate(id, card => finish(card, 'failed', 'Постановка Qwen отозвана до запуска.'));
        throw Error('Постановка Qwen отозвана.');
      }
    });
    return view(job);
  } finally {
    if (!published) {
      scratch.discard(a);
      if (admitted && !admitted.duplicate) admission.releaseUnpublished(stateDir, admitted.admissionId);
    }
  }
}

async function result(a) {
  const end = Date.now() + a.wait_sec * 1000;
  let card = await normalize(load(a.id, true));
  while (pending(card) && Date.now() < end) {
    await sleep(100);
    card = await normalize(load(a.id, true));
  }
  const response = view(card, a.from_char);
  await require('./result-receipt').record({ mutate, id: a.id, snapshot: card, fromChar: a.from_char });
  return response;
}

function status() {
  const { url, model } = config();
  const rows = list().filter(j => pending(j) || j.stopUnconfirmed)
    .map(j => [j.id + ' · ' + j.status, modelLine(j.model, reasoningEffort(j.level)), require('./provenance').difference(j)].filter(Boolean).join('\n'));
  return reply({ status: 'done' }, ['Qwen · ' + url.origin + url.pathname + ' · ' + model + ' (настройка)',
    modelLine(model, reasoningEffort()), ...rows].join('\n'));
}

function worker(restartServer) {
  let closing = false, scan, active;

  async function execute(job) {
    const controller = new AbortController();
    active = { id: job.id, controller };
    const check = () => {
      const card = load(job.id);
      if (closing || card.status !== 'running' || deadlines.parentTerminal(card) || deadlines.deadlinePassed(card))
        controller.abort();
    };
    const watch = setInterval(guarded(check), 1000);
    const trace = {};
    let text, error;
    try {
      check();
      controller.signal.throwIfAborted();
      text = await complete(job, controller.signal, check, trace);
    } catch (e) { error = e; }
    finally { clearInterval(watch); }
    try {
      await mutate(job.id, card => {
        if (!live(card)) return false;
        if (trace.activityWarning) card.activityWarning = trace.activityWarning;
        if (trace.windowWarning) card.windowWarning = trace.windowWarning;
        if (trace.serverMode) card.server_mode = trace.serverMode;
        if (trace.tokens) card.tokens = trace.tokens;
        if (trace.timings) card.timings = trace.timings;
        if (trace.reasoningChars !== undefined) card.reasoning_chars = trace.reasoningChars;
        if (card.status === 'cancelling' || closing || controller.signal.aborted ||
            deadlines.deadlinePassed(card) || deadlines.parentTerminal(card)) {
          card.stopReason ||= closing ? 'Сервер Qwen завершает работу.' : 'Срок поручения или работа родителя закончились.';
          confirmCancellation(card, trace.stopBasis || 'запрос ещё не был отправлен');
        } else if (error) {
          const failure = require('./route-failure');
          failure.record(card, error.routeFailure || (error.routeKind &&
            failure.make(error.routeKind, error.routeKind === 'qwen_window' ? error.message : undefined)));
          finish(card, 'failed', error.message);
        } else {
          const file = store.resultPath(card, dir);
          try { atomic(file, text); }
          catch (e) { finish(card, 'failed', 'Не удалось сохранить ответ Qwen (' + (e.code || 'ошибка записи') + ').'); return; }
          require('./provenance').report(card, NAME, trace.responseModel, 'chat.completion.model');
          card.resultFile = file;
          card.resultSha256 = sha256(text);
          finish(card, 'done');
        }
        usage.finalize(card, { resultText: card.status === 'done' ? text : undefined });
      });
    } finally { active = null; }
  }

  async function claim() {
    const lock = await locks.tryLock('qwen_queue', 'all', {});
    if (!lock.ok) return;
    try {
      const jobs = list();
      // Занятость хранится в карточке, чтобы не держать замок очереди при запуске модели и запросе.
      for (const job of jobs.filter(live)) if (live(await normalize(job))) return;
      for (const job of jobs.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))) {
        if (closing) break;
        if (job.status !== 'queued' || members.recipientPaused(NAME, job.fallbackWord)) continue;
        let claimed = false;
        const card = await restartHold.locked(stateDir, () => mutate(job.id, c => {
          if (closing || c.status !== 'queued' || members.recipientPaused(NAME, c.fallbackWord)) return false;
          const rec = admission.read(stateDir, c.admissionId);
          const reason = !rec?.committed || rec.launch !== 'allowed' || rec.jobId !== c.id ? 'Постановка Qwen не подтверждена.' :
            chain.queuedRefusal(c, undefined, NAME);
          if (reason || deadlines.deadlinePassed(c) || deadlines.parentTerminal(c)) {
            finish(c, 'failed', reason || 'Родитель или срок не допускают запуск.');
            return;
          }
          if (!restartHold.admit(stateDir, restartServer).ok) return false;
          c.status = 'running';
          c.childStartedAt = new Date().toISOString();
          c.modelChoiceLine = modelLine(c.model, reasoningEffort(c.level));
          c.owner = locks.owner();
          claimed = true;
        }));
        if (claimed) return card;
      }
    } finally { await lock.release(); }
  }

  async function queue() {
    while (!closing) {
      const card = await claim();
      if (!card) return;
      await execute(card);
    }
  }

  return {
    tick() {
      if (!closing && !scan) scan = queue().finally(() => { scan = null; });
      return scan;
    },
    async cancel(id) {
      let card = await mutate(id, c => {
        if (cancelWaiting(c)) { confirmCancellation(c, 'запрос ещё не был отправлен'); return; }
        if (c.status !== 'running') return false;
        c.status = 'cancelling';
        c.stopReason = 'Запрошена отмена поручения Qwen.';
      });
      if (active?.id === id && card.status === 'cancelling') active.controller.abort();
      const end = Date.now() + 5000;
      while (card.status === 'cancelling' && Date.now() < end) {
        await sleep(100);
        card = await normalize(load(id));
      }
      return view(card);
    },
    async shutdown() {
      closing = true;
      if (restartServer) restartServer.closed = true;
      active?.controller.abort();
      await scan;
    },
  };
}

module.exports = { refusal, autoRefusal, send, result, status, worker, reply };
