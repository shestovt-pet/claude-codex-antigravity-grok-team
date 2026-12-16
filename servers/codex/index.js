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
const { classifyCodex, retryPlan, codexQuota, quotaText, command } = require('../../common/quota');
const { readCard, readJobCard, logFailure, guarded } = require('../../common/cards');
const access = require('../../common/access');
const restartHold = require('../../common/restart-hold');
const writeLock = require('../../common/write-lock'),
  writeFolder = require('../../common/write-folder');
let restartServer;
// Вызывается только под job_start: обработчики могут загрузиться до стартового цикла.
function admitExecution() {
  restartServer ||= restartHold.server(stateDir, 'codex');
  restartHold.assertAdmitted(stateDir, restartServer);
}
const VERSION = require('../../package.json').version,
  dir = path.resolve(process.env.MOST_CODEX_JOBS_DIR || path.join(stateDir, 'codex-jobs'));
const archive =
  process.env.MOST_CODEX_ARCHIVE_DIR ||
  path.join(os.homedir(), 'Documents', 'Codex', '2026-09-26', 'new-chat', 'outputs', 'claude-codex', 'jobs');
fs.mkdirSync(dir, { recursive: true });
const active = new Map(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let closing = false,
  scanning = false;
function findCli() {
  return require('../../common/codex-binary').findCli();
}
// team-v28 Р4: приложение Codex при обновлении переезжает в новую папку bin\<хеш>; запомненный путь проверяется
// перед каждым использованием, иначе поручения падали с ENOENT до перезапуска Claude.
// team-v46 п.8: путь годен только с codex-code-mode-host.exe рядом; пропавший/неполный ищется сразу.
let cachedBinary = findCli(), searchedAt = Date.now();
function currentBinary() {
  if (require('../../common/codex-binary').valid(cachedBinary)) return cachedBinary;
  if (cachedBinary || Date.now() - searchedAt >= 60000) { searchedAt = Date.now(); cachedBinary = findCli(); }
  return cachedBinary;
}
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
    try {
      fs.writeFileSync(fd, JSON.stringify(j, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, p);
        break;
      } catch (e) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || attempt >= 8) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1));
      }
    }
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw e;
  }
}

function load(id, retryMissingBundle = false) {
  try {
    const source = file(id);
    const job = retryMissingBundle ? readJobCard(source, path.join(dir, id, 'card.json')) : readCard(source);
    if (job.resultFile) job.resultFile = require('../../common/team-store').resultPath(job, dir);
    return job;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  try {
    return { ...readCard(path.join(archive, id + '.json')), archived: true };
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  throw Object.assign(Error('Поручение не найдено.'), { code: 'ENOENT' });
}

function list() {
  return require('../../common/team-store').list('codex', false).jobs;
}

async function mutate(id, fn) {
  const l = await locks.waitLock('codex_job', id, { jobId: id }, 8000);
  if (!l.ok) throw Error('Карточка занята.');
  try {
    const j = load(id);
    if (j.archived) throw Error('Архив доступен только для чтения.');
    const before = { ...j };
    if ((await fn(j)) !== false) { save(j); require('../../common/notify').transition('Codex', before, j); }
    return j;
  } finally {
    await l.release();
  }
}

async function normalized(id, retryMissingBundle = false) {
  let j = load(id, retryMissingBundle);
  if (access.guest()) return j;
  if (
    !j.archived &&
    ['running', 'cancelling', 'stop_unconfirmed'].includes(j.status) &&
    (await locks.ownerState(j.owner)) === 'dead'
  )
    j = await mutate(id, async (c) => {
      if (
        !['running', 'cancelling', 'stop_unconfirmed'].includes(c.status) ||
        (await locks.ownerState(c.owner)) !== 'dead'
      )
        return false;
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
  return { content: [{ type: 'text', text: format('Codex', j, body, next) }], ...(error ? { isError: true } : {}) };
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
  if (j.status === 'queued') body = access.queued + (j.fallbackHold ? '. Ждёт: ' + j.fallbackHold : '');
  if (j.archived) {
    body = 'Архивное поручение (только чтение).\n' + body;
    if (['running', 'interrupted'].includes(j.status)) j = { ...j, status: 'lost' };
  }
  if (j.status === 'done' && (!j.resultFile || !fs.existsSync(j.resultFile)))
    throw Error('Файл подтверждённого результата недоступен.');
  if (j.resultFile && fs.existsSync(j.resultFile)) {
    const s = fs.readFileSync(j.resultFile, 'utf8');
    body += '\n' + s.slice(offset, offset + 24000);
    if (offset + 24000 < s.length)
      return reply(j, ml + body, 'Вызовите codex_result: id ' + j.id + ', from_char ' + (offset + 24000) + '.');
  }
  if (j.status === 'waiting_quota')
    body += '\nСледующая проба: ' + j.nextAttemptAt + '; попыток: ' + (j.quotaAttempts || 0) + '.';
  return reply(
    j,
    ml + body,
    j.status === 'needs_decision'
      ? 'Проверьте изменения и решите, продолжать ли через continue_id.'
      : j.status === 'running'
        ? 'Запросите codex_result с id ' + j.id + '.'
        : j.status === 'waiting_quota'
          ? 'Дождитесь квоты или отмените поручение.'
          : 'Проверьте результат.',
  );
}

function fullAccessAllowed(card) {
  if (!(card.fullAccess === true && card.write === true && ['текст', 'совет'].includes(card.role))) return false;
  // team-v48e Г4c: полный доступ доступен гостю/подпоручению/чату безусловно (тумблер MOST_GUEST_STRICT удалён); роль и
  // write=true остаются как намерение.
  return true;
}

function fullAccessFolderRefusal(folder) {
  // team-v48e Г4a: папочный запрет (связка/клон/релиз) снят безусловно (тумблер MOST_PROTECT_BRIDGE удалён); проверка
  // «абсолютная существующая папка» остаётся (подлинность пути, не лимит).
  if (!path.isAbsolute(folder) || !fs.statSync(folder).isDirectory())
    return 'Нужна абсолютная существующая папка.';
  return null;
}

function chatFolderRefusal(folder) {
  const refusal = fullAccessFolderRefusal(folder);
  return refusal && refusal.replace('Полный доступ запрещён', 'Запись из чата Codex запрещена');
}

function chatCardRefusal(card) {
  const chain = require('../../common/job-chain').queuedRefusal(card, undefined, 'codex');
  if (chain) return chain;
  if (!Object.hasOwn(card, 'fromChat')) return null;
  // team-v48e Г4a: чат вправе ставить полный доступ (папочная защита снята безусловно); согласованность источника fromChat/from — всегда.
  if (card.fromChat !== 'codex' || card.from !== 'codex')
    return 'Карточка чата Codex отклонена: противоречивые поля fromChat или from.';
  return card.write ? chatFolderRefusal(card.folder) : null;
}

function ownChatJob(card, a = {}, opts = {}) {
  if (!access.guest()) return;
  // team-v48 Г4d (§D.3): отмена из поручения-сеанса — только своих потомков (цепочка), образец «только свои» обобщён.
  // Продолжение (continue) не сужаем — §D.3 про отмену предка.
  if (opts.cancel && require('../../common/job-chain').fromJob()) { require('../../common/job-chain').assertDescendant(card.id); return; }
  if (access.client() !== 'codex') return;
  // Codex c9116d5d: подтверждённый дирижёр активного запасного режима сохраняет прежние права (О9) — любые поручения.
  if (require('../../common/fallback').session(a)?.active) return;
  if (card.from !== 'codex' || card.fromChat !== 'codex')
    throw Error('Чат Codex может продолжать и отменять только свои поручения.');
}

function fullAccessRefusal(a) {
  if (!a.full_access) return null;
  // team-v48e Г4c: полный доступ гостю открыт безусловно (серверная карточка проверяется fullAccessAllowed); тумблер MOST_GUEST_STRICT удалён.
  if (a.write !== true) return 'Полный доступ требует write=true.';
  if (!['текст', 'совет'].includes(a.role)) return 'Для полного доступа явно укажите роль «текст» или «совет»; проверка остаётся в песочнице.';
  return fullAccessFolderRefusal(a.folder);
}

function sandboxMode(job) {
  return fullAccessAllowed(job) ? 'danger-full-access' : job.write ? 'workspace-write' : 'read-only';
}

async function execute(job, folderLock) {
  const execution = await locks.tryLock('codex_execution', job.id, { jobId: job.id });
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
  let child,
    buffer = '',
    errors = '',
    completed = false,
    failure = null,
    done = false,
    timer,
    poll;
  function line(s) {
    try {
      const e = JSON.parse(s);
      if (e.type === 'error' || e.type === 'turn.failed' || e.is_error)
        job.providerFailure = require('../../common/route-failure').provider(e.error || e) || job.providerFailure;
      provenance.observe(job, 'codex', provenance.codexObservation(e));
      if (e.type === 'thread.started') {
        job.threadId = e.thread_id;
        mutate(job.id, (c) => {
          c.threadId = e.thread_id;
        }).catch(logFailure);
      }
      if (e.type === 'turn.completed') { completed = true; const t = require('../../common/usage').codexTokens(e); if (t) job.tokens = { ...(job.tokens || {}), ...t }; }
      const f = classifyCodex(e);
      if (f.kind !== 'none') failure = f;
    } catch {}
  }
  async function finish(code, error, launchError = false, signal) {
    if (done) return;
    done = true;
    clearTimeout(timer);
    clearInterval(poll);
    if (buffer.trim()) line(buffer);
    if (!failure && (error || code !== 0)) {
      const f = classifyCodex({ type: 'error', error: { message: error || errors } });
      if (f.kind !== 'none') failure = f;
    }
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
        c.threadId = job.threadId;
        c.provenance = provenance.forJob(job, 'codex');
        c.finishedAt = new Date().toISOString();
        c.exitCode = code;
        // team-v63 (п.6): объём ответа, секунды и токены (если CLI сообщил usage).
        try { const rt = c.resultFile && fs.existsSync(c.resultFile) ? fs.readFileSync(c.resultFile, 'utf8') : undefined; require('../../common/usage').finalize(c, { resultText: rt }); } catch {}
        if (job.tokens) c.tokens = job.tokens;
        if (Number.isFinite(c.chars_out)) c.sessionCharsOut = (c.sessionCharsOut || 0) + c.chars_out;
        // team-v59 (Codex №1): поручение снято словом владельца на ходу (close/stop_confirm форсом) — поздний результат
        // исполнителя карточку НЕ воскрешает: статус остаётся снятым, done/needs_decision не выставляется, голосом результат
        // не считается, замок записи не возвращается. Процесс уже убит опросом (killByWord). Фиксируем лишь факт завершения.
        if (require('../../common/live-jobs').closedByOwnerWord(c)) {
          c.lateResult = { at: c.finishedAt, exitCode: code, completed: !!completed }; c.voteEligible = false;
          return;
        }
        const deadlines = require('../../common/chain-deadline');
        if (c.status === 'running' && (deadlines.parentTerminal(c) || deadlines.deadlinePassed(c))) {
          c.status = 'cancelling'; c.stopReason = deadlines.parentTerminal(c) ? 'parent' : 'timeout';
        }
        if (c.status === 'cancelling' || c.status === 'stop_unconfirmed') {
          c.status = c.stopReason === 'cancel' ? 'cancelled' : c.write ? 'needs_decision' : 'failed';
          c.error =
            c.stopReason === 'timeout'
              ? 'Истёк предел времени. Проверьте частичный результат.'
              : c.stopReason === 'shutdown'
                ? 'Сервер остановлен. Проверьте частичный результат.'
                : c.stopReason === 'parent'
                ? 'Родитель завершился; поручение остановлено.'
                : 'Выполнение остановлено. Уже внесённые изменения сохраняются.';
        } else if (failure?.kind === 'quota') {
          Object.assign(c, retryPlan(c, failure));
          if (!c.write && !c.threadId) {
            c.status = 'failed';
            c.error = 'Квота исчерпана, но threadId не получен; автоматическое продолжение невозможно.';
          }
        } else if (!error && code === 0 && completed && !failure && fs.existsSync(c.resultFile)) {
          c.status = 'done';
          delete c.error;
        } else {
          c.status = c.write ? 'needs_decision' : 'failed';
          c.error =
            'Codex не завершил поручение: ' + (error || failure?.message || errors || 'нет подтверждённого результата');
        }
        if (!c.treeWarning) delete c.stopUnconfirmed;
      });
    } finally {
      active.delete(job.id);
      await execution.release();
      if (sessionLock?.ok) await sessionLock.release();
      if (folderLock) await folderLock.release();
    }
  }
  let sessionLock = null;
  if (job.threadId) {
    sessionLock = await locks.tryLock('codex_session', job.threadId, { jobId: job.id });
    if (!sessionLock.ok) {
      await finish(null, 'Этот сеанс уже продолжается другим поручением.');
      return;
    }
  }
  const args = ['-a', 'never', '-s', sandboxMode(job), 'exec'];
  if (job.threadId) args.push('resume');
  else args.push('--cd', job.folder, '--color', 'never');
  if (job.model !== undefined) args.push('-m', job.model);
  if (job.effort !== undefined) args.push('-c', 'model_reasoning_effort="' + job.effort + '"');
  job.resultFile = path.join(path.dirname(file(job.id)),
    job.id + '.attempt-' + (job.quotaAttempts || 0) + '.result.txt');
  args.push('--skip-git-repo-check', '--json', '--output-last-message', job.resultFile);
  if (job.threadId) args.push(job.threadId);
  args.push('-');
  // team-v19 (Grok cfb0705b Б2): поручение с записью оставляет в карточке список изменённых файлов папки с sha256 —
  // состояние до и после, под замком codex_folder; без записи список пуст.

  // Повторный realpath после замков и снимка файлов, непосредственно перед запуском.
  // Это отдельный выход: исполнитель ещё ничего не выполнял.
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
    if (job.fromChat && job.fallbackWord) {
      const hold = require('../../common/fallback').queueHold(job);
      if (hold) throw Error(hold);
    }
    if (fullAccessAllowed(job)) {
      const refusal = fullAccessFolderRefusal(job.folder);
      if (refusal) throw Error(refusal);
    } else if (Object.hasOwn(job, 'fullAccess') && job.fullAccess !== false) {
      console.error('Codex: полный доступ карточки отклонён (значение, запись, роль или происхождение); запуск в песочнице.');
    }
  } catch (e) {
    clearFormat();
    try {
      await mutate(job.id, c => {
        c.status = 'failed'; c.error = e.message; c.fullAccessApplied = false;
        c.finishedAt = new Date().toISOString();
      });
    } finally {
      await execution.release();
      if (sessionLock?.ok) await sessionLock.release();
      if (folderLock) await folderLock.release();
    }
    return;
  }
  job.fullAccessApplied = sandboxMode(job) === 'danger-full-access';
  try {
    await mutate(job.id, (c) => {
      c.fullAccessApplied = job.fullAccessApplied;
      c.resultFile = job.resultFile;
    });
    if (require('../../common/chain-deadline').deadlinePassed(job)) throw Error('Срок поручения истёк до запуска.');
    // team-v48e (ревью п.1): связку «фактическая папка записи ↔ замок» сверяем синхронно после последнего await,
    // непосредственно перед spawn (без await между сверкой и запуском), и запускаем с cwd = проверенный realpath.
    let cwd = job.folder;
    if (job.write) {
      folderLock = writeLock.reconcile(folderLock, job.folder, { jobId: job.id }); cwd = folderLock.owner.folder;
      // team-v48e (ревью п.1): все пути запуска — только проверенный канонический путь замка, без повторного разбора job.folder.
      const i = args.indexOf('--cd'); if (i >= 0) args[i + 1] = cwd;
    }
    const c = command(currentBinary(), args);
    child = spawn(c.bin, c.args, {
      cwd,
      env: require('../../common/fallback').jobEnv(job.id),
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    active.set(job.id, { child, job });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on(
      'data',
      guarded((d) => {
        buffer += d;
        let i;
        while ((i = buffer.indexOf('\n')) >= 0) {
          line(buffer.slice(0, i));
          buffer = buffer.slice(i + 1);
        }
      }),
    );
    child.stderr.on(
      'data',
      guarded((d) => (errors = (errors + d).slice(-6000))),
    );
    child.stdin.on('error', () => {});
    child.on(
      'error',
      guarded((e) => finish(null, e.message, true)),
    );
    child.on(
      'close',
      guarded((code, signal) => finish(code, null, false, signal)),
    );
    await mutate(job.id, (c) => {
      c.childPid = child.pid; c.childStartedAt = new Date().toISOString();
    });
    if (done) return;
    // team-v48 «нет срока»: три случая остатка. null — таймер-убийца не создаётся (остановка
    // только отменой/смертью родителя/опросом); >0 — штатный таймер; <=0 (срок истёк между
    // предпусковой проверкой и установкой таймера) — немедленная остановка, не пропуск.
    const budget = require('../../common/chain-deadline').runtimeBudget(job, 'codex');
    if (Number.isFinite(budget) && budget > 0) timer = setTimeout(guarded(() => stop(job.id, 'timeout')), budget);
    else if (Number.isFinite(budget) && budget <= 0) stop(job.id, 'timeout').catch(logFailure);
    poll = setInterval(
      guarded(function pollJob() {
        const j = load(job.id);
        if (require('../../common/chain-deadline').parentTerminal(j)) stop(job.id, 'parent').catch(logFailure);
        else if (require('../../common/live-jobs').closedByOwnerWord(j)) killByWord(job.id); // снято словом владельца — штатный kill дерева
        else if (j.status === 'cancelling') stop(job.id, j.stopReason).catch(logFailure);
        else if (require('../../common/chain-deadline').deadlinePassed(j)) stop(job.id, 'timeout').catch(logFailure);
        else if (job.threadId && j.threadId !== job.threadId)
          mutate(job.id, (c) => {
            c.threadId = job.threadId;
          }).catch(logFailure);
      }),
      200,
    );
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
  } catch (error) {
    e.stopping = false;
    throw error;
  }
  if (!requested) {
    e.stopping = false;
    return;
  }
  try {
    if (process.platform === 'win32')
      execFileSync('taskkill.exe', ['/PID', String(e.child.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 10000,
        stdio: 'pipe',
      });
    else process.kill(-e.child.pid, 'SIGKILL');
  } catch (err) {
    await mutate(id, (c) => {
      c.treeWarning = 'Остановка дерева процессов не подтверждена: ' + err.message;
      c.stopUnconfirmed = { pid: e.child.pid };
    });
    try {
      e.child.kill('SIGKILL');
    } catch {}
  }
  setTimeout(
    guarded(() => {
      if (active.has(id))
        mutate(id, (c) => {
          c.status = 'stop_unconfirmed';
          c.stopUnconfirmed = { pid: e.child.pid };
        }).catch(logFailure);
    }),
    3000,
  ).unref();
}

// team-v59 (Codex №1): карточка уже снята словом владельца (статус терминален) — процесс останавливаем, но статус не трогаем
// (его выставило слово). Штатный kill дерева тот же, что в stop(); finish затем сохранит снятое состояние (closedByOwnerWord).
function killByWord(id) {
  const e = active.get(id);
  if (!e || e.stopping) return;
  e.stopping = true;
  try {
    if (process.platform === 'win32')
      execFileSync('taskkill.exe', ['/PID', String(e.child.pid), '/T', '/F'], { windowsHide: true, timeout: 10000, stdio: 'pipe' });
    else process.kill(-e.child.pid, 'SIGKILL');
  } catch {
    try { e.child.kill('SIGKILL'); } catch {}
  }
}

// cache-622 (Б2): общая проверка поля change — common/change-review (та же у Kimi и DeepSeek).
function changeReview(a) { return require('../../common/change-review').resolve(a, stateDir, 'Codex'); }

async function send(a) {
  access.guard('codex', 'codex_send', a);
  const refusal = fullAccessRefusal(a);
  if (refusal) throw Error(refusal);
  a.changeReview = changeReview(a);
  const support = require('../../common/brief-support');
  const extra = support.text(support.support(a.folder, a.opora));
  if (extra) a.text = (a.text || '') + extra;
  if (!currentBinary() && !access.guest()) throw require('../../common/route-failure').error('launch', 'Исполнитель Codex не найден. Укажите CODEX_PATH.');
  if (closing) throw Error('Сервер останавливается.');
  // team-v63 (п.5): не запускать CLI при действующей отметке «лимит исчерпан» (меньше 10 минут, без позднего успеха);
  // force — пробовать всегда. Позже окно могло закончиться — пропускаем и пробуем по-настоящему.
  // team-v63 (п.19): продолжение (continue_id) при СВЕЖЕЙ отметке тоже упирается в быстрый отказ (кроме force) — иначе
  // единственный участник сценария под лимитом всё равно запускался бы на продолжении. Проверка общая для нового и продолжения.
  if (a.force !== true && !access.guest()) {
    const qm = require('../../common/quota-mark').blocked(list());
    if (qm.blocked) {
      const failure = require('../../common/route-failure');
      return { ...reply({ status: 'waiting_quota' }, require('../../common/quota-mark').refusalText('Codex', qm.at, qm.kind), qm.kind === 'balance' ? 'Пополните счёт и передайте force: true.' : 'Дождитесь сброса или передайте force: true.'),
        _meta: { routeFailure: failure.make(qm.kind === 'balance' ? 'no_money' : 'quota', undefined, qm.reset) } };
    }
  }
  // team-v63 (п.1): вложения читаются мостом сейчас (отказ на нечитаемом файле — до постановки).
  // team-v63 (п.16): гостю-исполнителю без полного доступа вложения ограничены его папкой поручения; владельцу/доказанному чату — без пределов.
  const _att = require('../../common/attachments');
  const attachData = _att.read(a.files, { authorize: _att.guestAuthorizer({ guest: access.guest() && !access.chatSession(), folder: a.folder, fullAccess: a.full_access === true }) });
  // team-v59 (часть 3 п.3в): роль «совет»/«текст» без записи и «проверка» text — папка необязательна (служебная пустая).
  require('../../common/scratch-folder').ensure(a);
  if (!path.isAbsolute(a.folder || '') || !fs.statSync(a.folder).isDirectory())
    throw Error('Нужна абсолютная существующая папка.');
  if (a.work && !a.stage && a.role !== 'совет') throw Error('Для работы укажите этап.'); // team-v59 ч3: совет — этап не обязателен (незарегистрированная работа примется ярлыком)
  // team-v46 п.5а: общее правило папок для любой записи (дирижёр, гость, подпоручение).
  if (a.write) {
    const fref = writeFolder.refusal(a.folder, { client: access.client(), guest: access.guest(), fullAccess: a.full_access === true, owner: a.owner });
    if (fref) throw Error(fref);
  }
  const folder = fs.realpathSync(a.folder),
    id = randomUUID();
  let prior = null,
    priorLock = null,
    folderLock = null,
    admId = null,
    requestId = null,
    published = false;
  try {
    // team-v56 Б0 (этап 2): устойчивая admission ВСЕГДА до захвата замка/публикации. request_id необязателен — при
    // отсутствии сервер выдаёт новый и показывает его в ответе; повтор того же ID возвращает тот же jobId, иные параметры
    // того же ключа — REQUEST_ID_CONFLICT без карточки, замка и следов на диске.
    {
      const adm = require('../../common/job-admission');
      const txt = a.text === undefined ? undefined : require('crypto').createHash('sha256').update(a.text).digest('hex');
      const values = [['folder', require('../../common/scratch-folder').folderValue(a, folder)], ['task', a.task], ['text', txt], ['role', a.role], ['write', a.write === true],
        ['full_access', a.full_access === true], ['model', a.model], ['effort', a.effort], ['level', a.level], ['files', attachData?.hash], ['continue_id', a.continue_id],
        ['work', a.work], ['stage', a.stage], ['stageId', a.stageId], ['stageTitle', a.stageTitle], ['gateOrder', a.gateOrder],
        ['scopeTask', a.scopeTask], ['replaces', a.replaces], ['replacementEvidence', a.replacementEvidence], ['owner', a.owner],
        ['parentJob', require('../../common/job-chain').fields(a).parentJob], ['opora', a.opora]];
      if (a.changeReview) values.push(['change', a.changeReview]);
      const r = await adm.begin({ adapter: 'codex-cli', access, requestId: a.request_id, values, newJobId: id });
      requestId = r.requestId;
      if (r.duplicate) { require('../../common/scratch-folder').discard(a); try { return view(load(r.jobId)); } catch {} return await duplicateReply(r, requestId); }
      admId = r.admissionId;
    }
    if (a.continue_id) {
      const full = await resolveId(a.continue_id);
      priorLock = await locks.tryLock('codex_queue', full, { jobId: id });
      if (!priorLock.ok) throw Error('Предыдущее поручение возобновляется.');
      prior = await normalized(full);
      if (prior.closedByWord) throw Error('Поручение закрыто словом пользователя; продолжение недоступно.');
      ownChatJob(prior, a);
      if (
        prior.archived ||
        !['done', 'waiting_quota', 'failed', 'needs_decision'].includes(prior.status) ||
        !prior.threadId ||
        prior.stopUnconfirmed
      )
        throw Error('Продолжение недоступно: нужен сеанс с threadId и подтверждённой остановкой.');
      if (canon(prior.folder) !== canon(folder) || prior.write !== a.write ||
        (prior.fullAccessApplied === true) !== (a.full_access === true))
        throw Error('Сохраните папку, режим записи и доступ предыдущего поручения.');
    }
    // team-v56 Б0 п.1: все проверки без побочных эффектов, медленное чтение (обход карточек с normalized), модель,
    // stage/chain/срок — ДО захвата write-lock. В интервале acquire → save не остаётся долгих/ошибкоопасных операций.
    if (a.write) {
      for (const old of list()) {
        if (old.write && old.folder && fs.existsSync(old.folder) && canon(old.folder) === canon(folder)) {
          const current = await normalized(old.id);
          if (current.stopUnconfirmed)
            throw Error(
              'В этой папке есть поручение с неподтверждённой остановкой. Проверьте исполнителя перед новой записью.',
            );
        }
      }
    }
    const mc = require('../../common/model-choice');
    if (!mc.levelOf(a)) { a.model ??= prior?.model; a.effort ??= prior?.effort; }
    // Явное поле сохраняется, второе дополняется из уровня или класса.
    if (a.model !== undefined && !/^[A-Za-z0-9._:-]+$/.test(a.model)) throw Error('Недопустимая модель Codex.');
    if (a.effort !== undefined && !['low', 'medium', 'high', 'xhigh'].includes(a.effort)) throw Error('Недопустимый уровень Codex.');
    if (!access.guest() && restartServer) restartHold.assertAdmitted(stateDir, restartServer, { early: true });
    await require('../../common/stage-gate').prepareJob(a, 'codex');
    const modelChoice = mc.choose('codex', a);
    a.model ??= modelChoice.model;
    a.effort ??= modelChoice.effort;
    const modelChoiceLine = mc.line('codex', modelChoice, modelChoice.named, a.model, a.effort);
    const chainFields = require('../../common/job-chain').fields(a);
    const dl = require('../../common/chain-deadline').applyDeadline(chainFields, access.client(), 'codex');
    if (dl.error) throw Error(dl.error);
    // Захват замка — последний шаг перед публикацией: дальше только построение карточки, запись входа и save/commit.
    if (a.write) {
      folderLock = await writeLock.acquire(folder, { jobId: id });
      if (!folderLock.ok) throw Error(folderLock.needsDecision ? 'Нужно решение: остановка прежнего исполнителя не подтверждена; замок записи сохранён.' : 'В этой папке (или вложенной) уже идёт поручение с записью.');
    }
    const job = {
      id,
      folder,
      write: a.write,
      fullAccess: a.full_access === true,
      model: a.model, effort: a.effort, modelChoiceLine,
      changeReview: a.changeReview,
      requestedSettings: { model: a.model || 'unknown', effort: a.effort || 'unknown' },
      confirmedSettings: { model: 'unknown', effort: 'unknown' },
      task: a.task,
      stage: a.stage, stageTitle: a.stageTitle, stageId: a.stageId, gateOrder: a.gateOrder, scopeTask: a.scopeTask, role: a.role, replaces: a.replaces, replacementEvidence: a.replacementEvidence,
      work: a.work,
      workLabel: a.workLabel, workUnbound: a.workUnbound, // team-v62: имя работы-ярлыка (нелатинская/незарегистрированная) сохраняется для сводки и *_result
      from: require('../../common/job-identity').memberId(access.client()) || access.client(),
      ...chainFields,
      ...(access.guest() && access.client() === 'codex' && !chainFields.parentJob ? { fromChat: 'codex' } : {}),
      status: access.guest() ? 'queued' : 'running',
      startedAt: new Date().toISOString(),
      owner: access.guest() ? null : locks.owner(),
      ownerLabel: a.owner,
      // team-v19 К2 / team-v48e (ревью п.4): метку fallbackWord получает только поручение, подтверждённо поставленное
      // сеансом дирижёра запасного режима — тем же признаком, которым мост определяет дирижёра (fallback.session: owner
      // fallback-codex-<…> и совпавший отпечаток из записи слова), независимо от write. Посторонний owner метки не получает
      // и держится паузой по слову; дирижёр с write=false — получает. Основной сервер сверит слово при взятии (queueHold).
      ...(require('../../common/fallback').session(a)?.active ? { fallbackWord: require('../../common/user-word').mode().entry.id } : {}),
      threadId: prior?.threadId || null,
      previous: prior?.id || null,
      quotaAttempts: 0,
      ...(dl.deadline ? { deadline: dl.deadline } : {}),
    };
    if (a.text !== undefined) {
      job.textFile = path.join(dir, id + '.input.txt');
      fs.writeFileSync(job.textFile, a.text);
    }
    // team-v63 (п.1): вложения — отдельным файлом (карточку не раздуваем); инлайн в stdin делает execute.
    const attachChars = require('../../common/attachments').attach(job, attachData, path.join(dir, id + '.attach.txt')).chars;
    // team-v63 (п.6): объём входа в знаках (задача + материал + вложения).
    job.chars_in = require('../../common/usage').charsIn(a, attachChars);
    // team-v63 (п.2): продолжение — штатный режим; номер хода в сеансе и накопленный объём входа/выхода в знаках.
    if (prior) {
      job.sessionTurn = (prior.sessionTurn || 1) + 1;
      job.sessionCharsIn = (prior.sessionCharsIn || prior.chars_in || 0) + job.chars_in;
      job.sessionCharsOut = prior.sessionCharsOut || prior.chars_out || 0;
    } else { job.sessionTurn = 1; job.sessionCharsIn = job.chars_in; job.sessionCharsOut = 0; }
    job.requestId = requestId;
    job.provenance = provenance.forJob(job, 'codex');
    // team-v56 Б0 п.2/п.4: публикация карточки и commit admission — одной короткой секцией, без долгих операций между ними;
    // published отмечает состоявшуюся публикацию (восстановимая пара save/commit: по карточке состояние однозначно).
    if (access.guest()) save(job);
    else await restartHold.locked(stateDir, () => { admitExecution(); save(job); });
    published = true;
    // team-v56 И7 (ревью Codex 5): если постановка отозвана (release_orphan) под замком постановки — commit вернёт null;
    // карточку не запускаем. Переводим в cancelled и прекращаем (замок снимет защищённый release в finally).
    if (admId && !require('../../common/job-admission').commit(stateDir, admId, { instance: folderLock?.owner?.instance })) {
      try { await mutate(job.id, c => { c.status = 'cancelled'; c.error = 'Постановка отозвана (release_orphan) до запуска.'; }); } catch {}
      throw Error('Постановка отозвана (release_orphan); запуск отменён.');
    }
    if (prior?.status === 'waiting_quota')
      await mutate(prior.id, (c) => {
        if (c.status === 'waiting_quota') {
          c.status = 'cancelled';
          c.error = 'Ожидание заменено явным продолжением ' + id;
        }
      });
    if (access.guest()) return reply(job, access.queued);
    const lock = folderLock;
    folderLock = null;
    await execute(job, lock);
    return view(load(job.id));
  } finally {
    // team-v56 Б0 п.3: до публикации — узкий откат admission и точного замка по его instance (без обхода чужих хранилищ);
    // при неудаче снятия замка releaseUnpublished сам ставит recovery_required с диагностическим ID. После публикации —
    // no-op; опубликованный замок (гость/queued) снимает обычный защищённый release.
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
    await require('../../common/progress').longRunning('Codex', list(), mutate);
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
      if (!['queued', 'waiting_quota'].includes(j.status) || Date.parse(j.nextAttemptAt) > Date.now()) continue;
      // team-v25: противоречивая карточка чата получает отказ даже без записи.
      let refusal;
      try { refusal = chatCardRefusal(j); } catch (e) { refusal = e.message; }
      if (refusal) {
        await mutate(j.id, c => {
          if (!['queued', 'waiting_quota'].includes(c.status)) return false;
          let reason;
          try { reason = chatCardRefusal(c); } catch (e) { reason = e.message; }
          if (!reason) return false;
          c.status = 'failed'; c.error = reason; c.fullAccessApplied = false; c.finishedAt = new Date().toISOString();
        });
        continue;
      }
      // team-v46 п.5а: срок родителя истёк в очереди — отмена без запуска.
      if (require('../../common/chain-deadline').deadlinePassed(j)) {
        await mutate(j.id, c => { if (!['queued', 'waiting_quota'].includes(c.status)) return false; c.status = 'cancelled'; c.error = 'Срок родителя истёк, пока поручение ждало очереди; запуск отменён.'; c.finishedAt = new Date().toISOString(); });
        continue;
      }
      // Запись: прежнее слово или согласованная карточка чата; слово всегда имеет приоритет.
      if (j.write) {
        // team-v48e Г4c: гостевой порог запуска из очереди снят безусловно (пишущее поручение гостя подхватывается очередью;
        // тумблер MOST_GUEST_STRICT удалён). queueHold ниже — всегда.
        const hold = require('../../common/fallback').queueHold(j);
        if (hold) { if (j.fallbackHold !== hold) await mutate(j.id, (c) => { c.fallbackHold = hold; }).catch(logFailure); continue; }
      }
      if (j.status !== 'queued' && !['self', 'dead'].includes(await locks.ownerState(j.owner))) continue;
      // team-v48 Г5 (§13.B.5): получатель на паузе (реестр или слово) — карточка остаётся в очереди, не запускается и не падает.
      // team-v48e (ревью п.4): ручная пауза реестра держит карточку всегда; только слово о недоступности не держит карточку
      // дирижёра запасного режима (fallbackWord), иначе первый успех не снял бы слово (К2, §13.B.5).
      if (require('../../common/members').recipientPaused('codex', j.fallbackWord)) continue;
      const l = await locks.tryLock('codex_queue', j.id, { jobId: j.id });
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
          if (!['queued', 'waiting_quota'].includes(c.status) || Date.parse(c.nextAttemptAt) > Date.now()) return false;
          let refusal;
          try { refusal = chatCardRefusal(c); } catch (e) { refusal = e.message; }
          if (refusal) {
            c.status = 'failed'; c.error = refusal; c.fullAccessApplied = false; c.finishedAt = new Date().toISOString();
            return;
          }
          const hold = (c.write || c.fallbackWord) && require('../../common/fallback').queueHold(c);
          if (hold) { c.fallbackHold = hold; return; }
          // team-v48 Г5 (§13.B.5): повторная проверка паузы под замком закрывает гонку «пауза наступила между проверкой и переводом в running».
          if (require('../../common/members').recipientPaused('codex', c.fallbackWord)) return false;
          admitExecution();
          c.status = 'running';
          c.owner = locks.owner();
          delete c.fallbackHold;
          if (c.retryKind === 'quota' && !c.knownReset) c.quotaAttempts = (c.quotaAttempts || 0) + 1;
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
  } finally {
    scanning = false;
  }
}
const server = new McpServer({ name: 'codex', version: VERSION }, require('../../common/server-instructions').options('codex'));
function register(name, title, description, inputSchema, fn) {
  if (name === 'codex_send') inputSchema.reroute = z.boolean().optional();
  const run = reroute.declare('codex', name, inputSchema, async a => {
    try {
      // team-v62 (взгляд участников): обработчику нужно перенесённое состояние — дождёмся конца первичной миграции (с
      // пределом). initialize/tools/list сюда не попадают. По превышении — понятный текст с предложением повторить.
      const hold = await require('../../common/state-migration').awaitPrimary();
      if (hold) throw Error(hold);
      access.guard('codex', name, a);
      if (name === 'codex_send') {
        const refusal = fullAccessRefusal(a);
        if (refusal) throw Error(refusal);
      }
      return name === 'codex_send'
        ? await require('../../common/work-owner').withWork(a, () => fn(a)) : await fn(a);
    } catch (e) {
      let j = { id: a.id, status: 'failed' };
      try {
        if (a.id) j = { ...load(a.id), status: 'failed' };
      } catch {}
      return require('../../common/route-failure').attach(reply(j, 'Ошибка: ' + require('../../common/errors').errorText(e), 'Исправьте причину и повторите запрос.', true), e);
    }
  });
  if (access.offered('codex', name))
    server.registerTool(name, { title, description, inputSchema: require('../../common/schema').compatible(inputSchema) }, a => {
      if (name === 'codex_send') {
        const refusal = fullAccessRefusal(a);
        if (refusal) return reply({ status: 'failed' }, refusal, 'Исправьте причину и повторите запрос.', true);
      }
      return run(a);
    });
}
register(
  'codex_send',
  'Поручить Codex',
  'Начать отдельное поручение или явно продолжить сеанс.',
  {
    folder: z.string().optional().describe('Абсолютная папка проекта; для роли «совет»/«текст» без записи необязательна — мост берёт служебную папку.'),
    ...require('../../common/stage-schema').send,
    task: z.string().min(1).describe('Поручение.'),
    text: z.string().optional().describe('Материал для работы.'),
    files: z.array(z.union([z.string(), z.object({ path: z.string(), lines: z.string().optional() })])).optional().describe('Вложения: абсолютные пути (строка или { path, lines }); мост читает и вкладывает их в поручение, файлы открывать не нужно.'),
    level: z.enum(['fast', 'normal', 'strong']).optional().describe('Уровень модели: fast | normal | strong; не меняет роль и права. model/effort сильнее.'),
    force: z.boolean().optional().describe('Пробовать даже при действующей отметке «лимит исчерпан».'),
    write: z.boolean().default(false).describe('Разрешить изменения по поручению.'),
    full_access: z.boolean().default(false).describe('Полный доступ для запуска программ пользователя; при write=true, роли текст или совет и абсолютной существующей папке.'),
    model: z.string().regex(/^[A-Za-z0-9._:-]+$/).optional().describe('Запрошенная модель; продолжение наследует прежнюю, если не задана.'),
    effort: z.enum(['low', 'medium', 'high', 'xhigh']).optional().describe('Запрошенный уровень рассуждения; не меняет доступ.'),
    continue_id: z.string().optional().describe('Номер предыдущего поручения.'),
    stage: z.string().optional().describe('Этап.'),
    owner: z.string().optional().describe('Метка сеанса владельца работы.'),
    work: z.string().optional().describe('Работа.'),
    change: z.string().optional().describe('Имя открытого изменения из team_change для нового поручения с ролью «проверка», без записи.'),
    request_id: z.string().optional().describe('Идентификатор запроса для идемпотентного повтора (team-v56 Б0); повтор того же request_id возвращает тот же номер.'),
  },
  send,
);
register(
  'codex_result',
  'Результат Codex',
  'Получить состояние и ответ, при необходимости частями.',
  {
    id: z.string().describe('Номер поручения.'),
    wait_sec: z.number().int().min(0).max(40).default(0).describe('Ожидание в секундах.'),
    from_char: z.number().int().min(0).default(0).describe('Начальный символ.'),
  },
  async ({ id, wait_sec, from_char }) => {
    const end = Date.now() + wait_sec * 1000;
    let j = await normalized(id, true);
    while (j.status === 'running' && Date.now() < end) {
      await sleep(100);
      j = await normalized(id, true);
    }
    // team-v56 Л2 (ревью круг 5, М1; круг 6): если готовый результат этого поручения-потомка выдаётся его родителю (например
    // Kimi-отправителю, у которого parentJob потомка == его поручение), фиксируем в карточке потомка факт выдачи
    // (кому/когда/sha) — доказуемый след получения результата для приёмки Kimi. Отметку строим по тому же снимку j и
    // from_char, что уходят в view: иначе гонка (снимок running, карточка уже done) засчитала бы невыданный результат.
    // Служебный след; не ломает выдачу.
    await require('../../common/result-receipt').record({ mutate, id, snapshot: j, fromChar: from_char });
    return view(j, from_char);
  },
);
register(
  'codex_cancel',
  'Отменить Codex',
  'Остановить поручение или отменить ожидание квоты.',
  { id: z.string().describe('Номер поручения.') },
  async (a) => {
    const { id } = a;
    const j = await mutate(id, (c) => {
      ownChatJob(c, a, { cancel: true });
      // Общий переход с сервером team (grok_slot): common/job-cancel.js.
      if (require('../../common/job-cancel').cancelWaiting(c)) return;
      if (c.status === 'running') { c.status = 'cancelling'; c.cancellingAt ||= new Date().toISOString(); }
    });
    if (active.has(id)) await stop(id);
    return view(j);
  },
);
register(
  'codex_status',
  'Состояние Codex',
  'Проверить версии, поручения и квоты с источником и временем снимка.',
  {},
  async () => {
    const rows = [];
    for (const j of list()) {
      try {
        const c = await normalized(j.id);
        if (['queued', 'running', 'waiting_quota', 'needs_decision', 'cancelling', 'stop_unconfirmed', 'lost'].includes(c.status))
          rows.push(format('Codex', c, c.error || '', 'Запросите результат.'));
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    const binary = currentBinary(), q = binary ? await codexQuota(binary) : { source: 'данные не предоставлены' };
    return reply(
      { status: 'done' },
      'Версия процесса: ' +
        VERSION +
        '; на диске: ' +
        JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8')).version +
        '\nCodex: ' +
        (binary || 'не найден') +
        '\n' +
        (rows.join('\n') || 'Идущих и ожидающих поручений нет.') + '\n' +
        await require('../../common/quota-line').quotaLine({ codex: q }),
      'Выберите поручение или начните новое.',
    );
  },
);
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
  return embedded ||= reroute.embeddedRestart('codex').then(value => {
    restartServer = value;
    if (value) {
      void queue().catch(logFailure);
      setInterval(guarded(queue), Math.min(30000, Number(process.env.MOST_QUEUE_TICK_MS || 1000))).unref();
    }
  });
}
async function start() {
  restartServer = access.guest() ? null : restartHold.serverAsync(stateDir, 'codex');
  reroute.bind('codex', restartServer);
  process.stdin.on('close', guarded(shutdown));
  const owner = await locks.startOwner({ version: VERSION, file: __filename });
  if (!owner.ok) throw Error('Не удалось открыть канал владельца.');
  process.stdin.on('end', guarded(shutdown));
  process.on('SIGINT', guarded(shutdown));
  process.on('SIGTERM', guarded(shutdown));
  server.server.onclose = guarded(shutdown);
  try { require('../../common/state-migration').arm(); } catch {} // team-v63 (п.18): взвести барьер миграции до connect
  await server.connect(require('../../common/public-transport').publicTransport(new StdioServerTransport()));
  access.ready('codex');
  try { require('../../common/chat-origin').primeAsync(); } catch {} // team-v59 (task2): происхождение чата — в фоне после connect
  // team-v62 (task4): миграция хранилища и первая сверка очереди — в ФОНЕ после ответа на initialize/tools/list.
  // Прежде общий замок миграции (один на все серверы) держался ДО server.connect: шесть серверов моста подключались
  // по очереди (стагер в секунды-десятки секунд), поздние не попадали в первый проход привязки приложения и их
  // инструменты появлялись минутами позже. Очередь по-прежнему стартует только после миграции (барьер сохранён).
  (async () => {
    await require('../../common/state-migration').start(require('../../common/paths'));
    if (!access.guest() && process.env.MOST_PROBE_ONLY !== '1') {
      await queue().catch(logFailure);
      setInterval(guarded(queue), Math.min(30000, Number(process.env.MOST_QUEUE_TICK_MS || 1000))).unref();
    }
  })().catch(logFailure);
}
if (require.main === module) start().catch(e => { logFailure(e); process.exit(1); });
module.exports = { routeInit, start };
