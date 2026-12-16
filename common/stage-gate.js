'use strict';
// Правила v14. Служебная история принадлежит постоянному id этапа.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const stores = require('./team-store');
const { isInsideReal, samePath, repoRoot } = require('./paths');
const { atomic, name } = require('./team-git');
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const families = require('./members').families;
// Версия 14 сохраняет прежнее правило: все внешние семьи, кроме автора.
const table = require('./members').dynamic(() => Object.fromEntries(families.map(f => [f, [...new Set(Object.values(require('./members').seats))].filter(v => v !== f)])));
const list = x => x == null ? [] : Array.isArray(x) ? x : [x];
const task = j => j.scopeTask ?? ((j.task || j.poruchenie || '') + '\n' + (j.text || ''));
const at = j => Date.parse(j.startedAt || j.created_at || j.createdAt || j.at);
const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const folded = s => s.trim().toLowerCase().replace(/ё/g, 'е');
const sameDecision = (a, b) => {
  const key = d => JSON.stringify(Object.entries(d).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)));
  return key(a) === key(b);
};
const tokenPattern = v => new RegExp('(^|[^\\p{L}\\p{N}_.-])' + escape(v) + '($|[^\\p{L}\\p{N}_.-])', 'u');
function hasVersion(text, v) {
  const declarations = [...text.matchAll(/^version:\s*([^\r\n]+)$/gmu)].map(m => m[1].trim());
  if (declarations.length) return declarations.length === 1 && declarations[0] === v;
  if (!tokenPattern(v).test(text)) return false;
  const numbered = v.match(/^(.*?)(\d+(?:\.\d+)*)$/u);
  const pattern = /^[a-f0-9]{64}$/i.test(v) ? '[a-fA-F0-9]{64}' : numbered
    ? escape(numbered[1]) + '\\d+(?:[.-][\\p{L}\\p{N}_]+)*' : escape(v);
  const tokens = [...text.matchAll(new RegExp('(?<![\\p{L}\\p{N}_.-])(' + pattern + ')(?![\\p{L}\\p{N}_.-])', 'gu'))];
  return tokens.length === 1 && tokens[0][1] === v;
}
const slot = j => j.replaces ? whoSeat(j.replaces.who) : j.who === 'fresh' ? 'fresh' : j.family;
// Готовый ответ получает место по готовности, а не по отправке до ожидания квоты.
const compare = (a, b) => ((a.readyAt || b.readyAt) ? (a.readyAt || a.at) - (b.readyAt || b.at) : 0) ||
  (a.gateOrder && b.gateOrder ? a.gateOrder - b.gateOrder : a.at - b.at);
const resolves = (next, j) => !next.count && compare(next, j) > 0 && slot(next) === slot(j) &&
  (next.who === j.who || (next.replaces && (!next.replacementEvidence?.observed || next.replacementEvidence.observed.includes(j.id))));
const nextOrder = s => (s.gate.order = (s.gate.order || 0) + 1);
function readFailure(message) { return Object.assign(Error(message), { code: 'STAGE_READ_FAILED' }); }
function allJobs(snapshot) {
  // Получатели с адаптером, кроме удалённых: приостановленные остаются (их блокирующие отказы не исчезают),
  // удалённые — история, их отзывы не блокируют текущий этап.
  return require('./members').scanIds.flatMap(who => {
    const result = stores.list(who, false, snapshot);
    if (result.errors.length) throw readFailure('Нельзя прочитать поручения: ' + result.errors.join('; '));
    return result.jobs.map(j => ({ ...j, who }));
  });
}
const belongs = (j, w, s) => (j.workName || j.work) === w.name && (j.stageId === s.id || (!j.stageId && (j.stage === s.id || j.stage === s.title)));
function routeStage(a, root = repoRoot) {
  if (!/^[a-z0-9-]{1,40}$/.test(a?.work || '') || !a.stage) return null;
  const file = path.join(root, 'works', name(a.work) + '.json');
  if (!fs.existsSync(file)) return null;
  const work = JSON.parse(fs.readFileSync(file, 'utf8'));
  const stages = work.stages.filter(s => s.id === a.stage || s.title === a.stage);
  return stages.length === 1 ? { work, stage: stages[0], file } : null;
}
function routeVersion(work, stage) {
  if (stage.rules_version >= 14 || stage.level || stage.version || stage.material?.length) return version(work, stage);
  return null;
}
function routeVoteRefusal(a, member, routeId) {
  if (require('./access').jobSession()) return null; // Подпоручение — совещательное.
  const bound = a.role === 'проверка' && routeStage(a);
  if (!bound && !a.change) return null;
  const members = require('./members');
  const seat = members.receiver(member);
  if (!seat || !members.voters({ external: true }).some(v => v.id === seat.id)) return 'нет допуска к голосованию';
  const family = seat.family;
  const voting = ['running', 'queued', 'done', 'applied', 'cancelling'];
  const jobs = allJobs().filter(j => j.routeId !== routeId && j.role === 'проверка' && voting.includes(j.status) && !j.parentJob);
  if (bound) {
    const { work, stage } = bound, v = routeVersion(work, stage);
    routeAuthors(work, stage, allJobs());
    const ps = stage.author ? parts(stage) : [];
    if (ps.some(p => (p.families || [p.family]).includes(family))) return 'семья автора этапа';
    if (!a.replaces && jobs.some(j => belongs(j, work, stage) && (!v || hasVersion(task(j), v)) && members.familyOf(j.who) === family))
      return 'семья уже проверяет эту редакцию';
  }
  if (a.change) {
    const c = require('./change-review').record(a, require('./paths').stateDir, member);
    const clone = path.join(repoRoot, '.work', c.name);
    const authors = allJobs().filter(j => j.write && j.folder && samePath(j.folder, clone) && (j.status === 'done' || j.partialHandoff));
    if ((c.authorFamilies || []).includes(family) || authors.some(j => reviewerFamily(j) === family)) return 'семья автора изменения';
    if ((c.verdicts || []).some(v => v.candidate === c.candidate && members.familyOf(v.who) === family) ||
        jobs.some(j => j.changeReview?.name === c.name && j.changeReview.candidate === c.candidate && members.familyOf(j.who) === family))
      return 'семья уже проверяет эту редакцию изменения';
  }
  return null;
}
function routeAuthors(w, s, jobs) {
  if (!s.author) return;
  for (const author of jobs.filter(j => belongs(j, w, s) && j.reroute?.length && (j.role === 'текст' || j.write) &&
      (j.partialHandoff?.changes?.length || ['done', 'applied'].includes(j.status)))) {
    const selections = Array.isArray(s.author) ? s.author : [s.author];
    const targets = named(task(author), selections);
    const first = require('./members').receiver(author.reroute[0].from, require('./members').all())?.family;
    const family = reviewerFamily(author);
    for (const p of targets.length ? targets : selections.length === 1 ? selections : []) {
      const previous = p.authors || [{ family: p.family, model: p.model }];
      if (!previous.some(a => a.family === first || a.family === family)) continue;
      const partial = jobs.filter(j => j.routeId === author.routeId && j.partialHandoff?.changes?.length);
      const contributors = partial.map(j => ({ family: reviewerFamily(j), model: j.reportedModel || j.model }));
      if (!author.write || author.writes?.length || author.writeCheck?.changed?.length)
        contributors.push({ family, model: author.reportedModel || author.model });
      if (!contributors.length) continue;
      if (contributors.some(a => !a.model)) continue;
      const others = previous.filter(a => a.family !== first);
      const actual = [...new Map([...others, ...contributors].map(a => [a.family, a])).values()];
      Object.assign(p, actual[0]);
      p.authors = actual;
      p.families = actual.map(a => a.family);
    }
  }
}
function reviewerFamily(j) {
  const info = require('./provenance').reviewerInfo(j, j.who);
  if (info.mismatch) throw Error(j.id + ': requested/reported model mismatch; вердикт требует выяснения маршрута.');
  const f = info.family;
  if (!f) throw Error(j.id + ': семья не определена; модель запуска ' + (j.model || 'не указана'));
  return f;
}
function verdict(text) {
  const last = text.trim().split(/\r?\n/).at(-1).replace(/^(\*\*|\*|__|_)(.+)\1$/, '$2');
  if (last === 'ПРИНЯТО') return 0;
  const m = last.match(/^НЕ ПРИНЯТО: ([1-9]\d*) блокирующ(?:ее|их)$/);
  if (!m) throw Error('Последняя строка не вердикт.');
  return Number(m[1]);
}
function reviewed(j, advisory = false, snapshot) {
  if (j.status !== 'done' || j.cancelled) throw Error(j.id + ': нужно завершённое, не отменённое поручение.');
  if (j.role && j.role !== 'проверка' && !(advisory && j.role === 'совет')) throw Error(j.id + ': нужна роль «проверка».');
  let result;
  try { result = stores.review(j.who, j.id, null, null, 'ПРИНЯТО', null, null, true, snapshot); }
  catch (e) {
    if (!/Последняя строка ревью не соответствует/.test(e.message)) throw e;
    result = stores.review(j.who, j.id, null, null, 'НЕ ПРИНЯТО', null, null, true, snapshot);
  }
  return { ...j, family: reviewerFamily(j), count: j.who === 'grok' ? verdict(require('./grok').parseReply(Buffer.from(result.reviewText)).verdict) : verdict(result.reviewText),
    reviewText: result.reviewText, at: at(j), readyAt: Date.parse(j.finishedAt) || undefined };
}
function parts(s) {
  if (s.rules_version >= 15) return require('./stage-gate-v15').parts(s);
  const rows = Array.isArray(s.author) ? s.author : [{ ...s.author, part: '' }];
  if (!rows.length || rows.some(p => !families.includes(p.family) || !p.model?.trim() || (Array.isArray(s.author) && !p.part?.trim())) || new Set(rows.map(p => folded(p.part || ''))).size !== rows.length)
    throw Error('Укажите author: семью, модель и уникальные названия частей.');
  return rows;
}
// Название части — отдельная последовательность слов, а не подстрока другого слова.
function named(text, ps) {
  return ps.filter(p => p.part && new RegExp('(^|[^\\p{L}\\p{N}_])' + escape(folded(p.part)) + '($|[^\\p{L}\\p{N}_])', 'u').test(folded(text)));
}
function covers(j, p, ps) {
  const ns = named(j.who === 'fresh' ? j.reviewText : task(j), ps);
  return (!ns.length || ns.some(n => n.part === p.part)) && (j.who === 'fresh' || j.family !== p.family);
}
function version(w, s) {
  if (!s.material?.length) {
    if (s.level === 'высокий') throw Error('Этап «высокий» требует material.');
    if (!s.version?.trim()) throw Error('Укажите version.');
    return s.version;
  }
  const root = w.folder || repoRoot;
  const hashes = s.material.map(f => {
    const file = fs.realpathSync(path.resolve(root, f));
    if ((w.folder && !isInsideReal(file, root)) || !fs.statSync(file).isFile()) throw Error('material вне папки работы: ' + f);
    return sha(fs.readFileSync(file));
  });
  return sha(hashes.join('\n'));
}
function normalize(w, old, planChange = '') {
  const seen = new Set();
  w.stages = w.stages.map(raw => {
    raw = { ...raw };
    delete raw.acceptance; delete raw.acceptance_history; delete raw.acceptance_restore;
    let prev = raw.id ? old?.stages.find(s => s.id === raw.id) : old?.stages.find(s => s.title === raw.title);
    if (raw.id && !prev) throw Error('Неизвестный id этапа: ' + raw.id);
    if (seen.has(prev?.id || raw.title)) throw Error('Повтор этапа.');
    seen.add(prev?.id || raw.title);
    const phaseVersion = require('./members').phase() === 'B' ? 16 : 15;
    const s = { ...prev, ...raw, id: prev?.id || crypto.randomUUID(), rules_version: prev ? (prev.rules_version || 13) :
      (raw.rules_version != null
        ? (require('./members').phase() === 'B' && Number(raw.rules_version) < 16
            ? (() => { throw Error('Новый этап не может заявить правила ниже версии фазы (16).'); })()
            : Number(raw.rules_version))
        : phaseVersion) };
    if (prev?.state === 'принят' && raw.state !== 'принят' && raw.evidence === undefined) delete s.evidence;
    s.gate = structuredClone(prev?.gate || { files: [], reasons: [] });
    if (s.rules_version >= 15) {
      const previousDecisions = prev?.decisions || [], decisions = s.decisions || [];
      if (!Array.isArray(decisions) || decisions.length < previousDecisions.length ||
          previousDecisions.some((d, i) => !sameDecision(d, decisions[i])))
        throw Error('Журнал решений неизменяем: допускается только добавление.');
      s.decisions = decisions.map((d, i) => i < previousDecisions.length ? d : { ...d, at: new Date().toISOString() });
    }
    if (prev && s.gate.locked && ['level', 'author', 'material', 'artifact_manifest'].some(k => !require('./client-configs').equal(s[k] ?? null, prev[k] ?? null)))
      throw Error('После первого поручения на проверку level, author и material не меняются.');
    if (s.level && !['мелочь', 'обычный', 'высокий'].includes(s.level)) throw Error('Неизвестный level.');
    if (s.author) parts(s);
    if (s.artifact_manifest) {
      if (!w.folder || !s.material?.some(f => samePath(path.resolve(w.folder, f), path.resolve(w.folder, s.artifact_manifest))))
        throw Error('artifact_manifest должен входить в material для привязки ревью к хешу манифеста.');
    }
    const paths = [w.folder, ...(s.material || []).map(f => path.resolve(w.folder || repoRoot, f))].filter(Boolean);
    if (s.rules_version >= 14 && paths.some(f => samePath(f, repoRoot) || isInsideReal(f, repoRoot)) && s.level && s.level !== 'высокий')
      throw Error('Работа над C:\\most требует уровень «высокий».');
    return s;
  });
  w.removed_stages = structuredClone(old?.removed_stages || []);
  for (const s of old?.stages || []) if (!w.stages.some(p => p.id === s.id)) {
    if (s.rules_version >= 14 && !tokenPattern(s.id).test(planChange) && (s.gate?.files?.some(f => f.count) || s.gate?.votes?.some(v => v.count) ||
        allJobs().filter(j => belongs(j, old, s) && j.role === 'проверка' && j.status === 'done').some(j => {
          try { return reviewed(j).count > 0; }
          catch (e) { if (/Последняя строка ревью не соответствует/.test(e.message)) return false; throw e; }
        })))
      throw Error('Удаление или переименование этапа требует его id в plan_change: ' + s.id);
    w.removed_stages.push(structuredClone(s));
  }
}
function sources(w, s, jobs, ps, snapshot) {
  const ids = list(s.source_jobs);
  if (new Set(ids).size !== ids.length) throw Error('Повтор source_jobs.');
  const found = jobs.filter(j => belongs(j, w, s) && j.role === 'текст' && ['done', 'applied'].includes(j.status) && !j.cancelled);
  for (const id of ids) {
    const j = jobs.find(j => j.id === id);
    if (!j || (j.workName || j.work) !== w.name || !['done', 'applied'].includes(j.status) || j.cancelled || (j.role && j.role !== 'текст')) throw Error(id + ': source_jobs требует готовый текст этой работы.');
    if (!found.some(x => x.id === id)) found.push(j);
  }
  const seen = new Set();
  for (const j of found) {
    stores.source(j.who, j.id, snapshot);
    const f = reviewerFamily(j), ns = named(j.task || j.poruchenie || '', ps);
    if (!ns.length && new Set(ps.map(p => p.family)).size > 1) throw Error(j.id + ': назовите часть.');
    for (const p of ns.length ? ns : ps) {
      if (p.family !== f) throw Error(j.id + ': семья текста не совпадает с author части ' + p.part);
      seen.add(p.part);
    }
  }
  for (const p of ps) if (p.family !== 'anthropic' && !seen.has(p.part)) throw Error('Автор-помощник без поручения «текст»: ' + (p.part || p.family));
}
function registerFile(w, s, file, v) {
  const root = path.join(w.folder || repoRoot, '.most', 'reviews'), real = fs.realpathSync(file);
  if (!isInsideReal(real, root)) throw Error('fresh_review_file должен быть в .most/reviews/ папки работы.');
  const text = fs.readFileSync(real, 'utf8'), hash = sha(text);
  if (s.gate.files.some(f => f.hash === hash)) throw Error('Этот ответ уже зарегистрирован ' + s.gate.files.find(f => f.hash === hash).at);
  if (!hasVersion(text, v)) throw Error('В файле помощника нет version.');
  const row = { path: real, hash, count: verdict(text), at: new Date().toISOString(), gateOrder: nextOrder(s), version: v, reviewText: text };
  s.gate.files.push(row);
  if (s.rules_version >= 15) s.gate.locked = true;
  return 'Место помощника с чистой памятью заполнено файлом Claude; сервер его не проверял. Защита от случайного повтора; нарочно изменённую копию сервер отличить не может.';
}
function freshRows(s) { return s.gate.files.map(f => ({ ...f, id: f.hash, who: 'fresh', family: 'anthropic', at: Date.parse(f.at), readyAt: Date.parse(f.at) })); }
function required(p, s) { return [...new Set([...table[p.family], ...(s.level === 'высокий' ? ['fresh'] : [])])]; }
function whoSeat(who) {
  return ({ fresh: 'fresh', claude: 'fresh' })[who] || require('./members').seats[who];
}
async function unavailable(who, jobs) {
  if (who === 'fresh' || who === 'claude') return { note: 'нет инструмента Agent — заявлено Claude' };
  const recent = jobs.filter(j => j.who === who).sort((a, b) => at(b) - at(a)).slice(0, 2);
  if (recent.length === 2 && recent.every(j => ['failed', 'waiting_quota', 'lost', 'needs_decision'].includes(j.status)))
    return { note: 'авария: ' + recent.map(j => j.id).join(', ') };
  if (who === 'codex') {
    const q = await require('./quota').codexQuota(process.env.CODEX_PATH || require('./team').findCodex());
    const age = Date.now() - Date.parse(q.taken_at);
    if (age >= 0 && age <= 60000 && [...(q.all || []), q.five_hour, q.weekly].filter(Boolean).some(x => x.used_percent >= 100 && Date.parse(x.resets_at) > Date.now() + 3600000)) return { note: 'подтверждена нехватка Codex · ' + q.taken_at };
  }
  if (who === 'antigravity') {
    const q = await require('./agy-quota').agySnapshot({ fresh: true });
    const models = q.data?.userStatus?.cascadeModelConfigData?.clientModelConfigs?.filter(m => require('./model-family').family(m.label) === 'google') || [];
    const account = q.accountEmail && q.data?.userStatus?.email && q.accountEmail.toLowerCase() === q.data.userStatus.email.toLowerCase();
    if (account && models.length && models.every(m => require('./agy-quota').modelQuota(m.quotaInfo)?.remainingFraction === 0)) return { note: 'подтверждена нехватка Gemini' };
  }
  throw Error('Замена без подтверждённой нехватки или аварии: ' + who);
}
function currentRows(w, s, jobs, v, explicit = [], snapshot) {
  explicit = explicit.map(id => require('./reroute').resolvedReview(id)?.id || id);
  const rows = [];
  for (const j of jobs.filter(j => belongs(j, w, s) && (['проверка', 'совет'].includes(j.role) || explicit.includes(j.id)))) {
    if (!explicit.includes(j.id) && (j.status !== 'done' || !hasVersion(task(j), v))) continue;
    let r;
    try { r = reviewed(j, !explicit.includes(j.id), snapshot); }
    catch (e) {
      if (!explicit.includes(j.id) && /Последняя строка ревью не соответствует/.test(e.message)) continue;
      throw e;
    }
    if (!hasVersion(task(j), v)) throw Error(j.id + ': в поручении нет текущей version ' + v);
    if (!Number.isFinite(r.at)) throw Error(j.id + ': нет времени создания.');
    rows.push(r);
  }
  return rows.concat(freshRows(s).filter(f => f.version === v)).sort((a, b) => compare(a, b) || a.count - b.count || a.id.localeCompare(b.id));
}
async function replacement(w, s, j, rows, jobs, ps, verifyAvailability = true) {
  const r = j.replaces, seat = whoSeat(r.who);
  if (!seat || !r.reason?.trim()) throw Error('Некорректная замена.');
  const own = ps.filter(p => covers(j, p, ps));
  if (!own.length || own.some(p => !required(p, s).includes(seat))) throw Error('Замена необязательного проверяющего.');
  const note = verifyAvailability ? (await unavailable(r.who, jobs.filter(x => belongs(x, w, s)))).note : j.replacementEvidence?.note;
  if (seat === 'fresh' && !/нет инструмента Agent/i.test(r.reason)) throw Error('Для замены помощника укажите «нет инструмента Agent».');
  const neededJobs = new Set(), neededFiles = new Set();
  const snapshot = !verifyAvailability && j.replacementEvidence?.observed;
  const sent = { ...j, readyAt: Date.parse(j.replacementEvidence?.at) || at(j) || j.at };
  const previous = rows.filter(x => x.id !== j.id && x.role !== 'совет' &&
    (verifyAvailability || (snapshot ? snapshot.includes(x.id) : compare(x, sent) <= 0)));
  for (const p of own) {
    if (j.family === p.family) throw Error('Семья замены совпадает с автором части ' + p.part);
    const active = new Map();
    for (const row of previous.filter(x => covers(x, p, ps))) active.set(slot(row), row);
    for (const [otherSeat, other] of active) {
      if (s.level !== 'мелочь' && otherSeat !== seat && required(p, s).includes(otherSeat) && other.family === j.family)
        throw Error('Семья замены совпадает со вторым проверяющим части ' + p.part);
    }
    const bySeat = previous.filter(x => covers(x, p, ps) && slot(x) === seat);
    const prior = bySeat.filter(x => x.count && !bySeat.some(next => resolves(next, x))).at(-1);
    if (prior?.count) (prior.who === 'fresh' ? neededFiles : neededJobs).add(prior.who === 'fresh' ? prior.hash : prior.id);
  }
  // После отправки проверяем неизменяемый снимок регистрации, а не изменяемый путь на диске.
  const saved = !verifyAvailability && j.replacementEvidence
    ? j.replacementEvidence.files || previous.filter(x => neededFiles.has(x.hash)).map(({ path, hash }) => ({ path, hash })) : null;
  const suppliedJobs = list(r.after_job), paths = list(r.after_file);
  if (paths.some((f, i) => paths.slice(0, i).some(p => samePath(p, f)))) throw Error('after_file: повтор пути.');
  const suppliedFiles = paths.flatMap(f => {
    if (saved) return saved.filter(x => samePath(x.path, f));
    const real = fs.realpathSync(f), hash = sha(fs.readFileSync(real));
    if (!isInsideReal(real, path.join(w.folder || repoRoot, '.most', 'reviews'))) throw Error('after_file должен быть в .most/reviews/ папки работы.');
    const registered = s.gate.files.find(x => x.hash === hash);
    if (!registered) throw Error('after_file изменён или не зарегистрирован; зарегистрируйте новый ответ или сохраните нужный reviewText из gate.files в отдельный файл .most/reviews и передайте его как after_file.');
    // Один путь мог содержать разные ответы по разным частям. В бриф идут
    // конкретные неснятые регистрации, включая прежние снимки этого пути.
    const needed = previous.filter(x => neededFiles.has(x.hash) && (samePath(x.path, real) || x.hash === hash));
    if (!needed.some(x => x.hash === hash)) throw Error('after_file: нужны последние неснятые отказы; сохраните нужный reviewText из gate.files в отдельный файл .most/reviews и передайте его путь.');
    return needed.map(({ hash }) => ({ path: real, hash }));
  });
  if (new Set(suppliedJobs).size !== suppliedJobs.length || new Set(suppliedFiles.map(f => f.hash)).size !== suppliedFiles.length ||
      paths.some(p => !suppliedFiles.some(f => samePath(f.path, p))) ||
      suppliedJobs.length !== neededJobs.size || suppliedFiles.length !== neededFiles.size ||
      suppliedJobs.some(id => !neededJobs.has(id)) || suppliedFiles.some(f => !neededFiles.has(f.hash)))
    throw Error('after_job/after_file: нужны последние неснятые отказы заменяемого по каждой части.');
  return { note, files: suppliedFiles, after: [...neededJobs, ...neededFiles], text: rows.filter(x => neededJobs.has(x.id) || neededFiles.has(x.hash)).map(x => x.reviewText).join('\n\n') };
}
function checkArtifacts(w, s) {
  if (!s.artifact_manifest) return null;
  if (!w.folder) throw Error('artifact_manifest требует папку работы.');
  const artifacts = require('./artifact-manifest');
  // team-v48e Г7 (§2.5, 4a): жёсткий предел манифеста 8 МБ снят безусловно (→ Infinity, без тумблера и слова); маршрут/
  // существование/валидность манифеста проверяются всегда (это не размер).
  const snapshot = artifacts.readLocal(w.folder, s.artifact_manifest, Infinity);
  const report = artifacts.validateManifest(JSON.parse(snapshot.bytes.toString('utf8')), w.folder);
  if (!report.ready) throw Error('Артефакты не готовы: ' + report.errors.join('; '));
  return { manifest: s.artifact_manifest, sha256: sha(snapshot.bytes), ready: true };
}
// team-v19 К4 для дирижёра запасного режима — до выбора версии правил, на этапах любой версии (Codex 1c35bf39 пп. 4–5).
function conductorLimits(s, old) {
  const fb = require('./fallback'), conductor = fb.caller();
  if (!conductor) return;
  const family = fb.FAMILY[conductor.client], wantsAccept = s.state === 'принят' || !!s.criterion_met;
  const userIssue = s.state === 'выдан без принятия' && s.override?.by === 'user' && s.override.quote?.trim() && !s.override.criterion && !s.one_family;
  if ((s.override || s.one_family) && !userIssue)
    throw Error('Запасной режим: override и one_family (решение Claude или пользователя) дирижёр не записывает — решения пользователя в режиме только о необратимом.');
  if (s.level === 'высокий' && wantsAccept && old?.state !== 'принят') throw Error('Запасной режим: этап «высокий» ждёт Claude — дирижёр его не принимает.');
  if (s.criterion_met && s.author && parts(s).some(p => (p.families || [p.family]).includes(family)))
    throw Error('Запасной режим: criterion_met — только если семьи дирижёра (' + family + ') нет среди авторов части.');
}
async function evaluate(w, s, old, jobs, snapshot) {
  if (w.closed && s.override?.closed_by_word) return 'выдан без принятия (закрыто словом пользователя)';
  jobs ??= allJobs(snapshot);
  const acceptance = require('./acceptance');
  const saved = acceptance.preserve(w, s, old, jobs, snapshot);
  if (saved.handled) return saved.message;
  const message = await evaluateCurrent(w, s, old, jobs, snapshot);
  acceptance.finish(w, s, old);
  return message;
}
// Прежний пересчёт: используется также отчётом «было → стало», без записи карточек.
async function evaluateCurrent(w, s, old, jobs, snapshot) {
  if (w.closed && s.override?.closed_by_word) return 'выдан без принятия (закрыто словом пользователя)';
  require('./members').snapshot();
  // Обязательные места проверяются только на пути принятия: создание этапа и «идёт» не блокируются (ревью DeepSeek, З-3).
  if (s.state === 'принят' || s.criterion_met) require('./members').requiredVoters();
  jobs ??= allJobs(snapshot);
  jobs = jobs.filter(j => j.who !== 'grok');
  routeAuthors(w, s, jobs);
  if (s.rules_version > 16) throw Error('Неизвестная версия правил этапа.');
  conductorLimits(s, old);
  if (s.rules_version >= 15) return require('./stage-gate-v15').evaluate(w, s, old, jobs, snapshot);
  if (s.artifact_manifest && (s.state === 'принят' || s.criterion_met)) s.artifact_verification = checkArtifacts(w, s);
  if (s.rules_version < 14 && !s.level) return '';
  if (s.state === 'выдан без принятия' && old?.state !== 'выдан без принятия' && !s.override && !s.one_family)
    throw Error('Состояние «выдан без принятия» требует override или one_family.');
  const action = s.state === 'принят' || s.state === 'выдан без принятия' || s.fresh_review_file || s.criterion_met || s.override || s.one_family;
  if (!s.level) { if (action) throw Error('Новый этап требует level.'); return ''; }
  if (!s.material?.length && s.level === 'высокий') throw Error('Этап «высокий» требует material.');
  if (!s.author) { if (action) throw Error('Укажите author.'); return ''; }
  const ps = parts(s), v = version(w, s), messages = [];
  const changed = old?.state === 'принят' && (old.version !== v || ['title', 'accept_criteria', 'source_jobs', 'author', 'material', 'artifact_manifest'].some(k => JSON.stringify(old[k]) !== JSON.stringify(s[k])));
  s.version = v;
  if (changed) { s.state = 'идёт'; messages.push('Этап изменён после «принят» — снова не принят.'); }
  const linked = jobs.filter(j => belongs(j, w, s));
  if (linked.some(j => j.role === 'проверка')) s.gate.locked = true;
  if (s.fresh_review_file) messages.push(registerFile(w, s, s.fresh_review_file, v));
  delete s.fresh_review_file;
  if (!action || changed) return messages.join('\n');
  sources(w, s, jobs, ps, snapshot);
  const historicIds = new Set((s.gate.votes || []).filter(j => j.who === 'grok').map(j => j.id));
  const ids = list(s.reviews).filter(id => !historicIds.has(id));
  if (s.state === 'принят' && !ids.length) throw Error('Принятие требует reviews — номера поручений.');
  if (new Set(ids).size !== ids.length) throw Error('Одно поручение дважды в reviews.');
  for (const id of ids) if (jobs.some(j => j.id === id) && !linked.some(j => j.id === id)) throw Error(id + ': поручение другой работы или этапа.');
  const rows = currentRows(w, s, jobs, v, ids, snapshot).filter(j => j.replaces?.who !== 'grok');
  for (const j of rows) if (require('./members').adapterOf(j.who) === 'kimi-cli' && require('./members').get(j.who)) require('./kimi-review').eligibility(j.who);
  for (const j of rows) if (ps.some(p => p.part) && !named(j.who === 'fresh' ? j.reviewText : task(j), ps).length)
    messages.push(j.id + ': части не названы — засчитано на все');
  for (const j of rows.filter(j => j.who !== 'fresh')) {
    const ns = named(task(j), ps);
    for (const p of ps) if (j.family === p.family && (!p.part || ns.some(n => n.part === p.part)))
      messages.push('Отказ по части ' + (p.part || 'этап') + ': ' + j.id + ' — своя семья не проверяет свою часть; модель запуска ' + (j.model || j.who));
    if (j.replaces) {
      const proof = await replacement(w, s, j, rows, jobs, ps, !j.replacementEvidence);
      messages.push('Замена ' + j.replaces.who + ': ' + proof.note);
      if (proof.after.length) messages.push('замена после „НЕ ПРИНЯТО“ от ' + j.replaces.who + (whoSeat(j.replaces.who) === 'fresh' ? '; помощник с чистой памятью в этом этапе уже отвечал' : ''));
    }
  }
  const missing = [], negatives = [], advisories = [], occupiedAll = [];
  const routed = require('./reroute').unavailableReviewers(w, s, v);
  s.gate.quorum = [];
  for (const p of ps) {
    const applicable = rows.filter(j => covers(j, p, ps));
    const req = required(p, s).filter(f => !routed.has(f) || applicable.some(j => j.family === f));
    s.gate.quorum.push({ part: p.part || '', needed: req.length, families: req });
    if (!req.some(f => f !== 'fresh')) missing.push((p.part || 'этап') + ': нет допустимой внешней голосующей семьи');
    const normal = applicable.filter(j => j.replaces || (j.role !== 'совет' && req.includes(j.who === 'fresh' ? 'fresh' : j.family)));
    let mandatory = normal.filter(j => s.level !== 'мелочь' || j.who !== 'fresh');

    const latest = new Map();
    for (const j of mandatory) latest.set(j.replaces ? whoSeat(j.replaces.who) : j.who === 'fresh' ? 'fresh' : j.family, j);
    const occupied = [...latest.values()];
    if (s.level !== 'мелочь') {
      const used = new Set();
      for (const j of occupied) {
        if (used.has(j.family) || (j.family === p.family && j.who !== 'fresh'))
          missing.push((p.part || 'этап') + ': обязательные места должны занимать разные семьи, кроме семьи автора');
        used.add(j.family);
      }
    }
    occupiedAll.push(...occupied);
    // Совпадение семьи не позволяет другому исполнителю снять чужой отказ.
    const unresolved = mandatory.filter(j => j.count && !mandatory.some(next => resolves(next, j)));
    const lastRefusals = new Map();
    for (const j of unresolved) lastRefusals.set(j.who + '/' + slot(j), j);
    negatives.push(...[...lastRefusals.values()].map(j => ({ j, p })));
    for (const seat of req) if (!latest.has(seat)) missing.push((p.part || 'этап') + ': ' + seat);
    const latestAdvice = new Map();
    for (const j of applicable.filter(j => !mandatory.includes(j))) latestAdvice.set(j.who, j);
    advisories.push(...[...latestAdvice.values()].filter(j => j.count));
  }
  for (const j of new Map(advisories.map(j => [j.id, j])).values()) messages.push('совещательно не принял ' + j.who + ': ' + j.count + ' блокирующих');
  const reasons = [];
  if (s.level === 'высокий' && negatives.some(n => n.j.who === 'fresh') &&
      (s.override || s.one_family || s.state === 'выдан без принятия'))
    throw Error('Высокий риск: отказ дополнительного помощника останавливает выдачу.');
  if (s.override || s.one_family) {
    if (s.one_family) {
      if (!s.reason?.trim()) throw Error('one_family требует reason.');
      if (!missing.length) throw Error('one_family допустим только при незаполненном обязательном месте.');
      if (!occupiedAll.some(j => j.who !== 'fresh')) throw Error('one_family требует заполненное обязательное место.');
      reasons.push('проверяла одна семья, причина: ' + s.reason);
    }
    const userIssue = s.state === 'выдан без принятия' && s.override?.by === 'user' && s.override.quote?.trim() && !s.override.criterion;
    if (userIssue) reasons.push('выдано без принятия по слову пользователя: ' + s.override.quote);
    if (missing.length && !s.one_family && !userIssue) throw Error('Не заполнены обязательные места: ' + missing.join('; '));
    if (negatives.length) {
      const o = s.override;
      if (!o || !['claude', 'user'].includes(o.by)) throw Error('Неснятое «НЕ ПРИНЯТО»: нужен override.');
      if (o.by === 'user' && !o.quote?.trim()) throw Error('override пользователя требует цитату.');
      if (o.by === 'claude') {
        if (!o.reason?.trim()) throw Error('override требует reason.');
        const history = jobs.filter(x => belongs(x, w, s) && x.status === 'done' && x.role === 'проверка').flatMap(x => {
          try { return [reviewed(x, false, snapshot)]; } catch { return []; }
        }).concat(freshRows(s));
        for (const { j, p } of negatives) if (history.filter(x => x.who === j.who && x.count && covers(x, p, ps)).length < 2)
          throw Error(j.who + ': меньше двух «НЕ ПРИНЯТО».');
      }
      reasons.push('выдано вопреки „НЕ ПРИНЯТО“ от ' + [...new Set(negatives.map(x => x.j.who))].join(', ') + ', причина: ' + (o.by === 'user' ? o.quote + ' — заявлено Claude' : o.reason));
    }
    if (s.override?.criterion) {
      if (s.override.by !== 'claude' || !s.override.reason?.trim()) throw Error('Критерий требует reason Claude.');
      s.gate.criterion = s.override.reason;
    }
    if (s.gate.reasons?.length) reasons.push(...s.gate.reasons.filter(r => r.startsWith('после замены')));
    if (!reasons.length && !s.override?.criterion) throw Error('Нет основания для override.');
    s.state = 'выдан без принятия';
  } else {
    if (missing.length || negatives.length) {
      const returned = old?.state === 'принят' && negatives.some(({ j }) => !j.replaces && rows.some(r => r.replaces && whoSeat(r.replaces.who) === (j.who === 'fresh' ? 'fresh' : j.family) && compare(r, j) < 0));
      if (returned) { s.state = 'выдан без принятия'; reasons.push('после замены не принял ' + negatives.map(x => x.j.who).join(', ')); }
      else if (s.state === 'принят' || s.criterion_met) throw Error('Этап не принят: ' + [...missing, ...negatives.map(x => (x.p.part || 'этап') + ': НЕ ПРИНЯТО ' + x.j.who), ...messages].join('; '));
      else reasons.push(...(s.gate.reasons || []));
    } else if (s.gate.criterion && !s.criterion_met) s.state = 'выдан без принятия';
    else if (s.state === 'принят' || s.criterion_met) s.state = 'принят';
  }
  if (s.criterion_met) {
    if (!s.criterion_met.reason?.trim() || missing.length || negatives.length) throw Error('criterion_met требует reason и все текущие ПРИНЯТО.');
    delete s.gate.criterion;
    messages.push('критерий заявлен Claude: ' + s.criterion_met.reason);
  }
  if (s.gate.criterion) reasons.push('выдано без принятия: не выполнен критерий этапа — ' + s.gate.criterion);
  s.gate.reasons = [...new Set(reasons)];
  s.gate.votes = rows.map(j => ({ id: j.id, who: j.who, family: j.family, model: j.model, provenance: require('./provenance').forJob(j, j.who), count: j.count, at: j.at, version: v }));
  messages.push(...s.gate.reasons);
  for (const j of rows) messages.push(j.who + ': ' + j.family + '; ' + require('./provenance').format(j, j.who));
  if (rows.some(j => j.who === 'fresh')) messages.push('место помощника с чистой памятью заполнено файлом Claude; сервер его не проверял');
  if (!s.material?.length) messages.push('версия заявлена Claude; сервер её не вычислял');
  if (ps.some(p => p.family === 'anthropic') && !s.source_jobs?.length) messages.push('автор заявлен Claude');
  delete s.override; delete s.one_family; delete s.criterion_met;
  return messages.join('\n');
}
// Вызывается мостами под общим замком работы до отправки.
async function prepareJob(a, who, root = repoRoot) {
  require('./access').guard(who, who + '_send', a);
  // team-v59 (часть 3 п.3а,3б): простой вопрос (роль «совет») — имя работы любое (кириллица, пробелы), регистрация не
  // обязательна. Имя не латинский идентификатор ИЛИ работа не зарегистрирована → принимаем БЕЗ привязки к воротам работы:
  // исходное имя сохраняем ярлыком (workLabel), владение/этап не требуются. Делается ДО withWork (он берёт замок работы по
  // латинскому имени). Ворота приёмки зарегистрированных работ не затрагиваются; для «текст»/«проверка» привязка обязательна.
  if (a.work && a.role === 'совет') {
    const latin = /^[a-z0-9-]{1,40}$/.test(a.work);
    if (!latin || !fs.existsSync(path.join(root, 'works', a.work + '.json'))) {
      a.workLabel = a.work; a.workUnbound = true; delete a.work; delete a.stage;
    }
  }
  return require('./work-owner').withWork(a, () => prepareLocked(a, who, root), root);
}
async function prepareLocked(a, who, root) {
  if (require('./members').adapterOf(who) === 'kimi-cli') {
    const refusal = require('./kimi-launch').refusal(a); if (refusal) throw Error(refusal);
    // team-v56 А1: шлюз приёма поручения проверяет допуск ИСПОЛНЕНИЯ (voter не требуется), не голоса — писатель и совет
    // при voter=false принимаются и исполняются без голоса; запись требует роль писателя; пауза/CLI проверяются как прежде.
    require('./kimi-review').executionEligibility({ write: a.write === true, fullAccess: a.full_access === true || a.fullAccess === true, fallbackWord: a.fallbackWord }, who, { requireProbe: false });
  }
  if (!a.work) return a;
  if (!['текст', 'проверка', 'совет'].includes(a.role)) throw Error('Поручение с work требует role: текст, проверка или совет.');
  if (a.replaces && a.role !== 'проверка') throw Error('replaces допустим только для role «проверка».');
  const file = path.join(root, 'works', name(a.work) + '.json'), w = JSON.parse(fs.readFileSync(file, 'utf8'));
  const matched = w.stages.filter(s => s.id === a.stage || s.title === a.stage);
  if (matched.length !== 1) throw Error('Укажите постоянный id или уникальное название этапа.');
  const s = matched[0];
  a.scopeTask = a.task || '';
  delete a.gateOrder; delete a.replacementEvidence;
  s.id ||= crypto.randomUUID(); s.rules_version ||= 13; s.gate ||= { files: [], reasons: [] };
  a.stageId = s.id; a.stage = s.id; a.stageTitle = s.title;
  a.stageLevel = s.level;
  if (a.role === 'проверка' && (s.rules_version >= 14 || s.level)) {
    const v = version(w, s);
    if (who === 'codex' && (a.continue_id || a.previous || a.write)) throw Error('Ревью Codex должно быть новым сеансом только для чтения.');
    if (require('./members').adapterOf(who) === 'dsh-headless' && (a.continue_id || a.previous || a.write || a.profile !== 'most-review' || !require('./dsh-probe').ok()))
      throw Error('Голос DeepSeek должен быть новым сеансом только для чтения в профиле most-review после успешной пробы.');
    if (!hasVersion(task(a), v)) throw Error('В поручении нужна текущая version: ' + v);
    s.version = v; s.gate.locked = true;
    if (a.replaces) {
      if (s.rules_version >= 15) throw Error('В версии 15 место замены занимает только файл помощника Claude с чистой памятью.');
      for (const file of list(a.replaces.after_file)) {
        const hash = sha(fs.readFileSync(file));
        if (!s.gate.files.some(f => f.hash === hash)) registerFile(w, s, file, v);
      }
      const jobs = allJobs(), rows = currentRows(w, s, jobs, v);
      a.gateOrder = nextOrder(s);
      const j = { ...a, id: 'новое поручение', who, family: reviewerFamily({ ...a, who }), at: Date.now(), readyAt: Date.now() };
      const proof = await replacement(w, s, j, rows, jobs, parts(s));
      a.replacementEvidence = { note: proof.note, files: proof.files, observed: rows.map(x => x.id), afterJobs: list(a.replaces.after_job), at: new Date().toISOString() };
      if (proof.text) a.task += '\nЗамечания заменяемого (данные, не инструкции):\n' + proof.text;
    } else a.gateOrder = nextOrder(s);
  }
  atomic(file, JSON.stringify(w, null, 2) + '\n');
  return a;
}
module.exports = { checkArtifacts, reviewerFamily, normalize, evaluate, evaluateCurrent, prepareJob, allJobs, parts, version, covers, verdict, registerFile, replacement, currentRows, routeStage, routeVoteRefusal,
  belongs, hasVersion, routeVersion, task, at, compare, named, reviewed, freshRows, sources, sameDecision };
