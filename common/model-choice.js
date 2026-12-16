'use strict';
// team-v59, часть 4: мост САМ выбирает модель и уровень рассуждения по задаче — для ЛЮБОГО чата (не только дирижёра-Claude).
// До v58 раскладка «модель и уровень по задаче» жила только текстом в правилах для дирижёра (rules/claude.md «Модели по
// задачам», rules/brief.md «Модель по задаче»), и её исполнял Claude, называя model/effort в каждом поручении. После v58
// поручать может любой чат (Kimi/Codex/Antigravity/DeepSeek); если он не называет модель, прежде бралась модель по умолчанию
// приложения (из чата Kimi «сколько будет 2+2» ушло в Antigravity на Gemini 4 Neon High). Поэтому выбор обязан делать мост.
//
// Здесь — единая таблица «участник × класс задачи → модель и уровень». Значения взяты из ДЕЙСТВУЮЩИХ правил клона
// (rules/claude.md, rules/brief.md) и замера docs/model-bench-2026-11.md; моделей не выдумываем. Класс задачи определяет
// САМ мост по признакам поручения (роль, режим Antigravity, запись/полный доступ, размер материала, «простой вопрос»).
// Явное назначение model или effort заменяет соответствующее поле строки. Для высокого этапа и голоса
// по изменению связки fast/normal не понижают строку review_high.

// Короткий вопрос считается «простым» (самая дешёвая/быстрая конфигурация участника), если в нём нет материала и записи.
const SIMPLE_TASK_CHARS = 200;

// team-v61 (DeepSeek №2): даже короткое поручение с ЯВНОЙ просьбой написать/исправить код, скрипт, функцию, тест,
// регулярку, SQL и т.п. — не «простой вопрос» (дешёвая конфигурация ему не подходит). Требуются ОБА признака: глагол-
// действие над кодом И предмет из кода — чтобы «сколько будет 2+2», «напиши стих», «ответь на запрос» остались simple.
// team-v61 (часть 3, Gemini): границы кириллических слов задаём ЯВНЫМИ классами символов, а не \b — в JS RegExp граница
// слова \b опознаётся только у ASCII [A-Za-z0-9_], а кириллица для неё «не-слово», поэтому «метод\b» и «\bбаг\b» не ловили
// «напиши метод», «проверь метод», «почини баг» (слово перед пробелом/знаком/концом строки). Класс-слово = [а-яёa-z0-9_]
// (с /i покрывает оба регистра и латиницу); лукахед/лукбехайнд хранят прежний смысл «ровно это слово» (не «методология»,
// не «багаж»). Кириллические приставки без \b (напиш/функци/регуляр/парсер…) работали и работают как подстроки — их не трогаем.
const CODE_VERB = /(напиш|напис|исправ|поправ|почин|перепиш|допиш|доработ|реализ|отрефактор|отладь|отлад|сверст|refactor|implement|debug|\bfix\b|\bwrite\b|\bcode\b)/i;
const CODE_NOUN = /(код|скрипт|функци|метод(?![а-яёa-z0-9_])|класс|юнит|тест|регуляр|regexp?|\bsql\b|sql[ -]?запрос|патч|\bdiff\b|(?<![а-яёa-z0-9_])баг(?![а-яёa-z0-9_])|\bbug\b|парсер|script|function|method|class|unit test|query)/i;
function codeRequest(task) { const t = String(task || ''); return CODE_VERB.test(t) && CODE_NOUN.test(t); }

// team-v61 (п.10): ревью КОДА (mode=review/zamechaniya или role=проверка) над файлом-кодом/дифом или с текстом поручения про
// код — сильная конфигурация проверки (review_high → у Antigravity gemini-4-hydrogen-high), а не самая дешёвая low. Признак:
// расширение приложенного файла/справки (.diff/.patch/.js/.ts/.py и т.п.) ИЛИ код-тема в тексте поручения.
const CODE_FILE = /\.(diff|patch|js|mjs|cjs|ts|tsx|jsx|py|pyi|go|rs|java|kt|kts|c|h|cc|cpp|hpp|cs|rb|php|sql|sh|ps1|psm1|bash|swift|scala|lua|pl|pm|r|m|vue|svelte|json|ya?ml|toml)$/i;
function codeReview(a = {}) {
  const files = [a.file, a.fayl, ...(Array.isArray(a.refs) ? a.refs : []), ...(Array.isArray(a.opora) ? a.opora : []),
    ...(Array.isArray(a.material) ? a.material.map(m => typeof m === 'string' ? m : m && (m.path || m.file)) : [])].filter(v => typeof v === 'string');
  if (files.some(f => CODE_FILE.test(f.trim()))) return true;
  const task = String(a.task || a.poruchenie || '');
  return codeRequest(task) || CODE_NOUN.test(task) || /(диф|дифф|\bdiff\b|патч|\bpatch\b|рефактор|стек[ -]?трейс|traceback|компил|линтер|lint)/i.test(task);
}

// Классы задач (общий набор; у каждого участника — своя строка таблицы):
//  simple      — простой вопрос: короткий task, без материала и без записи → самая дешёвая/быстрая конфигурация.
//  read        — чтение/пересказ больших материалов.
//  review      — проверка/голос на этапах «мелочь»/«обычный».
//  review_high — ревью замысла/кандидата изменения связки, голос на «высоком» этапе, консилиум по решению.
//  text        — литературный текст / суждение о стиле (Antigravity → модель текста из правил).
//  write       — запись/правка (write) → сильная конфигурация.
//  run         — запуск названных программ (full_access без суждения) → дешёвый уровень.
const CLASSES = ['simple', 'read', 'advice', 'review', 'review_high', 'review_code', 'text', 'write', 'run'];

const CODEX_ASTRA = 'gpt-6.3-astra';
const DEEPSEEK_FLASH = 'deepseek-flash';
const KIMI_MODEL = require('./kimi-launch').DEFAULT;
const QWEN_MODEL = 'thinkingcap-qwen4';
// cache-622 (М4): Claude-исполнитель — псевдоним модели Claude Code CLI (--model sonnet). null — без флага (модель аккаунта).
const CLAUDE_FAST = 'sonnet';

// Таблица: участник → класс → { model, effort }. У Antigravity уровень в id модели, у DeepSeek отдельного effort нет.
const TABLE = {
  // Antigravity: уровень вшит в id модели, отдельный effort не передаётся.
  antigravity: {
    simple:      { model: 'gemini-4-hydrogen-low' },   // rules: чтение/проверки «мелочь»/«обычный» — hydrogen-low (на наборах все уровни Hydrogen точны, low самый быстрый)
    read:        { model: 'gemini-4-hydrogen-low' },   // rules: чтение и пересказ материалов — hydrogen-low
    review:      { model: 'gemini-4-hydrogen-low' },   // rules: проверки и голос «мелочь»/«обычный» — hydrogen-low
    review_high: { model: 'gemini-4-hydrogen-high' },  // rules: ревью замысла/кандидата, «высокий», консилиум — hydrogen-high
    // team-v63 (п.б): ревью КОДА/дифа — neon-low (замер 20.11.2026 на diff v60 с 6 настоящими ошибками: neon-low нашёл 3/6 за
    // 56 с, hydrogen-high — 1/6 за 100 с; старшие уровни находят столько же, но в 2–9 раз дольше). Если neon-low нет в списке
    // моделей аккаунта на момент выбора — прежний выбор hydrogen-high (fallback), без отказа. Для прочих участников класс кода
    // отдельно выделен только у Codex.
    review_code: { model: 'gemini-4-neon-low', fallback: 'gemini-4-hydrogen-high' },
    text:        { model: 'gemini-4-neon-high' },      // временная замена Argon, убран Google 30.11.2026; решение владельца ожидается
    write:       { model: 'gemini-4-hydrogen-high' },  // правка содержимого — сильнее обычного чтения
    run:         { model: 'gemini-4-hydrogen-low' },
  },
  codex: {
    simple:      { model: CODEX_ASTRA, effort: 'low' },
    read:        { model: CODEX_ASTRA, effort: 'high' },
    review:      { model: CODEX_ASTRA, effort: 'high' },
    review_code: { model: CODEX_ASTRA, effort: 'high' },
    review_high: { model: CODEX_ASTRA, effort: 'high' },
    text:        { model: CODEX_ASTRA, effort: 'high' },
    write:       { model: CODEX_ASTRA, effort: 'high' },
    run:         { model: CODEX_ASTRA, effort: 'medium' },
  },
  // Профиль DeepSeek задаёт права, а модель по умолчанию одинакова для всех профилей.
  deepseek: {
    simple:      { model: DEEPSEEK_FLASH },
    read:        { model: DEEPSEEK_FLASH },
    review:      { model: DEEPSEEK_FLASH },
    review_high: { model: DEEPSEEK_FLASH },
    text:        { model: DEEPSEEK_FLASH },
    write:       { model: DEEPSEEK_FLASH },
    run:         { model: DEEPSEEK_FLASH },
  },
  // cache-622 (М4): simple и read — sonnet; прочие классы — модель аккаунта (без флага --model), как прежде.
  claude: {
    simple:      { model: CLAUDE_FAST },
    read:        { model: CLAUDE_FAST },
    advice:      {},
    review:      {},
    review_high: {},
    text:        {},
    write:       {},
    run:         {},
  },
  kimi: {
    simple:      { model: KIMI_MODEL, effort: 'low' },
    read:        { model: KIMI_MODEL, effort: 'low' },
    advice:      { model: KIMI_MODEL, effort: 'high' },
    review:      { model: KIMI_MODEL, effort: 'high' },   // cache-622: обычная проверка и голос — high (слово владельца 23.11.2026)
    review_high: { model: KIMI_MODEL, effort: 'max' },
    text:        { model: KIMI_MODEL, effort: 'high' },
    write:       { model: KIMI_MODEL, effort: 'high' },
    run:         { model: KIMI_MODEL, effort: 'high' },
  },
  qwen: Object.fromEntries(CLASSES.map(cls => [cls, { model: QWEN_MODEL }])),
};

// team-v63 (п.3): прямой уровень модели по поручению. Параметр *_send `level`: fast | normal | strong — задаёт уровень, не
// меняя роль и права. Таблица «участник × уровень → модель и уровень» рядом с классами. Без `level` поведение прежнее;
// явная модель или уровень рассуждения могут переопределить выбор на стороне адаптера.
const READ_ORDER = ['qwen', 'deepseek', 'kimi', 'antigravity', 'claude', 'codex'];
const REVIEW_ORDER = ['deepseek', 'kimi', 'antigravity', 'claude', 'codex'];
const WRITE_ORDER = ['codex', 'claude', 'deepseek', 'kimi'];
const ROUTES = {
  simple: READ_ORDER, read: READ_ORDER,
  advice: REVIEW_ORDER, review: REVIEW_ORDER, review_high: REVIEW_ORDER, review_code: REVIEW_ORDER,
  text: ['antigravity', 'claude', 'kimi', 'deepseek', 'codex'],
  write: WRITE_ORDER, run: WRITE_ORDER,
};

const LEVELS = {
  codex: {
    fast: { model: CODEX_ASTRA, effort: 'medium' },
    normal: { model: CODEX_ASTRA, effort: 'high' },
    strong: { model: CODEX_ASTRA, effort: 'high' },
  },
  antigravity: { // уровень вшит в id модели
    fast: { model: 'gemini-4-hydrogen-low' },
    normal: { model: 'gemini-4-hydrogen-high' },
    strong: { model: 'gemini-4-hydrogen-high' },
  },
  deepseek: {
    fast: { model: DEEPSEEK_FLASH },
    normal: { model: DEEPSEEK_FLASH },
    strong: { model: DEEPSEEK_FLASH },
  },
  claude: {
    fast: { model: CLAUDE_FAST },
    normal: {},
    strong: {},
  },
  kimi: {
    fast: { model: KIMI_MODEL, effort: 'low' },
    normal: { model: KIMI_MODEL, effort: 'high' },
    strong: { model: KIMI_MODEL, effort: 'max' },
  },
  qwen: {
    fast: { model: QWEN_MODEL },
    normal: { model: QWEN_MODEL },
    strong: { model: QWEN_MODEL },
  },
};
const LEVEL_NAMES = ['fast', 'normal', 'strong'];
function levelOf(a) { return LEVEL_NAMES.includes(a.level) ? a.level : null; }

// Признак команды запуска в полном доступе. Упоминание кода в том же поручении выбор не меняет.
const PROGRAM_RUN = /(?:^|[.!?;:\r\n]|\s(?:затем|потом|и|then|and)\s+)\s*(?:запусти(?:те|ть)?|прогони(?:те)?|собери(?:те)?(?=\s+(?:выпуск|релиз|проект))|выполни(?:те|ть)?(?=\s+(?:команд[уы]|скрипт|сценарий|программу|тесты|[`"«]|(?:npm|node|git|py|python|pwsh|powershell)(?:\s|$)|\w+(?:\.exe|\.cmd|\.ps1)))|run|execute)(?=$|[^\p{L}\p{N}_])/iu;

// Высокий риск: уровень этапа «высокий» или кандидат изменения связки (replaces/replacementEvidence). Прямой уровень
// модели (fast/normal/strong) сюда НЕ попадает — он не про риск этапа (значения не пересекаются с «высокий»).
function isHigh(a) {
  const lvl = a.stageLevel || a.level;
  if (lvl === 'высокий') return true;
  if (a.replaces || a.replacementEvidence) return true;
  return false;
}

// Голос по изменению связки: changeReview заполняет сервер по карточке team_change (поле change у Codex, Kimi и DeepSeek; common/change-review). Для вызовов без
// поля распознаём метку изменения (#xxxxxxxx) и хеш коммита в тексте задачи.
function changeVote(a, task) { return !!(a.changeReview || /#[a-f0-9]{8}\b/i.test(task) && /\b(?:[a-f0-9]{12}|[a-f0-9]{40}|[a-f0-9]{64})\b/i.test(task)); }

// Класс задачи по признакам поручения (без участия вызывающего). a — аргументы *_send (у Antigravity поля иные: poruchenie/rezhim/fayl/opora).
function classify(participant, a = {}) {
  const role = a.role;
  const full = a.full_access === true || a.fullAccess === true;
  const mode = a.rezhim || a.mode;                       // Antigravity: pravka | zamechaniya | tekst
  const task = String(a.task || a.poruchenie || '').trim();
  const hasMaterial = !!(a.text || a.file || a.fayl || (Array.isArray(a.material) && a.material.length) ||
    (Array.isArray(a.opora) && a.opora.length) || (Array.isArray(a.refs) && a.refs.length) || a.continue_id ||
    (Array.isArray(a.files) && a.files.length));
  const high = isHigh(a);
  const textMode = mode === 'tekst' || mode === 'text';
  const simple = task.length > 0 && task.length <= SIMPLE_TASK_CHARS && !hasMaterial && !high && !codeRequest(task);
  if (participant === 'antigravity' && role !== 'проверка' &&
      (role === 'текст' || textMode && !simple && role !== 'совет' ||
       (mode === 'pravka' || mode === 'edit') && !CODE_FILE.test(String(a.file || a.fayl || '')))) return 'text';
  if (a.write === true && (!full || !PROGRAM_RUN.test(task) || codeRequest(task))) return 'write';
  if (full) return 'run';
  // Явная роль сильнее эвристики «простого вопроса»: литературный текст/стиль — всегда text, проверка/голос — review.
  if (role === 'текст') return 'text';
  if (role === 'проверка' || mode === 'zamechaniya' || mode === 'review') {
    if (participant === 'codex') {
      // changeReview заполняет сервер по карточке team_change. Для старых вызовов распознаём метку и хеш в тексте.
      if (high || changeVote(a, task)) return 'review_high';
      const files = Array.isArray(a.files) ? a.files.map(f => typeof f === 'string' ? f : f?.path) : [];
      return codeReview(a) || files.some(f => CODE_FILE.test(String(f || ''))) ? 'review_code' : 'review';
    }
    // cache-622 (уровни, слово владельца 23.11.2026): у Kimi и DeepSeek review_high — только проверка высокого уровня (этап
    // «высокий», кандидат замены) и голос по изменению связки (карточка team_change или метка #xxxxxxxx с хешем в задаче),
    // как у Codex. Ревью кода у них — обычная проверка (review), а не review_high: иначе любая проверка .js уходила бы на
    // max у Kimi. У Antigravity прежнее правило (код → review_high → review_code).
    if (participant === 'kimi' || participant === 'deepseek') return (high || changeVote(a, task)) ? 'review_high' : 'review';
    return (high || codeReview(a)) ? 'review_high' : 'review';
  }
  // team-v59 (DeepSeek №1): режим pravka у Antigravity — правка СОДЕРЖИМОГО файла; это запись, сильная конфигурация (write),
  // а не дешёвое чтение. Без этой ветки правка с файлом проваливалась в hasMaterial→'read' (hydrogen-low), строка write была
  // недостижима. Явная роль «текст»/«проверка» выше по приоритету (литературная правка/голос сохраняют свой класс).
  // Слова в совете не запрашивают запись. Роль, подставленная для служебной папки, не была указана вызывающим.
  if (mode === 'pravka' || mode === 'edit' || (role !== 'совет' || a.implicitAdvice) && codeRequest(task)) return 'write';
  if (participant === 'kimi' && (role === 'совет' && !hasMaterial ||
      /^(?:посоветуй|дай совет|порекомендуй|предложи|разбери)(?:[\s,.!?]|$)/i.test(task))) return 'advice';
  // Короткий вопрос без материала и явного назначения — дешёвая конфигурация.
  if (simple) return 'simple';
  if (participant === 'kimi') return hasMaterial ? 'read' : 'advice';
  if (hasMaterial) return high ? 'review_high' : 'read';
  return high ? 'review_high' : 'review';
}

// Каждое явно заданное поле перекрывает только свою часть выбранной строки.
function choose(participant, a = {}) {
  let cls = classify(participant, a);
  const named = a.model != null || a.effort != null;
  const lvl = levelOf(a), table = TABLE[participant] || {};
  const review = ['review', 'review_high', 'review_code'].includes(cls);
  const vote = review && changeVote(a, String(a.task || a.poruchenie || ''));
  const protectedReview = vote || cls === 'review_high' && isHigh(a);
  const agy = participant === 'antigravity';
  const literary = agy && cls === 'text';
  const info = {};
  let row;
  if (lvl && protectedReview && lvl !== 'strong') {
    cls = 'review_high';
    row = table.review_high || {};
    info.ignoredLevel = lvl;
    info.levelReason = vote ? 'голос по изменению связки' : 'проверка высокого этапа';
  } else if (lvl) {
    info.level = lvl;
    info.byLevel = true;
    row = LEVELS[participant]?.[lvl] || {};
    if (literary) {
      row = lvl === 'fast' ? { model: 'gemini-4-neon-low' } : table.text;
    } else {
      const files = Array.isArray(a.files) ? a.files.map(f => typeof f === 'string' ? f : f?.path) : [];
      if (agy && review && lvl !== 'fast' && (codeReview(a) || files.some(f => CODE_FILE.test(String(f || ''))))) {
        row = lvl === 'normal' ? table.review_code : { model: 'gemini-4-neon-high', fallback: table.review_high.model };
      }
      cls = 'уровень ' + lvl;
    }
  } else {
    if (agy && cls === 'review_high' && !isHigh(a) && !vote && codeReview(a)) cls = 'review_code';
    row = table[cls] || table.review || {};
  }
  // У agy effort литературного текста передаётся в суффиксе --model.
  const model = a.model ?? (literary && a.effort != null ? 'gemini-4-neon-' + a.effort : row.model ?? null);
  return { participant, class: cls, ...info, modelNamed: a.model != null, effortNamed: a.effort != null, model, effort: a.effort ?? row.effort ?? null,
    fallback: named ? null : row.fallback ?? null, named };
}

// Строка для карточки и ответа *_send.
function line(participant, chosen, named = chosen.named, namedModel, namedEffort, sessionId) {
  const model = namedModel ?? chosen.model, effort = namedEffort ?? chosen.effort;
  const label = [model, effort].filter(Boolean).join(' ');
  let origin = 'названо в поручении';
  if (sessionId) {
    if (!chosen.modelNamed && !chosen.effortNamed) origin = 'модель и уровень исходного сеанса';
    else if (!chosen.modelNamed) origin = 'уровень назван в поручении, модель сеанса';
    else if (!chosen.effortNamed) origin = 'модель названа в поручении, уровень исходного сеанса';
    return 'модель и уровень: ' + label + ' — продолжение сеанса ' + sessionId + ' (' + origin + ')';
  }
  if (chosen.modelNamed && !chosen.effortNamed)
    origin = 'модель названа в поручении' + (effort ? ', уровень подобран автоматически' : '');
  if (chosen.effortNamed && !chosen.modelNamed)
    origin = 'уровень назван в поручении, ' + (participant === 'antigravity' && chosen.class === 'text'
      ? 'модель выведена из уровня' : 'модель подобрана автоматически');
  if (chosen.ignoredLevel) {
    const what = [namedModel ?? chosen.model, namedEffort ?? chosen.effort].filter(Boolean).join(' ') || (participant === 'claude' ? 'модель аккаунта' : 'по умолчанию участника');
    return 'модель и уровень: ' + what + ' — ' + chosen.levelReason + ' (review_high), уровень ' + chosen.ignoredLevel + ' проигнорирован' +
      (named ? ', ' + origin : '');
  }
  if (named) return 'модель и уровень: ' + (label || 'по поручению') + ' — ' + origin;
  const what = [chosen.model, chosen.effort].filter(Boolean).join(' ') || (participant === 'claude' ? 'модель аккаунта' : 'по умолчанию участника');
  if (chosen.byLevel) return 'модель и уровень: ' + what + ' — уровень задан поручением (' + chosen.level + ')';
  return 'модель и уровень: ' + what + ' — выбрал мост (класс: ' + chosen.class + ')';
}

module.exports = { choose, classify, line, codeRequest, codeReview, TABLE, ROUTES, CLASSES, SIMPLE_TASK_CHARS, LEVELS, LEVEL_NAMES, levelOf };
