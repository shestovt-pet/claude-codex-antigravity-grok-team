'use strict';
const provenance = require('../../common/provenance');

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const reroute = require('../../common/reroute');
const fs = require('fs'),
  path = require('path'),
  os = require('os'),
  { randomUUID } = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { stateDir, canon } = require('../../common/paths'),
  locks = require('../../common/locks');
const { format } = require('../../common/format');
const { readCard, readJobCard, logFailure, guarded } = require('../../common/cards');
const access = require('../../common/access');
const restartHold = require('../../common/restart-hold');
const writeLock = require('../../common/write-lock'),
  writeFolder = require('../../common/write-folder');
const profiles = require('../../common/dsh-profiles');
let restartServer;
// Вызывается только под job_start: обработчики могут загрузиться до стартового цикла.
function admitExecution() {
  restartServer ||= restartHold.server(stateDir, 'deepseek');
  restartHold.assertAdmitted(stateDir, restartServer);
}
const VERSION = require('../../package.json').version,
  dir = path.resolve(process.env.MOST_DEEPSEEK_JOBS_DIR || path.join(stateDir, 'deepseek-jobs'));
fs.mkdirSync(dir, { recursive: true });
const active = new Map(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let closing = false,
  scanning = false;

function adapterParams() {
  return require('../../common/members').all().find(m => m.id === 'deepseek')?.adapter_params || {};
}
function findDsh() {
  return require('../../common/dsh-probe').binary();
}
function findDshLegacy() {
  const p = adapterParams().path;
  if (p) return fs.existsSync(p) ? p : null;
  if (process.env.DSH_PATH) return fs.existsSync(process.env.DSH_PATH) ? process.env.DSH_PATH : null;
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', [process.platform === 'win32' ? 'dsh.cmd' : 'dsh'], { encoding: 'utf8', windowsHide: true });
    const first = out.trim().split(/\r?\n/)[0];
    if (first && fs.existsSync(first)) return first;
  } catch {}
  if (!process.env.LOCALAPPDATA) return null;
  const root = path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness');
  const candidate = path.join(root, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd');
  return fs.existsSync(candidate) ? candidate : null;
}
let cachedBinary = findDsh(), searchedAt = Date.now();
function currentBinary() {
  if (cachedBinary && fs.existsSync(cachedBinary)) return cachedBinary;
  if (cachedBinary || Date.now() - searchedAt >= 60000) { searchedAt = Date.now(); cachedBinary = findDsh(); }
  return cachedBinary;
}
// Фактическая версия dsh: повторная проба по обращению спустя более 60 с.
const dshVersion = require('../../common/version-cache')(() => {
  const bin = currentBinary();
  if (!bin) return null;
    const out = execFileSync(require('../../common/dsh-probe').command(bin), ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 8000, shell: require('../../common/dsh-probe').viaShell(bin) });
  return /(\d+\.\d+\.\d+[^\s]*)/.exec(out || '')?.[1] || null;
});
function file(id) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw Error('Некорректный номер поручения.');
  const bundle = path.join(dir, id, 'card.json');
  return fs.existsSync(bundle) ? bundle : path.join(dir, id + '.json');
}
function save(j) {
  reroute.tag(j);
  const p = file(j.id),
    tmp = p + '.' + randomUUID() + '.tmp';
  try {
    const fd = fs.openSync(tmp, 'wx');
    try { fs.writeFileSync(fd, JSON.stringify(j, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(tmp, p); break; }
      catch (e) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || attempt >= 8) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1));
      }
    }
  } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
}
function load(id, retryMissingBundle = false) {
  const source = file(id);
  const job = retryMissingBundle ? readJobCard(source, path.join(dir, id, 'card.json')) : readCard(source);
  if (job.resultFile) job.resultFile = require('../../common/team-store').resultPath(job, dir);
  return job;
}
function list() { return require('../../common/team-store').list('deepseek', false).jobs; }
async function mutate(id, fn) {
  const l = await locks.waitLock('deepseek_job', id, { jobId: id }, 8000);
  if (!l.ok) throw Error('Карточка занята.');
  try {
    const j = load(id);
    const before = { ...j };
    if ((await fn(j)) !== false) { save(j); require('../../common/notify').transition('DeepSeek', before, j); }
    return j;
  } finally { await l.release(); }
}
async function normalized(id, retryMissingBundle = false) {
  let j = load(id, retryMissingBundle);
  if (access.guest()) return j;
  if (['running', 'cancelling', 'stop_unconfirmed'].includes(j.status) && (await locks.ownerState(j.owner)) === 'dead')
    j = await mutate(id, async (c) => {
      if (!['running', 'cancelling', 'stop_unconfirmed'].includes(c.status) || (await locks.ownerState(c.owner)) !== 'dead') return false;
      c.status = c.write ? 'needs_decision' : 'lost';
      c.error = 'Владелец завершился. Проверьте частичный результат; остановка исполнителя не подтверждена.';
      c.stopUnconfirmed = { pid: c.childPid };
    });
  return j;
}
// Полный номер по полному номеру или однозначному префиксу: тот же источник, что у закрытия словом.
async function resolveId(id) {
  let j;
  try { j = load(id); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (j && j.id === id) return j.id;
  const found = list().filter(x => typeof x.id === 'string' && x.id.startsWith(id));
  if (found.length !== 1) throw Error(found.length ? 'Предыдущее поручение неоднозначно: ' + id : 'Предыдущее поручение не найдено: ' + id);
  return found[0].id;
}
function reply(j, body, next = 'Проверьте результат.', error = false) {
  return { content: [{ type: 'text', text: format('DeepSeek', j, body, next) }], ...(error ? { isError: true } : {}) };
}
// team-v56 И8 (ревью Gemini-А 3): повтор request_id без карточки на диске не рапортует молча 'queued'. Различаем
// recovery_required (с recoveryId), идущую постановку (владелец жив) и исчезнувшую постановку (владелец мёртв — явная ошибка).
async function duplicateReply(r, requestId) {
  const rec = r.record || {};
  if (rec.phase === 'recovery_required')
    return reply({ id: r.jobId, status: 'failed', requestId }, 'Повтор request_id ' + requestId + ': прежняя постановка требует восстановления (recovery_required' + (rec.recoveryId ? ' ' + rec.recoveryId : '') + '); карточка не создана.', 'Разберите незавершённую постановку.', true);
  if (rec.committed)
    return reply({ id: r.jobId, status: 'delivery_unclear', requestId }, 'Повтор request_id ' + requestId + ': поручение ' + r.jobId + ' постановлено, но карточка недоступна; доставка ответа неясна.', 'Запросите результат позже.', true);
  let owner = 'unknown'; try { owner = await locks.ownerState(rec.owner); } catch {}
  if (owner === 'alive' || owner === 'self')
    return reply({ id: r.jobId, status: 'queued', requestId }, 'Повтор request_id ' + requestId + ': постановка ещё идёт (владелец активен); повторите запрос позже.');
  return reply({ id: r.jobId, status: 'failed', requestId }, 'Повтор request_id ' + requestId + ': прежняя постановка оборвалась до публикации (владелец ' + owner + '); карточки нет. Повторите с новым request_id.', 'Повторите запрос.', true);
}
function view(j, offset = 0) {
  const ml = j.modelChoiceLine ? j.modelChoiceLine + '\n' : ''; // team-v59 ч4: строка выбора модели — в карточке и ответе
  let body = j.error || '';
  if (j.status === 'queued') body = access.queued;
  if (j.status === 'done' && (!j.resultFile || !fs.existsSync(j.resultFile)))
    throw Error('Файл подтверждённого результата недоступен.');
  if (j.resultFile && fs.existsSync(j.resultFile)) {
    const s = fs.readFileSync(j.resultFile, 'utf8');
    body += '\n' + s.slice(offset, offset + 24000);
    if (offset + 24000 < s.length)
      return reply(j, ml + body, 'Вызовите deepseek_result: id ' + j.id + ', from_char ' + (offset + 24000) + '.');
  }
  return reply(j, ml + body,
    j.status === 'needs_decision' ? 'Проверьте изменения и решите, продолжать ли.'
      : j.status === 'running' ? 'Запросите deepseek_result с id ' + j.id + '.' : 'Проверьте результат.');
}
function fullAccessAllowed(card) {
  if (!(card.fullAccess === true && card.write === true && ['текст', 'совет'].includes(card.role))) return false;
  // team-v48e Г4c: полный доступ доступен гостю/подпоручению/чату безусловно (тумблер MOST_GUEST_STRICT удалён); роль и
  // write=true остаются как намерение.
  return true;
}
function fullAccessFolderRefusal(folder) {
  // team-v48e Г4a: папочный запрет снят безусловно (тумблер MOST_PROTECT_BRIDGE удалён); проверка «абсолютная существующая папка» остаётся.
  if (!path.isAbsolute(folder) || !fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) return 'Нужна абсолютная существующая папка.';
  return null;
}
function chatFolderRefusal(folder) {
  const refusal = fullAccessFolderRefusal(folder);
  return refusal && refusal.replace('Полный доступ запрещён', 'Запись из чата DeepSeek запрещена');
}
function chatCardRefusal(card) {
  const chain = require('../../common/job-chain').queuedRefusal(card, undefined, 'deepseek');
  if (chain) return chain;
  if (!Object.hasOwn(card, 'fromChat')) return null;
  // team-v48e Г4a: чат вправе ставить полный доступ (папочная защита снята безусловно); согласованность источника fromChat/from — всегда.
  if (card.fromChat !== 'deepseek' || card.from !== 'deepseek')
    return 'Карточка чата DeepSeek отклонена: противоречивые поля fromChat или from.';
  return card.write ? chatFolderRefusal(card.folder) : null;
}
function fullAccessRefusal(a) {
  if (!a.full_access) return null;
  // team-v48e Г4c: полный доступ гостю открыт безусловно (серверная карточка проверяется fullAccessAllowed); тумблер MOST_GUEST_STRICT удалён.
  if (a.write !== true) return 'Полный доступ требует write=true.';
  if (!['текст', 'совет'].includes(a.role)) return 'Для полного доступа явно укажите роль «текст» или «совет»; проверка остаётся в песочнице.';
  return fullAccessFolderRefusal(a.folder);
}
async function execute(job, folderLock) {
  const execution = await locks.tryLock('deepseek_execution', job.id, { jobId: job.id });
  if (!execution.ok) {
    if (folderLock) await folderLock.release();
    throw Error('Поручение уже выполняется.');
  }
  let writesBefore = null, formatBefore = null, formatResult = null;
  const textFormat = require('../../common/text-format');
  const formatDir = path.join(path.dirname(file(job.id)), job.id, 'format-before');
  function clearFormat() {
    try { textFormat.cleanup({ dir: formatDir }); }
    catch (e) { formatResult = { ...(formatResult || {}), formatCheck: 'неполная: ошибка уборки снимка: ' + e.message }; }
  }
  let child, buffer = '', errors = '', completed = false, finalText = null, done = false, timer, poll;
  function line(s) {
    try {
      const e = JSON.parse(s);
      if (e.type === 'error' || e.type === 'turn.failed' || e.is_error)
        job.providerFailure = require('../../common/route-failure').provider(e.error || e) || job.providerFailure;
      if (e.type === 'session' && e.sessionId) { job.sessionId = e.sessionId; mutate(job.id, c => { c.sessionId = e.sessionId; }).catch(logFailure); }
      // cache-622 (М3): dsh отдаёт usage в событиях status/step_end (inputTokens без кэша, cacheReadTokens, cacheWriteTokens,
      // outputTokens; живая проба dsh 0.2.2-rc.5 23.11.2026) — суммируем по шагам хода. usage в final (если появится) главнее.
      // cache-622 (У2): разбор — общим genericTokens (понимает поля dsh и поля API prompt_cache_hit/miss_tokens).
      if (e.type === 'status' && e.phase === 'step_end' && e.usage) { const t = require('../../common/usage').genericTokens(e.usage); if (t) { job.stepTokens = require('../../common/usage').addTokens(job.stepTokens, t); job.tokens = job.stepTokens; } }
      if (e.type === 'final') { finalText = String(e.text ?? ''); completed = true; const t = require('../../common/usage').genericTokens(e.usage); if (t) job.tokens = t; }
      if (e.type === 'tool_call') provenance.observe(job, 'deepseek', { toolNames: [e.tool] });
    } catch {}
  }
  async function finish(code, error, launchError = false, signal) {
    if (done) return;
    done = true;
    clearTimeout(timer);
    clearInterval(poll);
    if (buffer.trim()) line(buffer);
    let writes = [];
    try {
      if (job.write) {
        const after = {};
        try { writes = require('../../common/fallback').folderChanges(job.folder, writesBefore, after); }
        catch (e) { writes = null; after.errors = [{ path: '.', code: e.code || e.message }]; }
        try {
          if (!formatResult) formatResult = textFormat.compare(job.folder, formatBefore, writesBefore, writes, { errors: after.errors || [] });
        } catch (e) { formatResult = { formatCheck: 'ошибка проверки: ' + e.message, formatSuspicions: [] }; }
        clearFormat();
      }
      await mutate(job.id, (c) => {
        if (c.routeId && c.stopConfirmed && ['failed', 'rerouted'].includes(c.status) && c.routeFailure) {
          c.lateResult = { at: new Date().toISOString(), exitCode: code, completed: !!completed };
          return;
        }
        const routeFailure = require('../../common/route-failure');
        if (!c.stopReason && (error || code !== 0 || !completed))
          routeFailure.record(c, launchError ? routeFailure.make('launch') : job.providerFailure || routeFailure.provider(error || errors) ||
            (routeFailure.execDead(code, signal) ? routeFailure.make('exec_dead') : null));
        if (job.write && formatResult) Object.assign(c, formatResult);
        if (!writes) { c.writes = null; c.writesUnknown = 'список записанных файлов не составлен'; }
        else if (c.writes !== null) {
          const byPath = new Map((Array.isArray(c.writes) ? c.writes : []).map(e => [e.path, e]));
          for (const e of writes) byPath.set(e.path, e);
          c.writes = [...byPath.values()];
        }
        c.sessionId = job.sessionId;
        // team-v35: модель и доказательство — маршрут поставщика DeepSeek (запрошенная модель), с честной пометкой.
        const ev = profiles.sessionEvidence(job.sessionId);
        // Журнал dsh подтверждает маршрут. Не смешивать с декларацией модели ответа.
        c.routeModel = ev?.model || null;
        c.modelEvidence = ev?.evidence || null;
        c.routeModelConfirmed = !!c.routeModel && c.routeModel === job.launchModel;
        c.reportedModel = null;
        c.modelConfirmed = false;
        c.provenance = provenance.forJob(job, 'deepseek');
        c.finishedAt = new Date().toISOString();
        c.exitCode = code;
        // team-v63 (п.6): объём ответа, секунды, токены (если CLI сообщил usage).
        try { require('../../common/usage').finalize(c, { resultText: finalText == null ? undefined : finalText }); } catch {}
        if (job.tokens) c.tokens = job.tokens;
        if (Number.isFinite(c.chars_out)) c.sessionCharsOut = (c.sessionCharsOut || 0) + c.chars_out;
        // team-v59 (Codex №1): поручение снято словом владельца на ходу — поздний результат карточку НЕ воскрешает: статус
        // остаётся снятым, done/needs_decision не выставляется, голосом не считается, замок записи не возвращается.
        if (require('../../common/live-jobs').closedByOwnerWord(c)) {
          if (finalText !== null) { c.lateResultFile = path.join(path.dirname(file(job.id)), job.id + '.late.result.txt'); fs.writeFileSync(c.lateResultFile, finalText); }
          c.lateResult = { at: c.finishedAt, exitCode: code, completed: !!completed }; c.voteEligible = false;
          return;
        }
        const deadlines = require('../../common/chain-deadline');
        if (c.status === 'running' && (deadlines.parentTerminal(c) || deadlines.deadlinePassed(c))) {
          c.status = 'cancelling'; c.stopReason = deadlines.parentTerminal(c) ? 'parent' : 'timeout';
        }
        if (c.status === 'cancelling' || c.status === 'stop_unconfirmed') {
          if (finalText !== null) {
            c.lateResultFile = path.join(path.dirname(file(job.id)), job.id + '.late.result.txt');
            fs.writeFileSync(c.lateResultFile, finalText);
          }
          c.status = c.stopReason === 'cancel' ? 'cancelled' : c.write ? 'needs_decision' : 'failed';
          c.error = c.stopReason === 'timeout' ? 'Истёк предел времени. Проверьте частичный результат.'
            : c.stopReason === 'shutdown' ? 'Сервер остановлен. Проверьте частичный результат.'
            : c.stopReason === 'parent' ? 'Родитель завершился; поручение остановлено.'
            : 'Выполнение остановлено. Уже внесённые изменения сохраняются.';
        } else if (!error && code === 0 && completed && finalText !== null) {
          const out = path.join(path.dirname(file(job.id)), job.id + '.attempt-' + (job.quotaAttempts || 0) + '.result.txt');
          fs.writeFileSync(out, finalText);
          c.resultFile = out;
          c.status = 'done';
          delete c.error;
        } else {
          c.status = c.write ? 'needs_decision' : 'failed';
          // team-v61 (п.13): исчерпание подписочной квоты DeepSeek — понятный прямой текст тем же общим модулем, что у Kimi,
          // ТОЛЬКО по диагностике провайдера (stderr/ошибка запуска), как в п.1 (текст ответа в распознавание не идёт).
          // Авто-продолжения у очереди DeepSeek нет — честно просим повторить (новое поручение).
          const q = require('../../common/quota');
          const diag = [errors, error].filter(Boolean).join('\n');
          // quota-622 (слово пользователя 23.11.2026): «на счёте нет денег» (dsh ACCOUNT_QUOTA / QUOTA, Insufficient Balance, 402).
          // Баланс сам не пополняется: повтор по таймеру бесполезен. Карточка — failed (писатель — needs_decision) с отметкой
          // quotaReason 'balance' + lastQuotaAt: по ней quota-mark даёт быстрый отказ новым поручениям, сценарий обходит/ставит на
          // паузу, team_status показывает «на счёте нет денег». Снятие — первый успешный ответ (force: true после пополнения).
          if (q.balanceExhausted(diag)) {
            const line = diag.split(/\r?\n/).find(l => q.balanceExhausted(l)) || '';
            const provider = q.providerLine(line);
            c.error = 'На счёте DeepSeek нет денег' + (provider ? ' (' + provider + ')' : '') + '. Пополните счёт и повторите с force: true или отдайте работу другой семье.';
            routeFailure.record(c, routeFailure.make('no_money'));
            c.quotaReason = 'balance'; c.retryKind = 'quota';
          } else if (q.quotaExhausted(diag)) {
            const provider = q.providerLine(errors || error);
            c.error = 'Лимит DeepSeek исчерпан (подписочная квота)' + (provider ? ' (' + provider + ')' : '') + '. Повторите позже или отдайте работу другой семье.';
            c.errorKind = 'quota';
          } else {
            c.error = 'DeepSeek не завершил поручение: ' + (error || errors || 'нет подтверждённого результата');
          }
        }
        if (!c.treeWarning) delete c.stopUnconfirmed;
      });
    } finally {
      active.delete(job.id);
      await execution.release();
      if (folderLock) await folderLock.release();
    }
  }
  const params = adapterParams();
  job.resultFile = path.join(path.dirname(file(job.id)), job.id + '.attempt-' + (job.quotaAttempts || 0) + '.result.txt');

  try {
    if (job.write) {
      try {
        const before = require('../../common/fallback').folderStateDetailed(job.folder);
        writesBefore = before.state;
        formatBefore = textFormat.snapshot(job.folder, writesBefore, { dir: formatDir, errors: before.errors });
      } catch (e) { formatResult = { formatCheck: 'ошибка снимка: ' + e.message, formatSuspicions: [] }; }
    }
    job.fullAccessApplied = false;
    const chatRefusal = chatCardRefusal(job);
    if (chatRefusal) throw Error(chatRefusal);
    // team-v46 п.5а: повторная проверка папки записи перед запуском.
    if (job.write) {
      const fref = writeFolder.refusal(job.folder, { client: job.from, guest: !!job.parentJob || job.from !== 'claude', fullAccess: fullAccessAllowed(job), owner: job.ownerLabel });
      if (fref) throw Error(fref);
    }
    if (fullAccessAllowed(job)) {
      const refusal = fullAccessFolderRefusal(job.folder);
      if (refusal) throw Error(refusal);
    }
  } catch (e) {
    clearFormat();
    try {
      await mutate(job.id, c => { c.status = 'failed'; c.error = e.message; c.fullAccessApplied = false; c.finishedAt = new Date().toISOString(); });
    } finally {
      await execution.release();
      if (folderLock) await folderLock.release();
    }
    return;
  }
  job.fullAccessApplied = fullAccessAllowed(job) && job.write;
  job.profile = profiles.profileName(job);
  job.launchModel ??= job.model ?? profiles.profileModel(job.profile, params);
  try {
    await mutate(job.id, (c) => { c.fullAccessApplied = job.fullAccessApplied; c.profile = job.profile; c.launchModel = job.launchModel; c.dshVersion = dshVersion(); c.resultFile = job.resultFile; });
    if (!process.env.MOST_DSH_NO_PROFILES) profiles.generate(params, undefined, bridgeParams());
    if (require('../../common/chain-deadline').deadlinePassed(job)) throw Error('Срок поручения истёк до запуска.');
    // team-v63 (Б.1): продолжение сеанса headless dsh — флаг `--session-id <id>` (dsh --profile headless --help: «adopt the
    // persisted Session with this id»). sessionId прошлого хода захвачен из потока (type:session) и сохранён в карточке;
    // при продолжении он перенесён в job.sessionId (send). Без него — обычный новый сеанс.
    const args = ['--profile', job.profile, '--json', ...(job.sessionId ? ['--session-id', job.sessionId] : []), '-']; // слово headless dsh считал задачей; «-» — задача из stdin (живые пробы 95ce3e03, 48edb61f, 406eb880)
    // team-v48e (ревью п.1): связку «фактическая папка записи ↔ замок» сверяем синхронно после последнего await,
    // непосредственно перед spawn (без await между сверкой и запуском), и запускаем с cwd = проверенный realpath.
    let cwd = job.folder;
    if (job.write) { folderLock = writeLock.reconcile(folderLock, job.folder, { jobId: job.id }); cwd = folderLock.owner.folder; }
    child = spawn(require('../../common/dsh-probe').command(currentBinary()), args, {
      cwd,
      env: { ...require('../../common/fallback').jobEnv(job.id), DSH_HOME: profiles.profilesDir(), [profiles.MODEL_ENV]: job.launchModel },
      windowsHide: true,
      detached: process.platform !== 'win32',
      // dsh — это .cmd на Windows; оболочка запускает его и передаёт stdin.
      shell: /\.(cmd|bat)$/i.test(currentBinary()),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    active.set(job.id, { child, job });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', guarded((d) => {
      buffer += d;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) { line(buffer.slice(0, i)); buffer = buffer.slice(i + 1); }
    }));
    child.stderr.on('data', guarded((d) => (errors = (errors + d).slice(-6000))));
    child.stdin.on('error', () => {});
    child.on('error', guarded((e) => finish(null, e.message, true)));
    child.on('close', guarded((code, signal) => finish(code, null, false, signal)));
    await mutate(job.id, (c) => { c.childPid = child.pid; c.childStartedAt = new Date().toISOString(); });
    if (done) return;
    // team-v48 «нет срока»: три случая остатка (см. codex/index.js). null → таймер не создаётся.
    const budget = require('../../common/chain-deadline').runtimeBudget(job, 'deepseek');
    if (Number.isFinite(budget) && budget > 0) timer = setTimeout(guarded(() => stop(job.id, 'timeout')), budget);
    else if (Number.isFinite(budget) && budget <= 0) stop(job.id, 'timeout').catch(logFailure);
    poll = setInterval(guarded(function pollJob() {
      const j = load(job.id);
      if (require('../../common/chain-deadline').parentTerminal(j)) stop(job.id, 'parent').catch(logFailure);
      else if (require('../../common/live-jobs').closedByOwnerWord(j)) killByWord(job.id); // снято словом владельца — штатный kill дерева
      else if (j.status === 'cancelling') stop(job.id, j.stopReason).catch(logFailure);
      else if (require('../../common/chain-deadline').deadlinePassed(j)) stop(job.id, 'timeout').catch(logFailure);
    }), 200);
    child.stdin.end(require('../../common/prompt-order').build(job)); // cache-622 М1: шапка → материал → вложения → задача
  } catch (e) {
    await finish(null, e.message, true);
  }
}
async function stop(id, reason = 'cancel') {
  const e = active.get(id);
  if (!e || e.stopping) return;
  e.stopping = true;
  let requested = false;
  try {
    await mutate(id, (c) => {
      if (!['running', 'cancelling', 'stop_unconfirmed'].includes(c.status)) return false;
      c.status = 'cancelling';
      c.cancellingAt ||= new Date().toISOString();
      c.stopReason = reason;
      requested = true;
    });
  } catch (error) { e.stopping = false; throw error; }
  if (!requested) { e.stopping = false; return; }
  try {
    if (process.platform === 'win32')
      execFileSync('taskkill.exe', ['/PID', String(e.child.pid), '/T', '/F'], { windowsHide: true, timeout: 10000, stdio: 'pipe' });
    else process.kill(-e.child.pid, 'SIGKILL');
  } catch (err) {
    await mutate(id, (c) => { c.treeWarning = 'Остановка дерева процессов не подтверждена: ' + err.message; c.stopUnconfirmed = { pid: e.child.pid }; });
    try { e.child.kill('SIGKILL'); } catch {}
  }
  setTimeout(guarded(() => { if (active.has(id)) mutate(id, (c) => { c.status = 'stop_unconfirmed'; c.stopUnconfirmed = { pid: e.child.pid }; }).catch(logFailure); }), 3000).unref();
}
// team-v59 (Codex №1): карточка уже снята словом владельца (статус терминален) — процесс останавливаем, статус не трогаем.
function killByWord(id) {
  const e = active.get(id);
  if (!e || e.stopping) return;
  e.stopping = true;
  try {
    if (process.platform === 'win32') execFileSync('taskkill.exe', ['/PID', String(e.child.pid), '/T', '/F'], { windowsHide: true, timeout: 10000, stdio: 'pipe' });
    else process.kill(-e.child.pid, 'SIGKILL');
  } catch { try { e.child.kill('SIGKILL'); } catch {} }
}
// team-v36: пути гостевых серверов моста для профилей поручений DeepSeek.
function bridgeParams() {
  return { release: path.resolve(__dirname, '..', '..'), root: require('../../common/paths').repoRoot, node: process.execPath };
}
function parentJob() { return require('../../common/job-identity').currentJob(); }
async function send(a) {
  access.guard('deepseek', 'deepseek_send', a);
  const refusal = fullAccessRefusal(a);
  if (refusal) throw Error(refusal);
  // cache-622 (Б2): голос по изменению связки — поле change, карточка team_change (те же требования, что у Codex).
  a.changeReview = require('../../common/change-review').resolve(a, stateDir, 'DeepSeek');
  // team-v48e Г4c: запись по поручению допускается гостю/подпоручению безусловно (тумблер MOST_GUEST_STRICT удалён);
  // серверная карточка проверяется отдельно, замок записи — всегда.
  const support = require('../../common/brief-support');
  const extra = support.text(support.support(a.folder, a.opora));
  if (extra) a.text = (a.text || '') + extra;
  if (!currentBinary() && !access.guest()) throw require('../../common/route-failure').error('launch', 'Исполнитель DeepSeek не найден. Укажите DSH_PATH.');
  if (closing) throw Error('Сервер останавливается.');
  // team-v63 (п.5): действующая отметка «лимит исчерпан» (меньше 10 минут, без позднего успеха) — не запускаем CLI; force — всегда.
  // team-v63 (п.19): продолжение (continue_id) при свежей отметке — тот же быстрый отказ (кроме force).
  if (a.force !== true && !access.guest()) {
    const qm = require('../../common/quota-mark').blocked(list());
    if (qm.blocked) {
      const failure = require('../../common/route-failure');
      return { ...reply({ status: 'waiting_quota' }, require('../../common/quota-mark').refusalText('DeepSeek', qm.at, qm.kind), qm.kind === 'balance' ? 'Пополните счёт и передайте force: true.' : 'Дождитесь сброса или передайте force: true.'),
        _meta: { routeFailure: failure.make(qm.kind === 'balance' ? 'no_money' : 'quota', undefined, qm.reset) } };
    }
  }
  // team-v63 (п.1/п.16): вложения читаются сейчас; гостю без полного доступа — только из его папки поручения.
  const _att = require('../../common/attachments');
  const attachData = _att.read(a.files, { authorize: _att.guestAuthorizer({ guest: access.guest() && !access.chatSession(), folder: a.folder, fullAccess: a.full_access === true }) });
  // team-v59 (часть 3 п.3в): роль «совет»/«текст» без записи и «проверка» text — папка необязательна (служебная пустая).
  require('../../common/scratch-folder').ensure(a);
  if (!path.isAbsolute(a.folder || '') || !fs.existsSync(a.folder) || !fs.statSync(a.folder).isDirectory())
    throw Error('Нужна абсолютная существующая папка.');
  if (a.work && !a.stage && a.role !== 'совет') throw Error('Для работы укажите этап.'); // team-v59 ч3: совет — этап не обязателен (незарегистрированная работа примется ярлыком)
  // team-v46 п.5а: общее правило папок для любой записи.
  if (a.write) {
    const fref = writeFolder.refusal(a.folder, { client: access.client(), guest: access.guest(), fullAccess: a.full_access === true, owner: a.owner });
    if (fref) throw Error(fref);
  }
  const folder = fs.realpathSync(a.folder),
    id = randomUUID();
  let prior = null, priorLock = null, folderLock = null, admId = null, requestId = null, published = false;
  try {
    // team-v56 Б0 (этап 2): устойчивая admission ВСЕГДА до захвата замка/публикации. request_id необязателен — при
    // отсутствии сервер выдаёт новый и показывает его в ответе; повтор того же ID возвращает тот же номер, иные параметры
    // того же ключа — REQUEST_ID_CONFLICT без карточки, замка и следов на диске.
    {
      const adm = require('../../common/job-admission');
      const txt = a.text === undefined ? undefined : require('crypto').createHash('sha256').update(a.text).digest('hex');
      const values = [['folder', require('../../common/scratch-folder').folderValue(a, folder)], ['task', a.task], ['text', txt], ['role', a.role], ['write', a.write === true],
        ['full_access', a.full_access === true], ['model', a.model], ['level', a.level], ['files', attachData?.hash], ['continue_id', a.continue_id], ['work', a.work], ['stage', a.stage], ['stageId', a.stageId], ['stageTitle', a.stageTitle], ['gateOrder', a.gateOrder],
        ['scopeTask', a.scopeTask], ['replaces', a.replaces], ['replacementEvidence', a.replacementEvidence], ['owner', a.owner],
        ['parentJob', require('../../common/job-chain').fields(a).parentJob], ['opora', a.opora]];
      if (a.changeReview) values.push(['change', a.changeReview]);
      const r = await adm.begin({ adapter: 'dsh-headless', access, requestId: a.request_id, values, newJobId: id });
      requestId = r.requestId;
      if (r.duplicate) { require('../../common/scratch-folder').discard(a); try { return view(load(r.jobId)); } catch {} return await duplicateReply(r, requestId); }
      admId = r.admissionId;
    }
    if (a.continue_id) {
      const full = await resolveId(a.continue_id);
      priorLock = await locks.tryLock('deepseek_queue', full, { jobId: id });
      if (!priorLock.ok) throw Error('Предыдущее поручение возобновляется.');
      prior = await normalized(full);
      if (prior.closedByWord) throw Error('Поручение закрыто словом пользователя; продолжение недоступно.');
      if (prior.archived || !['done', 'failed', 'needs_decision'].includes(prior.status) || prior.stopUnconfirmed)
        throw Error('Продолжение недоступно: нужно завершённое поручение с подтверждённой остановкой.');
      if (canon(prior.folder) !== canon(folder) || prior.write !== a.write) throw Error('Сохраните папку и режим записи предыдущего поручения.');
      // team-v63 (Б.1): для продолжения нужен сохранённый sessionId прошлого хода (его захватывает поток type:session).
      // Нет сеанса — честный отказ: без него dsh начал бы новый разговор без памяти.
      if (!prior.sessionId) throw Error('Продолжение недоступно: прошлое поручение не оставило сеанса dsh (нет sessionId).');
    }
    // team-v56 Б0 п.1: модель/профиль, медленная подготовка профиля проверки, stage/chain/срок — ДО захвата write-lock.
    const params = adapterParams();
    // Профиль назначается до ворот этапа: для проверки сохраняется most-review при любой модели.
    a.profile = profiles.profileName({ role: a.role, write: a.write, fullAccessApplied: fullAccessAllowed({ fullAccess: a.full_access === true, write: a.write, role: a.role, from: access.client() }) });
    const mc = require('../../common/model-choice');
    await require('../../common/stage-gate').prepareJob(a, 'deepseek');
    const dsChoice = mc.choose('deepseek', a);
    const inherited = prior?.launchModel ?? prior?.model;
    // Высокая проверка берёт модель из таблицы. Продолжение без явного выбора держит модель сеанса.
    a.model ??= dsChoice.byLevel ? dsChoice.model : inherited ?? (dsChoice.class === 'review_high' && dsChoice.model ? dsChoice.model : profiles.profileModel(a.profile, params));
    if (!/^[a-z0-9][a-z0-9._:/-]*$/i.test(a.model)) throw Error('Недопустимая модель DeepSeek.');
    const modelChoiceLine = mc.line('deepseek', { ...dsChoice, model: a.model }, dsChoice.named, a.model);
    if (!access.guest() && restartServer) restartHold.assertAdmitted(stateDir, restartServer, { early: true });
    if (a.role === 'проверка' && !access.guest() && !process.env.MOST_DSH_NO_PROFILES) await require('../../common/dsh-probe').ensure().catch(logFailure);
    const chainFields = require('../../common/job-chain').fields(a);
    const dl = require('../../common/chain-deadline').applyDeadline(chainFields, access.client(), 'deepseek');
    if (dl.error) throw Error(dl.error);
    // Захват замка — последний шаг перед публикацией: дальше только построение карточки, запись входа и save/commit.
    if (a.write) {
      folderLock = await writeLock.acquire(folder, { jobId: id });
      if (!folderLock.ok) throw Error(folderLock.needsDecision ? 'Нужно решение: остановка прежнего исполнителя не подтверждена; замок записи сохранён.' : 'В этой папке (или вложенной) уже идёт поручение с записью.');
    }
    const job = {
      id, folder, write: a.write, fullAccess: a.full_access === true, model: a.model, launchModel: a.model, modelChoiceLine, ...(a.changeReview ? { changeReview: a.changeReview } : {}),
      profile: a.profile,
      task: a.task,
      stage: a.stage, stageTitle: a.stageTitle, stageId: a.stageId, gateOrder: a.gateOrder, scopeTask: a.scopeTask, role: a.role, replaces: a.replaces, replacementEvidence: a.replacementEvidence,
      work: a.work,
      workLabel: a.workLabel, workUnbound: a.workUnbound, // team-v62: имя работы-ярлыка (нелатинская/незарегистрированная) сохраняется для сводки и *_result
      from: require('../../common/job-identity').memberId(access.client()) || access.client(),
      ...chainFields,
      ...(access.guest() && access.client() === 'deepseek' && !process.env.MOST_JOB_ID ? { fromChat: 'deepseek' } : {}),
      status: access.guest() ? 'queued' : 'running',
      startedAt: new Date().toISOString(),
      owner: access.guest() ? null : locks.owner(),
      ownerLabel: a.owner,
      previous: prior?.id || null,
      sessionId: prior?.sessionId || null, // team-v63 (Б.1): продолжение — тот же сеанс dsh (--session-id в execute)
      rev: require('../../common/members').rev(),
      dshVersion: dshVersion(),
      quotaAttempts: 0,
      ...(dl.deadline ? { deadline: dl.deadline } : {}),
    };
    if (a.text !== undefined) { job.textFile = path.join(dir, id + '.input.txt'); fs.writeFileSync(job.textFile, a.text); }
    // team-v63 (п.1/п.6/п.2): вложения, объём входа, номер хода в сеансе и накопленные знаки.
    const attachChars = require('../../common/attachments').attach(job, attachData, path.join(dir, id + '.attach.txt')).chars;
    job.chars_in = require('../../common/usage').charsIn(a, attachChars);
    if (prior) { job.sessionTurn = (prior.sessionTurn || 1) + 1; job.sessionCharsIn = (prior.sessionCharsIn || prior.chars_in || 0) + job.chars_in; job.sessionCharsOut = prior.sessionCharsOut || prior.chars_out || 0; }
    else { job.sessionTurn = 1; job.sessionCharsIn = job.chars_in; job.sessionCharsOut = 0; }
    job.requestId = requestId;
    job.provenance = provenance.forJob(job, 'deepseek');
    // team-v56 Б0 п.2/п.4: публикация карточки и commit admission — одной короткой секцией; published отмечает публикацию.
    if (access.guest()) save(job);
    else await restartHold.locked(stateDir, () => { admitExecution(); save(job); });
    published = true;
    // team-v56 И7 (ревью Codex 5): постановка отозвана (release_orphan) → commit вернёт null; карточку не запускаем.
    if (admId && !require('../../common/job-admission').commit(stateDir, admId, { instance: folderLock?.owner?.instance })) {
      try { await mutate(job.id, c => { c.status = 'cancelled'; c.error = 'Постановка отозвана (release_orphan) до запуска.'; }); } catch {}
      throw Error('Постановка отозвана (release_orphan); запуск отменён.');
    }
    if (access.guest()) return reply(job, access.queued);
    const lock = folderLock;
    folderLock = null;
    await execute(job, lock);
    return view(load(job.id));
  } finally {
    // team-v56 Б0 п.3: до публикации — узкий откат admission и точного замка по его instance (при неудаче снятия —
    // recovery_required с диагностическим ID). После публикации — no-op; опубликованный замок снимает обычный release.
    if (admId) try { require('../../common/job-admission').releaseUnpublished(stateDir, admId, { lock: folderLock?.ok ? { instance: folderLock.owner.instance, folder, jobId: id } : undefined, published }); } catch {}
    if (priorLock?.ok) await priorLock.release();
    if (folderLock?.ok && published) await folderLock.release();
  }
}
async function queue() {
  if (access.guest() || scanning || closing) return;
  scanning = true;
  try {
    if (!currentBinary()) await reroute.unavailableQueue(list(), mutate);
    if (!currentBinary()) return;
    await require('../../common/progress').longRunning('DeepSeek', list(), mutate);
    for (const j of list()) {
      if (['queued', 'waiting_quota'].includes(j.status) && require('../../common/chain-deadline').parentTerminal(j)) {
        await mutate(j.id, c => { if (!['queued', 'waiting_quota'].includes(c.status)) return false; c.status = 'cancelled'; c.stopReason = 'parent'; c.error = 'Родитель завершился; запуск отменён.'; c.finishedAt = new Date().toISOString(); });
        continue;
      }
      // team-v46 п.8: межпроцессная остановка идущих детей, чей родитель завершился досрочно.
      if (j.status === 'running' && j.parentJob && require('../../common/chain-deadline').parentTerminal(j)) {
        await mutate(j.id, c => { if (c.status !== 'running') return false; c.status = 'cancelling'; c.stopReason = 'parent'; });
        if (active.has(j.id)) await stop(j.id, 'parent');
        continue;
      }
      if (!['queued'].includes(j.status)) continue;
      let refusal;
      try { refusal = chatCardRefusal(j); } catch (e) { refusal = e.message; }
      if (refusal) {
        await mutate(j.id, c => { if (c.status !== 'queued') return false; c.status = 'failed'; c.error = refusal; c.fullAccessApplied = false; c.finishedAt = new Date().toISOString(); });
        continue;
      }
      // team-v46 п.5а: срок родителя истёк в очереди — отмена без запуска.
      if (require('../../common/chain-deadline').deadlinePassed(j)) {
        await mutate(j.id, c => { if (c.status !== 'queued') return false; c.status = 'cancelled'; c.error = 'Срок родителя истёк, пока поручение ждало очереди; запуск отменён.'; c.finishedAt = new Date().toISOString(); });
        continue;
      }
      // team-v48 Г5 (§13.B.5): получатель на паузе (реестр или слово) — карточка остаётся в очереди, не запускается и не падает.
      // team-v48e (ревью п.4): ручная пауза держит всегда; только слово не держит карточку дирижёра (fallbackWord), иначе первый успех не снял бы слово (К2).
      if (require('../../common/members').recipientPaused('deepseek', j.fallbackWord)) continue;
      const l = await locks.tryLock('deepseek_queue', j.id, { jobId: j.id });
      if (!l.ok) continue;
      let folderLock = null;
      try {
        if (j.write) {
          folderLock = await writeLock.acquire(j.folder, { jobId: j.id, routeId: j.routeId });
          if (!folderLock.ok) { folderLock = null; continue; }
          const fref = writeFolder.refusal(j.folder, { client: j.from, guest: j.from !== 'claude', fullAccess: fullAccessAllowed(j), owner: j.ownerLabel });
          if (fref) {
            await mutate(j.id, c => { if (c.status !== 'queued') return false; c.status = 'failed'; c.error = fref; c.fullAccessApplied = false; c.finishedAt = new Date().toISOString(); });
            continue;
          }
        }
        let claimed = false;
        const c = await restartHold.locked(stateDir, () => mutate(j.id, (c) => {
          if (c.status !== 'queued') return false;
          // team-v36 Р2: перепроверка карточки под замком перед первым запуском (родитель мог завершиться за время ожидания).
          let reason;
          try { reason = chatCardRefusal(c); } catch (e) { reason = e.message; }
          if (reason) { c.status = 'failed'; c.error = reason; c.fullAccessApplied = false; c.finishedAt = new Date().toISOString(); return; }
          // team-v48 Г5 (§13.B.5): повторная проверка паузы под замком — гонка «пауза между проверкой и переводом в running».
          if (require('../../common/members').recipientPaused('deepseek', c.fallbackWord)) return false;
          admitExecution();
          c.status = 'running';
          c.owner = locks.owner();
          delete c.finishedAt;
          claimed = true;
        }));
        if (claimed) { const lock = folderLock; folderLock = null; await execute(c, lock); }
      } catch (e) {
        if (e.code !== 'ENOENT' && !e.restartHold) throw e;
      } finally {
        if (folderLock) await folderLock.release();
        await l.release();
      }
    }
  } finally { scanning = false; }
}
const server = new McpServer({ name: 'deepseek', version: VERSION }, require('../../common/server-instructions').options('deepseek'));
function register(name, title, description, inputSchema, fn) {
  if (name === 'deepseek_send') inputSchema.reroute = z.boolean().optional();
  const run = reroute.declare('deepseek', name, inputSchema, async a => {
    try {
      // team-v62 (взгляд участников): обработчику нужно перенесённое состояние — дождёмся конца первичной миграции (с
      // пределом). initialize/tools/list сюда не попадают. По превышении — понятный текст с предложением повторить.
      const hold = await require('../../common/state-migration').awaitPrimary();
      if (hold) throw Error(hold);
      access.guard('deepseek', name, a);
      if (name === 'deepseek_send') {
        const refusal = fullAccessRefusal(a);
        if (refusal) throw Error(refusal);
      }
      return name === 'deepseek_send' ? await require('../../common/work-owner').withWork(a, () => fn(a)) : await fn(a);
    } catch (e) {
      let j = { id: a.id, status: 'failed' };
      try { if (a.id) j = { ...load(a.id), status: 'failed' }; } catch {}
      return require('../../common/route-failure').attach(reply(j, 'Ошибка: ' + require('../../common/errors').errorText(e), 'Исправьте причину и повторите запрос.', true), e);
    }
  });
  if (access.offered('deepseek', name))
    server.registerTool(name, { title, description, inputSchema: require('../../common/schema').compatible(inputSchema) }, run);
}
register('deepseek_send', 'Поручить DeepSeek', 'Начать отдельное поручение DeepSeek (headless dsh).', {
  folder: z.string().optional().describe('Абсолютная папка проекта; для роли «совет»/«текст» без записи необязательна — мост берёт служебную папку.'),
  ...require('../../common/stage-schema').send,
  task: z.string().min(1).describe('Поручение.'),
  text: z.string().optional().describe('Материал для работы.'),
  files: z.array(z.union([z.string(), z.object({ path: z.string(), lines: z.string().optional() })])).optional().describe('Вложения: абсолютные пути (строка или { path, lines }); мост читает и вкладывает их в поручение, файлы открывать не нужно.'),
  level: z.enum(['fast', 'normal', 'strong']).optional().describe('Уровень модели: fast | normal | strong; не меняет роль и права. model сильнее.'),
  force: z.boolean().optional().describe('Пробовать даже при действующей отметке «лимит исчерпан».'),
  write: z.boolean().default(false).describe('Разрешить изменения по поручению.'),
  full_access: z.boolean().default(false).describe('Полный доступ для запуска программ пользователя; при write=true, роли текст или совет и абсолютной существующей папке.'),
  model: z.string().regex(/^[A-Za-z0-9._:-]+$/).optional().describe('Запрошенная модель; по умолчанию из реестра по роли.'),
  continue_id: z.string().optional().describe('Номер предыдущего поручения.'),
  change: z.string().optional().describe('Имя открытого изменения из team_change для нового поручения с ролью «проверка», без записи.'),
  stage: z.string().optional().describe('Этап.'),
  owner: z.string().optional().describe('Метка сеанса владельца работы.'),
  work: z.string().optional().describe('Работа.'),
  request_id: z.string().optional().describe('Идентификатор запроса для идемпотентного повтора (team-v56 Б0); повтор того же request_id возвращает тот же номер.'),
}, send);
register('deepseek_result', 'Результат DeepSeek', 'Получить состояние и ответ, при необходимости частями.', {
  id: z.string().describe('Номер поручения.'),
  wait_sec: z.number().int().min(0).max(40).default(0).describe('Ожидание в секундах.'),
  from_char: z.number().int().min(0).default(0).describe('Начальный символ.'),
}, async ({ id, wait_sec, from_char }) => {
  const end = Date.now() + wait_sec * 1000;
  let j = await normalized(id, true);
  while (j.status === 'running' && Date.now() < end) { await sleep(100); j = await normalized(id, true); }
  // team-v56 Л2 (ревью круг 5, М1; круг 6): если готовый результат этого поручения-потомка выдаётся его родителю (parentJob ==
  // текущее поручение вызывающего), фиксируем в карточке потомка факт выдачи (кому/когда/sha) — доказуемый след получения
  // результата для приёмки Kimi. Отметку строим по тому же снимку j и from_char, что уходят в view (иначе гонка снимок/карточка
  // засчитала бы невыданный результат). Служебный след; его ошибка не влияет на выдачу результата.
  await require('../../common/result-receipt').record({ mutate, id, snapshot: j, fromChar: from_char });
  return view(j, from_char);
});
register('deepseek_cancel', 'Отменить DeepSeek', 'Остановить поручение.', { id: z.string().describe('Номер поручения.') }, async (a) => {
  const { id } = a;
  const j = await mutate(id, (c) => {
    if (require('../../common/job-cancel').cancelWaiting(c)) return;
    if (c.status === 'running') { c.status = 'cancelling'; c.cancellingAt ||= new Date().toISOString(); }
  });
  if (active.has(id)) await stop(id);
  return view(j);
});
register('deepseek_status', 'Состояние DeepSeek', 'Проверить версии и поручения.', {}, async () => {
  const rows = [];
  for (const j of list()) {
    try {
      const c = await normalized(j.id);
      if (['queued', 'running', 'needs_decision', 'cancelling', 'stop_unconfirmed', 'lost'].includes(c.status))
        rows.push(format('DeepSeek', c, c.error || '', 'Запросите результат.'));
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  return reply({ status: 'done' },
    'Версия процесса: ' + VERSION + '; на диске: ' + JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8')).version +
    '\nDeepSeek: ' + (currentBinary() || 'не найден') + '\n' +
    (rows.join('\n') || 'Идущих и ожидающих поручений нет.'), 'Выберите поручение или начните новое.');
});
async function shutdown() {
  if (closing) return;
  closing = true;
  if (restartServer) restartServer.closed = true;
  await Promise.all([...active.keys()].map((id) => stop(id, 'shutdown').catch(logFailure)));
  const end = Date.now() + 5000;
  while (active.size && Date.now() < end) await sleep(100);
  process.exit(0);
}
let embedded;
function routeInit() {
  return embedded ||= reroute.embeddedRestart('deepseek').then(value => {
    restartServer = value;
    if (value) {
      void queue().catch(logFailure);
      setInterval(guarded(queue), Math.min(30000, Number(process.env.MOST_QUEUE_TICK_MS || 1000))).unref();
    }
  });
}
async function start() {
  restartServer = access.guest() ? null : restartHold.serverAsync(stateDir, 'deepseek');
  reroute.bind('deepseek', restartServer);
  process.stdin.on('close', guarded(shutdown));
  const owner = await locks.startOwner({ version: VERSION, file: __filename });
  if (!owner.ok) throw Error('Не удалось открыть канал владельца.');
  process.stdin.on('end', guarded(shutdown));
  process.on('SIGINT', guarded(shutdown));
  process.on('SIGTERM', guarded(shutdown));
  server.server.onclose = guarded(shutdown);
  try { require('../../common/state-migration').arm(); } catch {} // team-v63 (п.18): взвести барьер миграции до connect
  await server.connect(require('../../common/public-transport').publicTransport(new StdioServerTransport()));
  access.ready('deepseek');
  try { require('../../common/chat-origin').primeAsync(); } catch {} // team-v59 (task2): происхождение чата — в фоне после connect
  // team-v62 (task4): миграция хранилища, профили dsh, проба и первая сверка очереди — в ФОНЕ после ответа на
  // initialize/tools/list (общий замок миграции больше не держит server.connect). Очередь стартует после миграции.
  (async () => {
    await require('../../common/state-migration').start(require('../../common/paths'));
    if (!access.guest() && process.env.MOST_PROBE_ONLY !== '1') {
      // Профили поручений создаются из реестра (временный DSH_HOME в тестах).
      if (!process.env.MOST_DSH_NO_PROFILES) profiles.generate(adapterParams(), undefined, bridgeParams());
      dshVersion();
      // Проба отказа записи после установки (ревью Codex f977c3d4, п.4): без неё голос DeepSeek не засчитывается.
      if (!process.env.MOST_DSH_NO_PROFILES) require('../../common/dsh-probe').ensure().catch(logFailure);
      await queue().catch(logFailure);
      setInterval(guarded(queue), Math.min(30000, Number(process.env.MOST_QUEUE_TICK_MS || 1000))).unref();
    }
  })().catch(logFailure);
}
if (require.main === module) start().catch(e => { logFailure(e); process.exit(1); });
module.exports = { routeInit, start };
