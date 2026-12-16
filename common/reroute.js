'use strict';

const fs = require('fs'), path = require('path');
const { randomUUID, createHash } = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const { z } = require('zod');
const access = require('./access'), locks = require('./locks'), members = require('./members');
const { stateDir } = require('./paths');
const { classify, ROUTES, TABLE } = require('./model-choice');
const { readCard, hasCardDirectory, guarded } = require('./cards');
const { writeCard } = require('./job-cancel');
const failures = require('./route-failure');

const handlers = new Map(), active = new Map(), starting = new Map(), context = new AsyncLocalStorage();
const dir = path.join(stateDir, 'routes'), safe = /^[a-zA-Z0-9_-]{1,100}$/;
const pending = ['queued', 'running', 'waiting_quota', 'cancelling', 'cancel_requested'];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = value => createHash('sha256').update(value).digest('hex');
const now = () => new Date().toISOString();
const oneLine = text => String(text || '').replace(/[\r\n]+/g, ' ').trim();
const principal = () => require('./job-admission').principal(access);
const failure = failures.make;
const voting = args => !access.jobSession() && args.role === 'проверка' && (args.change || args.work && args.stage);
const voteOrder = ['deepseek', 'kimi', 'codex', 'antigravity'];

function taskClass(args, preferred) {
  if (args.change || args.role === 'проверка' && args.work && args.stage) return 'review_high';
  const cls = classify(preferred || (args.mode ? 'antigravity' : 'codex'), args);
  return cls === 'simple' && args.role === 'совет' ? 'advice' : cls;
}
function order(args, preferred, cls = taskClass(args, preferred)) {
  return [...new Set([preferred, ...(voting(args) ? voteOrder : ROUTES[cls])].filter(Boolean))];
}
function serverOf(id) { return Object.hasOwn(TABLE, id) ? id : members.adapters[members.adapterOf(id)]?.server; }
function folderOf(member) {
  const override = ['codex', 'claude', 'deepseek'].includes(member) && process.env['MOST_' + member.toUpperCase() + '_JOBS_DIR'];
  return override ? path.resolve(override) : path.join(stateDir, member === 'antigravity' ? 'jobs' : member + '-jobs');
}
function fileOf(member, id) {
  if (!safe.test(id || '')) throw Error('Некорректный номер поручения.');
  const folder = folderOf(member), bundle = path.join(folder, id, 'card.json');
  return fs.existsSync(bundle) ? bundle : path.join(folder, id + '.json');
}
function read(file) {
  if (!fs.existsSync(file)) return null;
  try { return readCard(file); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
function names(dir) {
  try { return fs.readdirSync(dir); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}
function cards(member) {
  const folder = folderOf(member);
  // Копии «<id>.conflict-…» от миграции состояния — не карточки (их пропускают и live-jobs, и dead-jobs);
  // иначе fileOf бросал «Некорректный номер поручения» на проверке лимита и ронял каждый маршрут участника.
  return names(folder).filter(n => safe.test(n.replace(/\.json$/, '')))
    .filter(n => n.endsWith('.json') || fs.existsSync(path.join(folder, n, 'card.json')))
    .map(n => read(fileOf(member, n.replace(/\.json$/, '')))).filter(j => j?.id);
}
// Номер из tag — подсказка только текущему процессу, до атомарной публикации
// он не попадает в маршрут. После перезапуска ищем карточку как прежде.
const publishing = new WeakMap();
function getCard(attempt, route) {
  if (!attempt.jobId && publishing.has(attempt)) {
    const id = publishing.get(attempt);
    const card = id && read(fileOf(attempt.member, id));
    return card?.routeId === route.id && card.requestId === attempt.requestId ? card : null;
  }
  return attempt.jobId ? read(fileOf(attempt.member, attempt.jobId))
    : cards(attempt.member).find(c => c.routeId === route.id && c.requestId === attempt.requestId);
}
const resultFile = (member, card) => card.resultFile || path.join(folderOf(member), card.id, 'result.txt');
const routeFile = id => path.join(dir, id + '.json');
const cancelled = route => fs.existsSync(routeFile(route.id) + '.cancel');
const ready = card => card && ['done', 'applied'].includes(card.status);
function cancelDelivered(route, id) {
  try { return JSON.parse(fs.readFileSync(routeFile(route.id) + '.cancel', 'utf8')).jobId === id; }
  catch { return false; }
}
const stored = () => names(dir).filter(n => /^[a-f0-9]{64}\.json$/.test(n)).map(n => read(path.join(dir, n))).filter(Boolean);
function save(route) {
  fs.mkdirSync(dir, { recursive: true });
  writeCard(routeFile(route.id), route);
}
function scenarioSender(scenario, route) {
  const client = route?.client || scenario.scenarioBy;
  if (!members.memberForClient(client)) throw Error('Отправитель сценария отсутствует в реестре.');
  const recorded = scenario.principal;
  const scenarioPrincipal = route?.principal || (['chat:' + client, 'guest:' + client].includes(recorded) ? recorded :
    (members.memberForClient(client).roles.conductor ? 'chat:' : 'guest:') + client);
  return { client, chat: true, scenarioPrincipal };
}
const requestKey = (source, preferred, who, requestId) => sha(JSON.stringify([source, preferred, who, requestId || randomUUID()]));
function matchesScenario(route, scenario) {
  return route?.source === 'scenario' && route.scenario?.scenario === scenario.scenario &&
    route.scenario?.scenarioBy === scenario.scenarioBy;
}
function scenarioRequest(scenario, requestId) {
  return requestId && stored().find(r => matchesScenario(r, scenario) && r.args.request_id === requestId);
}
function routeFor(id) {
  if (!safe.test(id || '')) return null;
  const route = read(routeFile(id));
  if (route) return route;
  for (const member of Object.keys(TABLE)) {
    const card = read(fileOf(member, id));
    if (card?.routeId && safe.test(card.routeId)) {
      const owner = read(routeFile(card.routeId));
      if (owner?.attempts.some(a => a.member === member && (a.jobId === id ||
          !a.jobId && card.routeProof === owner.hash && a.requestId === card.requestId))) return owner;
    }
  }
  return null;
}

function tag(card) {
  const route = context.getStore();
  if (!route || card.routeId || card.requestId !== route.attempts.at(-1)?.requestId) return;
  const attempt = route.attempts.at(-1);
  if (publishing.has(attempt)) publishing.set(attempt, card.id);
  card.routeId = route.id;
  card.routeOriginalId = route.originalId || card.id;
  card.routeProof = route.hash;
  card.taskClass = route.class;
  card.routeSelection = route.preferred === route.attempts.at(-1)?.member ? 'named' : 'auto';
  card.reroute = route.reroute;
  if (route.preferred !== route.attempts.at(-1)?.member) card.routeReplacement = true;
  if (route.continuation) card.continuedAfter = route.continuation;
  if (route.scenario) {
    const { scenario, scenarioKey, scenarioBy } = route.scenario;
    Object.assign(card, { scenario, scenarioKey, scenarioBy });
  }
  if (route.chain) Object.assign(card, route.chain);
  if (route.fallbackWord) card.fallbackWord = route.fallbackWord;
  if (card.role === 'проверка' && route.voteVersion) card.version = route.voteVersion;
  if (card.changeReview) card.change = card.changeReview.name;
  if (card.write) {
    route.baseline = require('./reroute-write').snapshot(card.folder);
    save(route);
  }
}
function lines(route) {
  return route.reroute.map(r => 'переброшено: ' + r.from + ' → ' + r.to + ', ' + r.reason + ', ' + r.at);
}
function usage(route) {
  const rows = route.attempts.flatMap(a => {
    const c = a.jobId && getCard(a, route);
    if (!c) return [];
    return [{ member: a.member, input: c.tokens?.tokens_in, output: c.tokens?.tokens_out,
      charsIn: c.chars_in, charsOut: c.chars_out, seconds: c.seconds ?? c.durationSec }];
  });
  if (!rows.length) return [];
  const fields = ['input', 'output', 'charsIn', 'charsOut', 'seconds'];
  const total = Object.fromEntries(fields.map(k => [k, rows.some(r => Number.isFinite(r[k])) ?
    rows.reduce((sum, r) => sum + (Number(r[k]) || 0), 0) : undefined]));
  const print = (title, value) => title + ' — токены ' + (value.input ?? '—') + '/' + (value.output ?? '—') +
    ', знаки ' + (value.charsIn ?? '—') + '/' + (value.charsOut ?? '—') + ', секунды ' + (value.seconds ?? '—');
  return [print('Вся цепочка', total), ...rows.map(r => print(r.member, r))];
}
function reply(route, message, error = false, details = false) {
  // Маршрут упал до первой попытки: поручения ещё нет, номер маршрута (64 знака) — не номер поручения. Отдаём понятный
  // отказ с участником и причиной; номер маршрута — отдельной строкой для диагностики.
  if (error && !route.originalId && route.id && !route.attempts?.length) {
    const who = route.preferred || route.order?.[0];
    let title = who;
    try { title = members.all().find(m => m.id === who)?.title || who; } catch { /* имя участника необязательно */ }
    const reason = oneLine(message).replace(/^никто не доступен:\s*$/, '') || 'причина не указана';
    return { isError: true, content: [{ type: 'text', text: ['ОТКАЗ' + (title ? ' (' + title + ')' : '') + ': поручение не отправлено — ' + reason,
      'маршрут: ' + route.id].join('\n') }] };
  }
  if (!details && error && message?.startsWith('никто не доступен:'))
    return { isError: true, content: [{ type: 'text', text: message }],
      ...(route.originalId ? { _meta: { routeJobId: route.originalId } } : {}) };
  const number = route.originalId || route.id;
  return { isError: error, content: [{ type: 'text', text: [number && 'Номер поручения: ' + number,
    ...lines(route), ...(route.reroute.length ? usage(route) : []),
    ...route.attempts.flatMap(a => a.dropped?.length ? ['Поля пропущены для ' + a.member + ' — ' + a.dropped.join(', ')] : []),
    message].filter(Boolean).join('\n') }] };
}
function decorate(result, route) {
  if (!route.reroute.length && route.source !== 'team') return result;
  const header = reply(route).content[0].text;
  const [first, ...rest] = result.content || [];
  return first?.type === 'text' ? { ...result, content: [{ ...first, text: header + '\n' + first.text }, ...rest] }
    : { ...result, content: [{ type: 'text', text: header }, ...(result.content || [])] };
}
function exhausted(route) {
  return 'никто не доступен: ' + route.attempts.map(x => x.member + ' — ' + x.reason +
    (Date.parse(x.reset) > Date.now() ? ', сброс ' + x.reset : '')).join('; ');
}
function quota(member, options) {
  // В гостевом процессе используем тот же индекс, что очередь адаптера.
  // Для нестандартного каталога сохраняем прямое чтение.
  let rows;
  if (access.guest()) {
    const store = require('./team-store');
    if (store.roots()[member] === folderOf(member)) {
      // Не публиковать из проверки квоты урезанную запись новой карточки без retry.
      const listed = store.listing(store.scan(member, false, { persist: false }));
      // Как у основного сервера, отдельная испорченная карточка не задаёт квоту.
      rows = listed.jobs;
    }
  }
  const mark = require('./quota-mark').blocked(rows || cards(member), options);
  return mark.blocked ? failure(mark.kind === 'balance' ? 'no_money' : 'quota', undefined, mark.reset) : null;
}
function pause(member, args, card) {
  const seat = members.receiver(member, members.all());
  if (seat?.state === 'paused' && seat.pause?.kind === 'manual') return true;
  const word = card?.fallbackWord || (args.owner && require('./fallback').session(args)?.active);
  return members.recipientPaused(member, word);
}
function capability(member, args, cls, named) {
  const seat = members.receiver(member, members.all());
  if (!seat) return 'нет получателя в реестре';
  const roles = members.effective(seat).roles;
  if (!roles.receives && member !== 'claude') return 'приём поручений выключен';
  if (member === 'qwen' && (args.write || args.full_access || args.fullAccess))
    return 'не поддерживается: qwen только читает';
  if ((args.write || args.full_access || args.fullAccess) && !roles.writer) return 'роль писателя не включена';
  if (member === 'qwen' && !named && !['simple', 'read'].includes(cls)) return 'Qwen только читает и отвечает на простые вопросы';
  return null;
}
function nextReader() {
  return ROUTES.read.find(m => m !== 'qwen' && !capability(m, {}, 'read') && !pause(m, {}) && !quota(m) &&
    access.allowed(m, m + '_send'));
}
function preflight(member, route) {
  const args = route.args, named = member === route.preferred;
  if (!access.allowed(member, member + '_send')) return failure('permission', 'нет права на отправку');
  const problem = capability(member, args, route.class, named);
  if (problem) return failure('unavailable', problem);
  if (pause(member, args, route)) return failure('paused');
  const cycle = require('./job-chain').routeRefusal(member, route.chain);
  if (cycle) return failure('lineage', cycle);
  if (member === 'qwen' && !named) {
    const reason = require('./local').autoRefusal(cards('qwen'));
    if (reason) return failure('unavailable', reason);
  }
  if (['run', 'write'].includes(route.class) && !members.effective(members.receiver(member, members.all())).roles.writer)
    return failure('unavailable', 'запуск и запись требуют допуска писателя');
  return args.force === true && named ? null : quota(member);
}

async function reserveVote(route, attempt) {
  const { repoRoot } = require('./paths');
  const lock = await locks.waitLock('team_repo', require('./paths').canon(repoRoot), {}, 8000);
  if (!lock.ok) throw Error('Ворота этапа заняты.');
  try {
    const gate = require('./stage-gate'), args = { ...route.args };
    if (attempt.member !== route.preferred) delete args.replaces;
    const bound = gate.routeStage(args);
    const reason = gate.routeVoteRefusal(args, attempt.member, route.id);
    if (reason) return failure('unavailable', reason);
    const family = members.receiver(attempt.member)?.family;
    const change = args.change && require('./change-review').record(args, stateDir, attempt.member);
    const version = bound && gate.routeVersion(bound.work, bound.stage);
    const keys = [bound && JSON.stringify([family, bound.work.name, bound.stage.id || bound.stage.title, version]),
      change && JSON.stringify([family, change.name, change.candidate])].filter(Boolean);
    if (stored().some(r => r.id !== route.id && !r.finishedAt &&
        r.attempts.some(a => !a.reason && a.voteKeys?.some(k => keys.includes(k)))))
      return failure('unavailable', 'семья уже заняла место проверки этой редакции');
    route.voteVersion = version;
    attempt.voteKeys = keys;
    save(route);
    return null;
  } finally { await lock.release(); }
}
const refusalFromReply = result => result?._meta?.routeFailure || null;
async function failureOf(card, member, args) {
  if (['done', 'applied', 'cancelled', 'stop_confirmed'].includes(card.status) || card.closedByWord ||
      ['timeout', 'parent', 'cancel', 'shutdown'].includes(card.stopReason)) return null;
  if (card.routeFailure && (card.routeFailure.kind !== 'provider_overload' || !pending.includes(card.status)))
    return card.routeFailure;
  if (card.errorKind === 'balance' || card.quotaReason === 'balance') return failure('no_money');
  if (card.errorKind === 'quota' || card.status === 'waiting_quota' ||
      card.retryKind === 'quota' && ['needs_decision', 'failed'].includes(card.status))
    return failure('quota', 'лимит исчерпан', require('./quota-mark').resetOf(card));
  if (['queued', 'running'].includes(card.status) && pause(member, args, card)) return failure('paused');
  if (card.status === 'queued') return args.force === true ? null : quota(member);
  if (['running', 'lost'].includes(card.status) && card.owner && await locks.ownerState(card.owner) === 'dead') {
    const pid = card.childPid || card.agyPid;
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); }
      catch (e) { if (e.code === 'ESRCH') return failure('exec_dead'); }
    }
  }
  return null;
}

let host, hostRestart, ownerPromise;
function recoverable(route) {
  if (!route.client || !route.hash || route.hash !== sha(JSON.stringify(route.args))) return false;
  if (route.chat && !members.all().some(m => m.id === route.client && m.state !== 'removed')) return false;
  const first = route.attempts.find(a => getCard(a, route));
  const card = first && getCard(first, route);
  if (route.fallbackWord) {
    const word = require('./user-word').mode();
    if (!word.active || word.entry?.id !== route.fallbackWord) return false;
  }
  if (!card) return route.chat === true && route.admittedSender === route.principal;
  if (card.routeProof !== route.hash || card.routeId !== route.id) return false;
  const { read, keyOf } = require('./job-admission');
  const record = read(stateDir, keyOf(stateDir, accountAdapter(first.member), route.principal, first.requestId));
  const sender = route.chain ? route.principal === 'job:' + route.chain.parentJob :
    card.from === (require('./job-identity').memberId(route.client) || route.client);
  return sender && (first.member === 'antigravity' || record?.committed && record.jobId === card.id) &&
    (route.chat || route.principal === 'chat:claude' || route.chain);
}
function bind(member, restart) {
  host = member;
  hostRestart = restart;
  // Активный маршрут ведёт drive, восстановление с диска — основной сервер.
  if (process.env.MOST_PROBE_ONLY === '1' || access.guest()) return;
  const scan = guarded(async () => {
    if (await require('./state-migration').awaitPrimary()) return;
    for (const route of stored()) {
      if (route.finishedAt || active.has(route.id)) continue;
      if (route.principal === principal() && route.chat === access.chatSession()) begin(route);
      else if (!access.guest() && recoverable(route))
        access.routeSender.run({ client: route.client, chat: route.chat, chain: route.chain, id: route.id }, () => begin(route));
    }
  });
  let scanning = false;
  setInterval(async () => {
    if (scanning) return;
    scanning = true;
    try { await scan(); } finally { scanning = false; }
  }, 2000).unref();
}
async function embeddedRestart(member) {
  if (!host || host === 'team') {
    ownerPromise ||= locks.startOwner({ version: require('../package.json').version, file: __filename });
    if (!(await ownerPromise).ok) throw Error('Не удалось открыть канал владельца маршрута.');
  }
  if (access.guest()) return null;
  hostRestart ||= require('./restart-hold').serverAsync(stateDir, host || 'team');
  await hostRestart.ready;
  return Object.assign(Object.create(hostRestart), { name: member });
}
function declare(member, name, schema, run) {
  if (name === member + '_status') schema.id = z.string().optional();
  handlers.set(member + '/' + name, { run, schema: z.object(schema) });
  return args => {
    if (name === member + '_send') return send(member, member, args).catch(e => reply({ attempts: [], reroute: [], originalId: args.id }, e.message, true));
    if (name === member + '_status' && args.id) return follow(args.id, args, () => invoke(member, 'result', args));
    if (name === member + '_result') return follow(args.id, args, () => run(args));
    if (name === member + '_cancel') return cancel(args.id, args, () => run(args));
    return run(args);
  };
}
async function ensureHandler(member, action) {
  const key = member + '/' + member + '_' + action;
  if (!handlers.has(key) || action === 'send' && starting.has(member)) {
    if (!starting.has(member)) starting.set(member,
      Promise.resolve().then(() => access.routeSender.exit(() => require('../servers/' + member + '/index.js').routeInit?.())));
    try { await starting.get(member); }
    catch (e) {
      if (action === 'send' || !handlers.has(key)) throw failures.error('launch', 'Сбой запуска сервера ' + member + ': ' + e.message);
    }
  }
  const handler = handlers.get(key);
  if (!handler) throw failures.error('launch', 'У ' + member + ' нет инструмента ' + action + '.');
  return handler;
}
async function invoke(member, action, args) {
  const handler = await ensureHandler(member, action);
  const parsed = handler.schema.parse(args);
  const route = context.getStore();
  if (action === 'send' && route?.source === 'team') {
    const attempt = route.attempts.at(-1);
    attempt.dropped = Object.keys(route.args).filter(k => !(k in parsed) && k !== 'reroute');
    save(route);
  }
  return handler.run(parsed);
}
function forAdapter(route, attempt) {
  const args = { ...route.args, request_id: attempt.requestId };
  if (route.defaultRole) args.role ??= route.defaultRole;
  if (attempt.member !== route.preferred) {
    if (route.preferred || route.attempts.some(a => a.jobId && a !== attempt)) {
      delete args.model; delete args.effort; delete args.force; delete args.continue_id;
    }
    if (route.vote) delete args.replaces;
    if (attempt.member === 'antigravity') {
      args.mode = args.file && route.class === 'text' ? 'edit' : args.file ? 'review' : route.class === 'text' ? 'text' : undefined;
    } else {
      if (args.file) args.files = [...(args.files || []), { path: args.file, lines: args.lines }];
      if (args.refs) args.files = [...(args.files || []), ...args.refs];
    }
  }
  if (attempt.member === 'antigravity' && attempt.member !== route.preferred && args.role === 'проверка') {
    args.mode = 'review';
    if (!args.file && args.text === undefined) args.text = 'Материалы проверки перечислены в поручении.';
  }
  if (route.continuation) {
    args.folder = route.continuation.folder;
    args.task += '\n\nПродолжение после ' + route.continuation.member + '. Частичный результат и изменённые файлы: ' + route.continuation.file;
  } else if (route.args.continue_id && !args.continue_id) {
    args.task += '\n\nПродолжение после ' + route.preferred + ' (поручение ' + route.args.continue_id + '). Начните новый сеанс.';
    const previous = safe.test(route.args.continue_id) && read(fileOf(route.preferred, route.args.continue_id));
    const sender = require('./job-identity').memberId(access.client()) || access.client();
    if (previous && previous.from === sender && (previous.parentJob || null) === (route.chain?.parentJob || null) &&
        (!previous.ownerLabel || previous.ownerLabel === args.owner)) {
      try {
        const material = fs.realpathSync(resultFile(route.preferred, previous));
        if (require('./paths').isInsideReal(material, folderOf(route.preferred)))
          args.task += '\n\nРезультат предыдущего шага (материал):\n' + fs.readFileSync(material, 'utf8');
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
  }
  return args;
}
async function patch(member, id, update) {
  const lock = await locks.waitLock(require('./job-cancel').jobLock(accountAdapter(member)), id, { jobId: id }, 8000);
  if (!lock.ok) throw Error('Карточка занята: ' + id);
  try {
    const file = fileOf(member, id), card = read(file);
    if (!card) throw Error('Карточка исчезла: ' + id);
    update(card);
    writeCard(file, card);
  } finally { await lock.release(); }
}
function accountAdapter(member) {
  return Object.keys(members.adapters).find(adapter => members.adapters[adapter].server === member);
}
function finish(route, error = null, response = undefined) {
  Object.assign(route, { finishedAt: now(), status: error || response?.isError ? 'failed' : 'done', error, response });
  delete route.baseline;
  save(route);
  require('./write-lock').releaseHandoff(route.id);
}
async function retire(route, attempt, card, reason) {
  const handoff = require('./reroute-write');
  let retired = false;
  try {
    if (card.write) {
      await patch(attempt.member, card.id, current => {
        card = current;
        if (!ready(current) && pending.includes(current.status)) current.routeStopping = true;
      });
    }
    if (ready(card)) return false;
    if (card.write && card.status === 'running' && (card.childPid || card.agyPid)) await handoff.stop(card);
    else if (['queued', 'running'].includes(card.status) && !['exec_dead', 'owner_dead'].includes(reason.kind) &&
        !(reason.kind === 'launch' && card.status === 'queued'))
      await invoke(attempt.member, 'cancel', { id: card.id, owner: route.args.owner });
    card = getCard(attempt, route);
    if (ready(card)) return false;
    if (card.write || ['exec_dead', 'owner_dead'].includes(reason.kind) || card.stopUnconfirmed) await handoff.stop(card);
  } catch (e) {
    if (ready(getCard(attempt, route))) return false;
    throw e;
  }
  await patch(attempt.member, card.id, current => {
    if (ready(current)) return;
    if (current.closedByWord || current.stopReason === 'parent') throw Error('Поручение остановлено до переброски.');
    if (current.write) {
      if (current.startedAt && (current.childPid || current.fullAccessApplied || current.writes?.length || current.writeCheck?.changed?.length)) {
        route.continuation = handoff.saveHandoff(route, attempt, current);
        current.partialHandoff = route.continuation;
        save(route);
      }
      require('./write-lock').reserveHandoff(current, route.id);
    }
    current.status = 'failed';
    failures.record(current, reason);
    if (reason.kind === 'quota') current.lastQuotaAt ||= now();
    current.finishedAt ||= now();
    if (current.write) {
      current.stopConfirmed = { at: now(), basis: 'проверено отсутствие процессов поручения' };
      delete current.stopUnconfirmed;
      delete current.treeWarning;
      delete current.routeStopping;
      current.holdsFolder = false;
    }
    retired = true;
  });
  return retired;
}
function begin(route) {
  if (active.has(route.id)) return active.get(route.id);
  let answer;
  const first = new Promise(resolve => { answer = resolve; });
  active.set(route.id, first);
  const work = Promise.resolve().then(() => route.source === 'scenario'
    ? access.routeSender.run(scenarioSender(route.scenario, route), () => drive(route, answer)) : drive(route, answer));
  void work.catch(e => answer(reply(route, oneLine(e.message), true))).finally(() => active.delete(route.id));
  return first;
}
async function drive(route, answer) {
  const lock = await locks.tryLock('route', route.id, { jobId: route.id });
  if (!lock.ok) return answer(reply(route, 'Поручение уже обрабатывается.'));
  try {
    route = read(routeFile(route.id)) || route;
    if (route.finishedAt) return answer(await current(route, {}));
    let reported = false;
    for (const member of route.order) {
      if (cancelled(route)) throw Error('Поручение отменено.');
      let attempt = route.attempts.find(a => a.member === member);
      const resumed = Boolean(attempt);
      if (attempt?.reason) continue;
      if (!attempt) {
        const previous = route.attempts.at(-1);
        const suffix = ':reroute-' + route.attempts.length;
        const requestId = route.requestId ||= route.args.request_id || 'auto-' + randomUUID();
        const digest = '-' + sha(requestId).slice(0, 16);
        const base = requestId.length + suffix.length <= 200 ? requestId :
          requestId.slice(0, 200 - suffix.length - digest.length) + digest;
        attempt = { member, requestId: previous ? base + suffix : requestId, at: now() };
        let before = preflight(member, route);
        route.attempts.push(attempt);
        if (!before && route.vote) before = await reserveVote(route, attempt);
        if (before) { Object.assign(attempt, before); save(route); continue; }
        if (previous?.reason && (route.args.reroute !== false || route.preferred)) {
          const from = route.attempts.findLast(a => a.jobId && a.reason) || previous;
          route.reroute.push({ from: from.member, to: member, reason: from.reason, at: now() });
        }
        save(route);
      }
      // У новой попытки ещё нет карточки. Не перечитывать всё хранилище
      // до вызова адаптера и на каждом тике ожидания публикации.
      if (!resumed && access.guest()) publishing.set(attempt, null);
      let card = getCard(attempt, route), result, settled = !!card;
      if (resumed && !card) {
        const reason = preflight(member, route);
        if (reason) { Object.assign(attempt, reason); save(route); continue; }
      }
      let launchRefusal;
      if (card?.status === 'queued') {
        try { await ensureHandler(member, 'send'); }
        catch (e) { launchRefusal = failure('launch', e.message); }
      }
      if (!card) void context.run(route, () => invoke(member, 'send', forAdapter(route, attempt))).then(
        r => { result = r; settled = true; },
        e => { result = failures.attach({ isError: true, content: [{ type: 'text', text: e.message }] }, e); settled = true; });
      while (true) {
        card = getCard(attempt, route);
        if (card && !attempt.jobId) {
          attempt.jobId = card.id;
          route.originalId ||= card.id;
          save(route);
          if (route.reroute.length && !route.notified) {
            route.notified = true;
            save(route);
            void require('./notify').notify('Поручение переброшено', lines(route).at(-1));
          }
          for (const prior of route.attempts.filter(a => a.jobId && a.reason)) {
            await patch(prior.member, prior.jobId, c => {
              c.status = 'rerouted';
              c.reroute = route.reroute;
              c.routedTo = { id: card.id, member };
              delete c.retry; delete c.nextAttemptAt;
            });
          }
        }
        if (cancelled(route)) {
          if (!card && !settled) { await sleep(100); continue; }
          if (card && pending.includes(card.status) && !attempt.cancelSentAt && !cancelDelivered(route, card.id)) {
            await invoke(member, 'cancel', { id: card.id, owner: route.args.owner });
            attempt.cancelSentAt = now();
          }
          if (card && pending.includes(getCard(attempt, route).status)) { await sleep(250); continue; }
          if (card) {
            finish(route);
            return answer(await current(route, {}));
          }
          throw Error('Поручение отменено.');
        }
        const reason = card ? await failureOf(card, member, member === route.preferred ? route.args : { ...route.args, force: false }) ||
            (card.status === 'queued' ? launchRefusal : null)
          : settled && refusalFromReply(result);
        if (reason) {
          if (card && !await retire(route, attempt, card, reason)) {
            finish(route);
            return answer(await current(route, {}));
          }
          Object.assign(attempt, reason);
          save(route);
          if (route.args.reroute === false) throw Error(exhausted({ attempts: [attempt] }));
          break;
        }
        if (card && !pending.includes(card.status)) {
          finish(route);
          return answer(decorate(result || await invoke(member, 'result', { id: card.id, owner: route.args.owner }), route));
        }
        if (card?.status === 'running' && card.owner && await locks.ownerState(card.owner) === 'dead') {
          const answerResult = await invoke(member, 'result', { id: card.id, owner: route.args.owner });
          if (getCard(attempt, route).status !== 'running') continue;
          finish(route, null, answerResult);
          return answer(decorate(answerResult, route));
        }
        if (settled && !card) {
          finish(route, null, result);
          return answer(decorate(result, route));
        }
        if (card && settled && !reported) {
          answer(decorate(result || await invoke(member, 'result', { id: card.id, owner: route.args.owner }), route));
          reported = true;
        }
        await sleep(250);
      }
    }
    throw Error(exhausted(route));
  } catch (e) {
    finish(route, oneLine(e.message));
    return answer(reply(route, route.error, true));
  } finally { await lock.release(); }
}
// MCP передаёт JSON. Порядок свойств не меняет запрос, порядок элементов массива важен.
function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]));
}
async function send(source, preferred, args, { background = false, scenario, canStart, restoring } = {}) {
  if (args.request_id !== undefined && !/^[A-Za-z0-9_.:-]{1,200}$/.test(args.request_id)) throw Error('Недопустимый request_id.');
  const sender = source === 'scenario' && scenarioSender(scenario);
  const who = sender ? sender.scenarioPrincipal : principal();
  // Повтор после обрыва MCP из того же поручения Kimi получает тот же
  // request_id. Для намеренного нового поручения можно задать другой ключ.
  let automaticKey = false;
  if (!sender && who.startsWith('job:') &&
      members.adapterOf(require('./job-identity').currentJob()?.member) === 'kimi-cli') {
    const { request_id, ...payload } = args;
    const sorted = ordered(payload);
    const automatic = 'kimi-' + sha(JSON.stringify([who, source, preferred, sorted]));
    automaticKey = request_id === undefined || request_id === automatic;
    if (automaticKey) args = { ...sorted, request_id: automatic };
  }
  const id = requestKey(source, preferred, who, args.request_id);
  const hash = sha(JSON.stringify(args));
  const lock = await locks.waitLock('route_request', id, {}, 8000);
  if (!lock.ok) throw Error('Запрос уже обрабатывается.');
  let route, duplicate;
  try {
    if (canStart && !canStart()) return null;
    route = read(routeFile(id)) || (sender && restoring && scenarioRequest(scenario, args.request_id));
    duplicate = Boolean(route);
    if (duplicate && !sender && who.startsWith('job:')) require('./job-chain').senderJob();
    if (route && route.hash !== hash) throw Error('REQUEST_ID_CONFLICT: запрос с этим номером уже использован.');
    if (!route) {
      let cls = taskClass(args, preferred);
      let defaultRole;
      const mode = args.rezhim || args.mode;
      const edit = mode === 'edit' || mode === 'pravka' || (!mode && preferred === 'antigravity' && (args.file || args.fayl));
      if (cls === 'write' && preferred && !args.role && !args.write && !args.full_access && !args.fullAccess && !edit) {
        const seat = members.effective(members.receiver(preferred, members.all()));
        if (seat && (seat.adapter === 'kimi-cli' || !seat.roles.writer)) {
          // Именной вызов читателя без записи остаётся советом. Для Kimi сохраняем этот договор и после выдачи writer.
          // Подставляем роль как для выбора маршрута, так и для выбора модели в адаптере.
          defaultRole = 'совет';
          cls = taskClass({ ...args, role: defaultRole }, preferred);
        }
      }
      const fallback = args.owner && require('./fallback').session(args);
      route = { id, source, preferred, principal: who, client: sender ? sender.client : access.client(), chat: sender ? sender.chat : access.chatSession(), hash, args, class: cls,
        defaultRole,
        vote: Boolean(voting(args)), chain: sender ? undefined : require('./job-chain').captureRoute(),
        fallbackWord: fallback?.active ? fallback.entry.id : undefined,
        order: args.reroute === false && preferred ? [preferred] : order(args, preferred, cls),
        attempts: [], reroute: [], startedAt: now(), scenario };
      if (route.chat) route.admittedSender = who;
      save(route);
    }
  } finally { await lock.release(); }
  if (background) {
    if (!route.finishedAt) void begin(route);
    return route.id;
  }
  const result = await (route.finishedAt || route.originalId ? current(route, { ...args, sending: !duplicate }) : begin(route));
  if (!automaticKey || !duplicate) return result;
  const original = route.originalId || read(routeFile(id))?.originalId;
  if (!original) return result;
  const notice = 'возвращено прежнее поручение ' + original + ' (те же аргументы в том же поручении)';
  return { ...result, content: [...result.content, { type: 'text', text: notice }] };
}
async function cancelScenario(scenario, spec, member) {
  const id = typeof spec === 'string' ? spec : spec.jobId;
  let route;
  if (id) {
    route = read(routeFile(id));
    if (!matchesScenario(route, scenario)) throw Error('Маршрут поручения сценария не найден.');
  } else {
    const sender = scenarioSender(scenario);
    const key = requestKey('scenario', member, sender.scenarioPrincipal, spec.requestId);
    const lock = await locks.waitLock('route_request', key, {}, 8000);
    if (!lock.ok) throw Error('Отправка поручения сценария ещё идёт.');
    try { route = read(routeFile(key)) || scenarioRequest(scenario, spec.requestId); }
    finally { await lock.release(); }
    if (!route) return null;
  }
  const result = await access.routeSender.run(scenarioSender(scenario, route), () => cancel(route.id, {}, () => null));
  if (result?.isError && !routeFor(route.id)?.finishedAt) throw Error(oneLine(result.content?.[0]?.text));
  return route.id;
}
function scenarioStopState(id) {
  const route = read(routeFile(id));
  if (!route) return { confirmed: false, reason: 'маршрут поручения не найден' };
  if (!route.finishedAt) return { confirmed: false, reason: 'поручение ещё не завершилось' };
  for (const attempt of route.attempts) {
    const card = getCard(attempt, route);
    if (card && (pending.includes(card.status) || card.stopUnconfirmed || ['stop_unconfirmed', 'delivery_unclear', 'needs_decision'].includes(card.status)))
      return { confirmed: false, reason: route.error || 'остановка поручения ' + card.id + ' не подтверждена' };
  }
  return { confirmed: true, status: route.status };
}
async function current(route, args) {
  if (route.error) {
    if (route.originalId && !args.sending) {
      const last = route.attempts.findLast(a => a.jobId);
      const native = last && await invoke(last.member, 'result', { ...args, owner: args.owner || route.args.owner, id: last.jobId, wait_sec: 0 });
      return reply(route, [route.error, ...(native?.content || []).filter(c => c.type === 'text').map(c => c.text)].join('\n'), true, true);
    }
    return reply(route, route.error, true);
  }
  if (route.response) return decorate(route.response, route);
  const last = route.attempts.at(-1);
  if (!last?.jobId || last.reason) return reply(route, 'Поручение передаётся исполнителю.');
  const full = args.full ?? (last.member === 'antigravity' && route.source !== 'antigravity');
  return decorate(await invoke(last.member, 'result', {
    ...args, owner: args.owner || route.args.owner, id: last.jobId, full, wait_sec: 0,
  }), route);
}
function rawResult(args, action) {
  if (!safe.test(args.id || '')) throw Error('Поручение команды не найдено.');
  const participants = Object.keys(TABLE);
  let member = participants.find(m => fs.existsSync(fileOf(m, args.id)));
  if (!member && action === 'result') {
    // Только точный запрос по номеру. Поиск карточек маршрута и отмена остаются без ожидания.
    const bundles = participants.filter(m => hasCardDirectory(path.join(folderOf(m), args.id, 'card.json')));
    if (bundles.length === 1) member = bundles[0];
  }
  if (!member) throw Error('Поручение команды не найдено.');
  return invoke(member, action, args);
}
async function unavailableQueue(jobs, mutate) {
  for (const job of jobs.filter(j => j.routeId && j.status === 'queued')) {
    await mutate(job.id, card => {
      if (card.status !== 'queued') return false;
      card.status = 'failed';
      failures.record(card, failure('launch'));
      card.finishedAt = now();
    });
  }
}
function poll(id) {
  const route = routeFor(id);
  if (!route) return { terminal: true, status: 'lost', error: 'маршрут поручения не найден' };
  if (!route.finishedAt) return { terminal: false };
  const last = route.attempts.at(-1), card = last?.jobId && getCard(last, route);
  if (!card && cancelled(route) && scenarioStopState(route.id).confirmed) return { terminal: true, status: 'cancelled' };
  if (route.error || !card) return { terminal: true, status: 'failed', error: route.error || oneLine(route.response?.content?.[0]?.text) };
  const file = resultFile(last.member, card), exists = fs.existsSync(file);
  const chain = route.attempts.flatMap(a => a.jobId ? [getCard(a, route)] : []).filter(Boolean);
  const sum = key => chain.some(c => Number.isFinite(c[key])) ? chain.reduce((total, c) => total + (c[key] || 0), 0) : undefined;
  const tokens = chain.reduce((total, c) => require('./usage').addTokens(total, c.tokens), null);
  return { terminal: true, status: card.status === 'applied' ? 'done' : card.status, member: last.member,
    memberJobId: card.id, resultFile: exists ? file : undefined, text: exists ? fs.readFileSync(file, 'utf8') : undefined,
    error: card.error, seconds: sum('seconds'), chars_in: sum('chars_in'), chars_out: sum('chars_out'), tokens };
}
function resolvedReview(id) {
  const route = routeFor(id);
  if (!route?.finishedAt || route.error || !route.reroute.length) return null;
  const last = route.attempts.at(-1), card = last?.jobId && getCard(last, route);
  if (!card || card.status !== 'done' || card.role !== 'проверка' || card.parentJob) return null;
  const who = members.receiver(last.member, members.all())?.id;
  return who ? { id: card.id, who } : null;
}
function unavailableReviewers(work, stage, version) {
  const unavailable = new Map(), gate = require('./stage-gate');
  const kinds = ['quota', 'no_money', 'paused', 'launch', 'exec_dead', 'owner_dead', 'auth', 'model_unavailable',
    'provider_overload', 'context_overflow'];
  for (const name of names(dir).filter(n => /^[a-f0-9]{64}\.json$/.test(n))) {
    const r = read(path.join(dir, name));
    if (r?.args?.work !== work.name || ![stage.id, stage.title].includes(r.args.stage) ||
        r.args.role !== 'проверка' || r.principal.startsWith('job:') || !gate.hasVersion(r.args.task, version)) continue;
    for (const a of r.attempts.filter(a => a.jobId && a.reason && kinds.includes(a.kind))) {
      const m = members.receiver(a.member, members.all());
      if (m) unavailable.set(m.family, { who: m.id, job_id: a.jobId, route_id: r.id, reason: a.reason });
    }
  }
  return unavailable;
}
async function follow(id, args, other) {
  let route = routeFor(id);
  if (!route) return other();
  const end = Date.now() + (args.wait_sec || 0) * 1000;
  while (!route.finishedAt && Date.now() < end) {
    await sleep(200);
    route = read(routeFile(route.id)) || route;
  }
  return current(route, args);
}
async function cancel(id, args, other) {
  const route = routeFor(id);
  if (!route) return other();
  const last = route.attempts.at(-1), card = last && getCard(last, route);
  if (access.jobSession()) {
    const original = route.originalId || card?.id;
    if (!original) throw Error('У подпоручения ещё нет подтверждённого номера.');
    require('./job-chain').assertDescendant(original);
  }
  if (route.principal !== principal()) throw Error('Отмена доступна отправителю поручения.');
  if (route.finishedAt) return current(route, args);
  if (card && !last.reason) {
    const outcome = await invoke(last.member, 'cancel', { id: card.id, owner: args.owner || route.args.owner });
    if (outcome.isError) return outcome;
    writeCard(routeFile(route.id) + '.cancel', { at: now(), jobId: card.id });
    return decorate(outcome, route);
  }
  fs.writeFileSync(routeFile(route.id) + '.cancel', now());
  return reply(route, 'Отмена поручения запрошена.');
}

const fields = {
  ...require('./stage-schema').send, to: z.string().optional(), task: z.string().min(1), folder: z.string().optional(),
  text: z.string().optional(), file: z.string().optional(), lines: z.string().optional(), refs: z.array(z.string()).optional(),
  files: z.array(z.union([z.string(), z.object({ path: z.string(), lines: z.string().optional() })])).optional(),
  mode: z.enum(['edit', 'review', 'text']).optional(), model: z.string().optional(), effort: z.string().optional(),
  level: z.enum(['fast', 'normal', 'strong']).optional(), schema: z.record(z.unknown()).optional(),
  write: z.boolean().optional(), full_access: z.boolean().optional(), fullAccess: z.boolean().optional(),
  continue_id: z.string().optional(), change: z.string().optional(), owner: z.string().optional(),
  work: z.string().optional(), stage: z.string().optional(), profile: z.string().optional(), force: z.boolean().optional(),
  request_id: z.string().optional(), reroute: z.boolean().optional(),
};
function tools(server, member) {
  if (member !== 'team') return;
  const register = (name, title, schema, run) => {
    if (!access.offered(member, name)) return;
    server.registerTool(name, { title, description: title, inputSchema: require('./schema').compatible(schema) }, async args => {
      try {
        const hold = await require('./state-migration').awaitPrimary();
        if (hold) throw Error(hold);
        access.guard(member, name, args);
        return await run(args);
      } catch (e) { return { isError: true, content: [{ type: 'text', text: e.message }] }; }
    });
  };
  const common = Object.fromEntries(['task', 'text', 'files', 'folder', 'role', 'write', 'full_access', 'level',
    'model', 'work', 'stage', 'change', 'request_id', 'reroute', 'to'].map(key => [key, fields[key]]));
  register('team_send', 'Поручить подходящему участнику', common, args => {
    const { to, fullAccess, ...request } = args;
    if (fullAccess !== undefined) request.full_access ??= fullAccess;
    const preferred = to && serverOf(to);
    if (to && !preferred) throw Error('Неизвестный участник: ' + to);
    return send('team', preferred, request);
  });
  if (member === 'team') {
    register('team_result', 'Получить результат поручения команды', {
      id: z.string(), wait_sec: z.number().int().min(0).max(40).optional(), from_char: z.number().int().min(0).optional(),
    }, args => follow(args.id, args, () => rawResult(args, 'result')));
    register('team_cancel', 'Отменить поручение команды', { id: z.string() },
      args => cancel(args.id, args, () => rawResult(args, 'cancel')));
  }
}

module.exports = { fields, tools, declare, bind, embeddedRestart, tag, order, taskClass, nextReader, quota,
  failureOf, refusalFromReply, exhausted, send, follow, poll, cancel, invoke, cards, routeFor, resultFile,
  cancelScenario, scenarioStopState, resolvedReview, unavailableReviewers, unavailableQueue, dispatch: () => context.getStore() };
