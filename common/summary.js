'use strict';
const fs = require('fs'), path = require('path');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const short = (s, n) => String(s || '').replace(/\s+/g, ' ').slice(0, n);
function title(value) { return value.title || (value.name === 'trio-v2' ? 'Связка четырёх: 8 пунктов запроса' : value.name); }
function label(value) { return value.title ? value.title + ' (' + value.name + ')' : title(value); }
const changeTitle = value => value.title || value.name;
function localTime(value) { const d = new Date(value); return Number.isFinite(d.getTime()) ? d.toLocaleString('ru-RU', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : 'время неизвестно'; }
function mergedLine(root, merged) {
  const timed = merged.map(card => {
    let at = card.mergedAt, source = 'слияние';
    if (!Number.isFinite(Date.parse(at))) {
      at = null; source = 'время коммита';
      if (/^[a-f0-9]{40}$/i.test(card.candidate || '')) try {
        at = require('./team-git').git(root, ['show', '-s', '--format=%cI', card.candidate, '--'], { recoverIndex: false, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      } catch {}
    }
    return { card, at, source, time: Date.parse(at) };
  });
  const known = timed.filter(v => Number.isFinite(v.time)).sort((a, b) => b.time - a.time || a.card.name.localeCompare(b.card.name));
  const unknown = timed.length - known.length, last = known[0];
  return 'Изменения: слито: ' + merged.length + (last ? ', последнее' + (unknown ? ' с известным временем' : '') + ' ' + short(changeTitle(last.card), 65) + ' ' + (last.card.candidate || '').slice(0, 8) + ' · ' + last.source + ' ' + localTime(last.at) : '') +
    (unknown ? '; время неизвестно: ' + unknown : '');
}
function grokText(c) {
  return ['design', 'verdict'].map(phase => {
    const v = c[phase === 'design' ? 'grokDesign' : 'grokVerdict'];
    // team-v18: Grok на месте выпавшего обязательного выполняет и совещательный запрос этой редакции.
    const slot = c.request ? require('./team-seats').grokSlotVote(c, phase) : null;
    if (slot && (!v || !require('./grok-gate').bound(v, c, phase))) return 'на месте ' + slot.replaces + ': ' + slot.decision;
    if (!v || !require('./grok-gate').bound(v, c, phase)) return 'не запрошен';
    return v.decision || ({ running: 'ждём ответ', queued: 'ждём ответ', delivery_unclear: 'ждём ответ', failed: 'отказ', lost: 'потеряно', cancelled: 'отменено локально', stop_unconfirmed: 'остановка не подтверждена', cancel_requested: 'запрошена отмена' }[v.status]) || v.status;
  }).join(' / ');
}
// team-v62: нелатинская/незарегистрированная работа роли «совет» принимается ярлыком без привязки к воротам. Её имя
// (workLabel) хранится в карточке; сводка и *_result показывают «работа: <имя> (без привязки)». Привязка зарегистрированных
// работ к приёмке идёт отдельно (job.work / job.stage) и этим ярлыком не затрагивается.
function workLabelLine(job) { return job && job.workUnbound && job.workLabel ? 'работа: ' + job.workLabel + ' (без привязки)' : null; }
function workTitle(name) {
  if (!/^[a-z0-9-]{1,40}$/.test(name || '')) return name || 'не указана';
  try { return title(read(path.join(require('./paths').repoRoot, 'works', name + '.json'))); }
  catch { return title({ name }); }
}
function loadLine(state, jobs) {
  let c; try { c = read(path.join(state, 'claude-quota.json')); } catch {}
  const fresh = c?.window_h === 5 && Date.now() - Date.parse(c.taken_at) < 18000000;
  const recent = who => (jobs[who] || []).filter(j => !j.archived && Date.parse(j.startedAt) > Date.now() - 18000000);
  return 'Нагрузка за 5 ч: ' + require('./members').active().filter(m => m.roles.conductor || require('./members').effective(m).roles.receives).map(m => {
    if (m.roles.conductor) return m.title + ' Desktop — ' + (fresh ? c.calls + ' обращений, перечитано ' + (c.reread / 1e6).toFixed(1) + ' млн' : 'нет замера за 5 ч');
    const rows = recent(m.id);
    if (m.adapter === 'local-http') {
      const tokens = rows.reduce((total, job) => require('./usage').addTokens(total, job.tokens), null);
      return m.title + ' — ' + rows.length + ' поручений' + (tokens ? ', токены: вход ' + (tokens.tokens_in ?? '—') +
        (tokens.tokens_cached === undefined ? '' : ' (из кэша ' + tokens.tokens_cached + ')') + ', выход ' + (tokens.tokens_out ?? '—') : '');
    }
    return m.title + ' — ' + rows.length + ' поручений' + (m.adapter === 'agy-cli' ? ', ' + (rows.reduce((n, j) => n + (Number(j.usage?.total_tokens) || 0), 0) / 1e6).toFixed(2) + ' млн токенов' : '');
  }).join('; ') + '.' + (fresh && c.reread > 50000000 ? '\nClaude перегружен: отдавайте чтение и ревью помощникам' : '');
}
function modelDifferences(who, jobs, compact = false) {
  const { difference } = require('./provenance');
  const rows = jobs.filter(j => !j.archived && difference(j))
    .sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt));
  if (!rows.length) return [];
  return (compact ? rows.slice(0, 1) : rows).map(j => who + ' ' + j.id.slice(0, 8) + ' · ' + difference(j) +
    (compact && rows.length > 1 ? ' · ещё ' + (rows.length - 1) + ' (full=true)' : ''));
}
function routineLines(jobs, now = Date.now(), { compact = false } = {}) {
  const day = 86400000;
  const windows = [1, 7].map(days => ({ days, qwen: 0, named: new Map(), auto: 0, input: 0, output: 0, unknown: 0 }));
  const routes = new Map(), seen = new Set();
  for (const [member, cards] of Object.entries(jobs)) for (const card of cards ?? []) {
    const key = member + '/' + card.id;
    const time = Date.parse(member === 'qwen' ? card.finishedAt || card.finalizedAt || card.startedAt :
      card.startedAt || card.createdAt || card.created_at);
    if (!(time > now - 7 * day && time <= now) || seen.has(key)) continue;
    if (member === 'qwen' && !['done', 'applied'].includes(card.status)) continue;
    seen.add(key);
    let taskClass = card.taskClass, selection = card.routeSelection;
    if ((!taskClass || !selection) && card.routeId) {
      if (!routes.has(card.routeId)) {
        let route;
        try { route = require('./reroute').routeFor(card.routeId); } catch {}
        routes.set(card.routeId, route);
      }
      const route = routes.get(card.routeId);
      if (route?.attempts.some(a => a.jobId === card.id && a.member === member)) {
        taskClass ||= route.class;
        selection ||= route.preferred === member ? 'named' : 'auto';
      }
    }
    if (!['simple', 'read'].includes(taskClass)) continue;
    if (member !== 'qwen' && !['named', 'auto'].includes(selection)) continue;
    for (const row of windows) {
      if (!(time > now - row.days * day)) continue;
      if (member === 'qwen') { row.qwen++; continue; }
      if (selection === 'auto') row.auto++;
      else row.named.set(member, (row.named.get(member) || 0) + 1);
      const { tokens_in: input, tokens_out: output } = card.tokens || require('./usage').genericTokens(card.usage) || {};
      if (Number.isFinite(input)) row.input += input;
      if (Number.isFinite(output)) row.output += output;
      if (!Number.isFinite(input) || !Number.isFinite(output)) row.unknown++;
    }
  }
  if (compact) {
    const [today, week] = windows, count = key => today[key] + '/' + week[key];
    const named = [...week.named.keys()].sort().map(member => member + ' ' + (today.named.get(member) || 0) + '/' + week.named.get(member));
    return ['Рутина за сутки / 7 суток · Qwen ' + count('qwen') + ' · по названию: ' + (named.join(', ') || '0/0') +
      ' · авто ' + count('auto') + ' · облачные токены вх/вых ' + today.input + '/' + today.output + ' и ' + week.input + '/' + week.output +
      ' · токены неизвестны: ' + count('unknown')];
  }
  return windows.map(row => 'Рутина за ' + (row.days === 1 ? 'сутки' : '7 суток') + ' · Qwen выполнила ' + row.qwen +
    ' · в облако по названию: ' + ([...row.named].sort().map(([member, count]) => member + ' ' + count).join(', ') || '0') +
    ' · автовыбор: ' + row.auto + ' · облачные токены вход/выход: ' + row.input + '/' + row.output +
    ' · токены неизвестны: ' + row.unknown);
}
function settings({ row = false } = {}) {
  const d = require('./deploy'), cc = require('./client-configs'), entries = [];
  for (const file of d.configPaths()) {
    try {
      const c = d.snapshot(file).config;
      for (const n of require('./members').installedServers) entries.push({ name: 'Claude ' + file + ' / ' + n, arg: c.mcpServers?.[n]?.args?.[0] });
    } catch (e) { entries.push({ name: 'Claude ' + file, error: e.code === 'ENOENT' ? 'отсутствует' : 'ошибка чтения' }); }
  }
  for (const { file, kind } of cc.paths().filter(p => p.kind !== 'permissions')) {
    try {
      const s = d.snapshot(file), servers = kind === 'codex' ? cc.block(s.text).parsed.root.mcp_servers : kind === 'dsh' ? require('./dsh-config').connections(s.text).mcpServers : s.config.mcpServers;
      for (const n of require('./members').installedServers) {
        const entry = servers?.[n], wrong = kind === 'dsh' && entry && !require('./ownership').own(entry, n, require('./paths').repoRoot);
        entries.push({ name: kind + '/' + n, arg: wrong ? undefined : entry?.args?.[0], error: kind === 'dsh' ? (wrong ? 'подключение указывает не на ту установку' : entry ? undefined : 'подключение сервера отсутствует') : undefined });
      }
    } catch (e) { entries.push({ name: kind, error: kind === 'dsh' ? (e.code === 'ENOENT' ? 'файла нет' : 'файл не разобран: ' + e.message) : 'не подключён или ошибка чтения' }); }
  }
  const release = e => e.arg && /[\\/]live[\\/]([a-f0-9]{40})[\\/]servers[\\/]/.exec(e.arg)?.[1];
  const counts = new Map(); for (const e of entries) { const r = release(e); if (r) counts.set(r, (counts.get(r) || 0) + 1); }
  const main = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  const aligned = main && entries.every(e => release(e) === main);
  const text = aligned ? 'Все подключения → ' + main.slice(0, 8) :
    'Расхождения подключений: ' + entries.filter(e => !main || release(e) !== main).map(e => e.name + ' → ' + (release(e)?.slice(0, 8) || e.error || 'не подключён')).join('; ');
  return row ? { text, priority: aligned ? 2 : undefined } : text;
}
// Необязательные записи снимаются целиком; обязательные могут превышать бюджет.
function fit(rows, budget = 3000) {
  // Блок самой свежей работы (наибольший updated) вытесняется последним: полный состав и прочие работы
  // сворачиваются раньше него (team-v29 О10). Если даже он один не влезает в бюджет — снимается и он.
  const freshest = rows.filter(r => r.work).reduce((a, b) => !a || b.updated > a.updated ? b : a, null);
  const kept = new Set(rows), optional = rows.filter(r => r.priority != null)
    .sort((a, b) => (a === freshest) - (b === freshest) || a.priority - b.priority || a.updated - b.updated);
  let hidden = 0, works = 0;
  const text = () => [...rows.filter(r => kept.has(r)).map(r => r.text),
    ...(hidden ? ['Ещё не показано: ' + hidden + ' строк (из них работ: ' + works + ') — team_status full=true'] : [])].join('\n');
  for (const row of optional) {
    if (text().length <= budget) break;
    kept.delete(row); hidden += row.text.split('\n').length; if (row.work) works++;
  }
  return text();
}
async function compact(team, quota, snapshot = require('./job-snapshot').create(), options = {}) {
  const rows = [], jobs = {}, stores = require('./team-store');
  const add = (text, priority, extra = {}) => { if (text) rows.push({ text, priority, ...extra }); };
  const section = async fn => { try { await fn(); } catch (e) { add('Ошибка: ' + e.message); } };
  add(quota);
  try {
    const members = require('./members'), registry = members.snapshot();
    // Полный состав можно свернуть раньше блока самой свежей работы.
    add('Участники rev ' + registry.rev + ': ' + registry.members.filter(m => m.state !== 'removed').map(m => m.title + (m.title.toLowerCase() === m.id ? '' : ' (' + m.id + ')')).join(', '), 5);
    if (registry.warning) add('Реестр участников: ' + registry.warning);
    for (const m of registry.members.filter(m => m.state !== 'removed' && m.pause))
      add('Пауза участника ' + m.title + ' (' + m.id + '): ' + m.pause.kind + ' — ' + members.pauseNote(m));
  } catch (e) { add(e.message); }
  // team-v63 (п.4): одна строка о сценариях без тяжёлых чтений (только state.json каждого сценария).
  try { const n = require('./scenario').runningCount(require('./paths').stateDir); if (n) add('Сценарии: ' + n + ' идёт', 2); } catch {}
  try { const p = require('./scenario').pausedList(require('./paths').stateDir); if (p.length) add('Сценарии на паузе: ' + p.join('; '), 2); } catch {}
  for (const line of options.required || []) add(line);
  for (const line of options.restartWarnings || require('./restart-hold').warnings(path.dirname(team.state))) add(line);
  await section(() => require('./release-drift').lines(team.root, require('./paths').stateDir).forEach(line => add(line)));
  for (const who of require('./members').scanIds) await section(async () => {
    const result = stores.list(who, true, snapshot); jobs[who] = result.jobs;
    for (const note of modelDifferences(who, result.jobs, true)) add(note);
    result.errors.forEach(e => add('Ошибка чтения: ' + e));
    // team-v61 (п.3): «ближайшее продолжение» честно только там, где очередь действительно возобновляет поручение
    // (Codex/Antigravity). Kimi не автопродолжает — его исчерпание показывает отдельная строка «Kimi: лимит исчерпан» ниже,
    // поэтому из этой агрегации Kimi исключён (иначе обещалось бы автопродолжение, которого не будет).
    const waiting = who === 'kimi' ? [] : result.jobs.filter(j => !j.archived && j.status === 'waiting_quota');
    if (waiting.length) {
      const times = waiting.map(j => Date.parse(j.nextAttemptAt)).filter(Number.isFinite);
      const next = times.length ? new Date(Math.min(...times)).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : 'время неизвестно';
      add(require('./members').names[who] + ': Ждут квоту: ' + waiting.length + ' поручений, ближайшее продолжение ' + next + ' · подробности: full=true');
    }
    // team-v60: исчерпание подписочной квоты Kimi (5-часовое окно) — одна строка «Kimi: лимит исчерпан с ЧЧ:ММ», пока после
    // зафиксированного исчерпания не было успешного (done) поручения Kimi.
    if (who === 'kimi') {
      const quotaAt = Math.max(0, ...result.jobs.filter(j => !j.archived && j.lastQuotaAt).map(j => Date.parse(j.lastQuotaAt)).filter(Number.isFinite));
      // team-v61 (Kimi №3): строку «лимит исчерпан» снимает ЛЮБОЕ более позднее успешное (done) поручение Kimi, включая
      // архивное — для okAt архивность не исключаем (иначе после архивирования успеха старое lastQuotaAt держало бы строку).
      const okAt = Math.max(0, ...result.jobs.filter(j => j.status === 'done').map(j => Date.parse(j.finishedAt || j.finalizedAt)).filter(Number.isFinite));
      if (quotaAt && quotaAt > okAt) add(require('./members').names[who] + ': лимит исчерпан с ' + new Date(quotaAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }));
    }
    let decisions = 0, stops = 0;
    const active = ['running', 'queued', 'cancelling', 'cancel_requested', 'delivery_unclear', 'migration_conflict', 'applying'];
    // team-v63 (Д): сценарные поручения в краткой сводке по одному НЕ перечисляем — их считает строка «Сценарии: N идёт».
    // team-v63 (п.23): НО из счётчиков решений/остановок сценарные не выпадают — нужно решение/неподтверждённая остановка
    // сценарного поручения видна в сводке через эти счётчики (прежде фильтр !j.scenario выбрасывал их целиком).
    // install-gate-simple (ревью Codex п.7): одно определение живости с воротами установки — общий снимок процессов и реестра
    // на запрос (dead-jobs.requestContext), одно сравнение времени запуска. Мёртвое не показывается ни как «идёт», ни в
    // счётчиках; живое показывается своим статусом; время запуска неизвестно — «не проверено», считается живым.
    const deadCtx = await require('./dead-jobs').requestContext(snapshot);
    for (const j of result.jobs.filter(j => !j.archived && (j.stopUnconfirmed || [...active, 'needs_decision', 'stop_unconfirmed'].includes(j.status)))) {
      const verdict = require('./dead-jobs').assessJob(j, deadCtx);
      if (verdict.kind === 'dead') continue;
      const alive = verdict.kind === 'live';
      const confirmed = !alive && require('./live-jobs').confirmed(j, who);
      const status = alive ? j.status : require('./live-jobs').effectiveStatus(j, ['running', 'cancelling', 'stop_unconfirmed'].includes(j.status) ? await snapshot.ownerState(j.owner) : 'unknown');
      if (confirmed && status !== 'needs_decision' && !active.includes(status) && status !== 'waiting_quota') continue;
      const stopped = !confirmed && (j.stopUnconfirmed || j.status === 'stop_unconfirmed');
      // Сценарное поручение индивидуальной строкой не показываем, но в счётчики решений/остановок включаем.
      if (j.scenario) { if (status === 'needs_decision') decisions++; if (stopped) stops++; continue; }
      const old = Date.parse(j.startedAt) < Date.now() - 86400000;
      if (old && !active.includes(status)) {
        if (stopped) stops++;
        if (status === 'needs_decision') decisions++;
        continue;
      }
      add(who + ' ' + j.id.slice(0, 8) + ': ' + require('./states')[status] + (stopped ? ' · ОСТАНОВКА НЕ ПОДТВЕРЖДЕНА' : '') + (j.nextAttemptAt ? ' до ' + j.nextAttemptAt : '') + (workLabelLine(j) ? ' · ' + workLabelLine(j) : ''));
    }
    if (decisions) add(who + ': нужно решение по ' + decisions + ' поручениям старше суток — full=true');
    if (stops) add(who + ': остановка не подтверждена у ' + stops + ' поручений старше суток — full=true');
  });
  const [load, ...advice] = loadLine(team.state, jobs).split('\n');
  add(load, 1); advice.forEach(line => add(line));
  await section(() => routineLines(jobs, Date.now(), { compact: true }).forEach(line => add(line)));
  add('Рутина за сутки (этап «рутина»): ' + require('./members').helpers.map(who => who + ' — ' +
    (jobs[who] || []).filter(j => Date.parse(j.startedAt) > Date.now() - 86400000 && /^рутина(?:$|\s*[:—-])/i.test(j.stage || '')).length).join('; '), 0);
  await section(() => {
    const works = team.works(), done = works.filter(w => !w.error && (w.closed || w.stages.every(s => s.state === 'принят')));
    const unaccepted = done.reduce((n, w) => n + w.stages.filter(s => s.state === 'выдан без принятия').length, 0);
    add('Работы: завершено ' + done.length + '; этапов «выдан без принятия» в завершённых: ' + unaccepted + ' — подробности full=true');
    for (const w of works.filter(w => !done.includes(w))) {
      if (w.error) { add(w.error); continue; }
      const i = w.stages.findIndex(s => s.state !== 'принят');
      const view = require('./acceptance').presentation(w);
      const block = [short(title(w), 65) + ': ' + view.line.replace(/^Принято/, 'принято') + ' · этап ' + (i + 1) + '/' + w.stages.length + ' ' + short(w.stages[i]?.title, 45) + '; далее: ' + short(w.next_step, 85), ...view.details];
      for (const s of w.stages) {
        if (s.state === 'выдан без принятия') block.push(title(w) + ': ' + s.title + ' — выдан без принятия; ' + (s.gate?.reasons || []).join('; '));
        if (s.gate?.files?.length) block.push(title(w) + ': ' + s.title + ' — место помощника с чистой памятью заполнено файлом Claude; сервер его не проверял');
        // team-v61 (Codex №4): СОХРАНЁННОЕ предупреждение этапа («этап не удалось проверить (ENOENT …)») показываем и в
        // краткой сводке — берём его из сохранённого состояния БЕЗ переоценки ворот (refreshWork/чтения материала/хешей нет).
        if (s.gate?.warning) block.push(title(w) + ': ' + s.title + ' — ' + s.gate.warning);
      }
      add(block.join('\n'), 6, { work: true, updated: Date.parse(w.updated_at || w.created_at) || 0 });
    }
  });
  await section(() => {
    const dir = path.join(team.state, 'changes'), seen = new Set();
    const changes = fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => n.endsWith('.json')).flatMap(n => {
      try { return [{ ...read(path.join(dir, n)), card: path.join(dir, n) }]; }
      catch (e) { add('Ошибка чтения изменения ' + n + ': ' + e.message); return []; }
    }) : [];
    add(mergedLine(team.root, changes.filter(c => c.status === 'слито')), 4);
    add('Изменения: закрыто: ' + changes.filter(c => c.status === 'закрыто без слияния').length, 3);
    for (const c of changes.filter(c => !['слито', 'закрыто без слияния'].includes(c.status))) {
      if (c.requestMark && !seen.has(c.requestMark)) {
        seen.add(c.requestMark); add('Запрос ' + c.requestMark + ': ' + short(c.request, 200) + ' · полный текст: ' + c.card);
      }
      add(short(changeTitle(c), 65) + ': ' + c.status + ' ' + (c.candidate || '').slice(0, 8));
    }
  });
  await section(() => {
    const file = path.join(team.root, 'live/deployed.json');
    try {
      if (fs.existsSync(file)) { const m = read(file); add('Последнее развёртывание: ' + m.commit.slice(0, 8) + ' · ' + localTime(m.at) + ' · ' + (m.method || 'способ не записан'), 5); }
      else add('Последнее развёртывание: не записано', 5);
    } catch (e) { add('Последнее развёртывание: ошибка: ' + require('./errors').errorText(e)); }
    const op = require('./deploy-status').visible(require('./deploy-ops').list(team.root, { reconcile: false }).at(-1), team.root);
    if (op) {
      const cleanup = op.cleanup && { ...op.cleanup, blocked: op.cleanup.blocked?.length ? [op.cleanup.blocked.length + ' — full=true'] : [] };
      const optional = op.status === 'завершено' && (!cleanup || ['готово', 'отключена'].includes(cleanup.state)) && !cleanup?.failed && !cleanup?.uncheckedHiddenProcesses;
      add('Установка ' + op.id + ': ' + op.status + (op.reason ? ' · ' + op.reason : '') + (op.restart ? ' · ' + op.restart : '') + (op.cleanup ? ' · ' + require('./deploy-ops').cleanupLine(cleanup) : ''), optional ? 5 : undefined);
    }
  });
  await section(() => { const row = settings({ row: true }); add(row.text, row.priority); });
  await section(() => {
    const state = require('./paths').stateDir, file = path.join(state, 'migration.log');
    if (fs.existsSync(file)) {
      const m = read(file);
      for (const e of m.errors || []) add('Ошибка переноса · ' + (e.id || 'хранилище') + ' · ' + e.error);
      for (const e of m.conflicts || []) add('ПЕРЕНОС: КОНФЛИКТ · ' + e.kind + ' · ' + e.id);
    }
    const dir = path.join(state, 'quarantine');
    if (fs.existsSync(dir)) for (const id of fs.readdirSync(dir)) {
      const c = read(path.join(dir, id, 'card.json')); add('ПЕРЕНОС: ПОВРЕЖДЁН · ' + c.id + ' · ' + (c.migration?.reason || 'Причина не указана'));
    }
    const error = path.join(state, 'migration-error.json');
    if (fs.existsSync(error) && read(error).error) add('Ошибка сверки хранилища · ' + read(error).error);
  });
  return fit(rows, options.budget);
}
module.exports = { modelDifferences, fit, changeTitle, localTime, compact, title, label, workTitle, workLabelLine, loadLine, routineLines, settings, grokText, mergedLine };
