'use strict';
// team-v59 часть 4 (task4): мост САМ выбирает модель и уровень по задаче — для любого чата (common/model-choice.js).
//  - простой вопрос каждому участнику → дешёвая конфигурация;
//  - проверка/голос → по таблице; литературный текст Antigravity → модель текста;
//  - явно названная модель/уровень не подменяются;
//  - выбор попадает в аргументы запуска адаптера (как их строит сервер) и в строку карточки/ответа.
const assert = require('assert');
const mc = require('../common/model-choice');
const tests = [];
const T = (n, f) => tests.push([n, f]);

T('630: замена защищена как высокий этап, автоматически выбранный уровень не приписан автору', () => {
  for (const risk of [{ replaces: { who: 'kimi' } }, { replacementEvidence: { at: 'now' } }]) {
    const c = mc.choose('codex', { role: 'проверка', task: 'Оцени', level: 'fast', ...risk });
    assert.equal(c.ignoredLevel, 'fast');
    assert.equal(c.class, 'review_high');
  }
  for (const participant of ['codex', 'kimi']) {
    const choice = mc.choose(participant, { task: 'Оцени', role: 'совет', model: 'specific' });
    const text = mc.line(participant, choice, true, choice.model, choice.effort);
    assert.match(text, /модель названа в поручении, уровень подобран автоматически/);
    assert.doesNotMatch(text, /названо в поручении/);
  }
});

T('630: источник модели по одному полю, литературному уровню и продолжению', () => {
  const only = mc.choose('kimi', { effort: 'high', role: 'совет' });
  assert.match(mc.line('kimi', only), /уровень назван в поручении, модель подобрана автоматически/);
  const resumed = mc.line('kimi', only, true, 'prior-model', 'high', 'id1');
  assert.match(resumed, /prior-model high .*продолжение сеанса id1 .*уровень назван в поручении, модель сеанса/);
  assert.doesNotMatch(resumed, /подобрана автоматически/);
  const ownModel = mc.choose('kimi', { model: 'specific', role: 'совет' });
  assert.match(mc.line('kimi', ownModel, true, 'specific', 'max', 'id2'), /модель названа в поручении, уровень исходного сеанса/);
  const text = mc.choose('antigravity', { role: 'текст', task: 'Рассказ', effort: 'high' });
  assert.match(mc.line('antigravity', text), /gemini-4-neon-high .*уровень назван в поручении, модель выведена из уровня/);
  const model = mc.choose('antigravity', { role: 'текст', model: 'gemini-4-neon-high' });
  assert.match(mc.line('antigravity', model), /модель названа в поручении$/);
});

// (1) Простой короткий вопрос без материала и записи → самая дешёвая/быстрая конфигурация участника.
T('простой вопрос каждому участнику → дешёвая конфигурация', () => {
  const q = { task: 'сколько будет 2+2' };
  assert.deepEqual(pick(mc.choose('antigravity', { ...q, rezhim: 'tekst' })), { class: 'simple', model: 'gemini-4-hydrogen-low', effort: null });
  assert.deepEqual(pick(mc.choose('codex', q)), { class: 'simple', model: 'gpt-6.3-astra', effort: 'low' });
  assert.deepEqual(pick(mc.choose('deepseek', { ...q, role: 'совет' })), { class: 'simple', model: 'deepseek-flash', effort: null });
  assert.deepEqual(pick(mc.choose('kimi', { ...q, role: 'совет' })), { class: 'advice', model: 'kimi-code/k3.1-pro', effort: 'high' });
});

// (2) Проверка/голос → по таблице (обычный этап). Высокий этап НЕ-кода поднимает Antigravity до hydrogen-high.
// team-v61 (п.10): ревью НЕ-кода (прозаический текст/ответ, без код-файла и без код-темы) остаётся обычным review (low у
// Antigravity). team-v63 (п.б): ревью КОДА/дифа у Antigravity теперь neon-low (замер 20.11.2026) — отдельно в
// tests/team-v61-night.js и tests/team-v63-scenario.js.
T('проверка/голос не-кода → по таблице; высокий этап не-кода поднимает Antigravity', () => {
  assert.equal(mc.choose('antigravity', { poruchenie: 'дай замечания по тексту рассказа', rezhim: 'zamechaniya' }).model, 'gemini-4-hydrogen-low');
  assert.equal(mc.choose('antigravity', { poruchenie: 'ревью кандидата замысла', rezhim: 'zamechaniya', fayl: 'замысел.md', level: 'высокий' }).model, 'gemini-4-hydrogen-high');
  assert.deepEqual(pick(mc.choose('codex', { task: 'оцени ответ помощника', role: 'проверка' })), { class: 'review', model: 'gpt-6.3-astra', effort: 'high' });
  assert.equal(mc.choose('deepseek', { task: 'голос', role: 'проверка' }).model, 'deepseek-flash');
});

T('Codex — чтение, запись кода, запуск программ, ревью кода и голос по изменению связки', () => {
  const review = { task: 'проверь патч', role: 'проверка' };
  const cases = [
    [{ task: 'прочитай', files: ['report.md'] }, 'read', 'gpt-6.3-astra', 'high'],
    [{ task: 'запусти тесты', write: true, full_access: true }, 'run', 'gpt-6.3-astra', 'medium'],
    [{ task: 'Исправь код и запусти тесты', role: 'текст', write: true, full_access: true }, 'write', 'gpt-6.3-astra', 'high'],
    [{ task: 'Выполни `npm test` после того, как исправишь код', role: 'совет', write: true, full_access: true }, 'write', 'gpt-6.3-astra', 'high'],
    [{ task: 'Проверь правку кода. Выполни node tests/run.js', role: 'совет', write: true, full_access: true }, 'run', 'gpt-6.3-astra', 'medium'],
    [{ task: 'Запусти тесты для правки кода', write: true }, 'write', 'gpt-6.3-astra', 'high'],
    [{ task: 'Сохрани материалы отчёта', role: 'совет', write: true, full_access: true }, 'write', 'gpt-6.3-astra', 'high'],
    [{ task: 'подготовь отчёт', role: 'текст', write: true, full_access: true }, 'write', 'gpt-6.3-astra', 'high'],
    [{ task: 'напиши тесты', write: true, full_access: true }, 'write', 'gpt-6.3-astra', 'high'],
    [review, 'review_code', 'gpt-6.3-astra', 'high'],
    [{ ...review, stageLevel: 'высокий' }, 'review_high', 'gpt-6.3-astra', 'high'],
    [{ ...review, task: 'Голос #a1234567 ' + 'b'.repeat(40) }, 'review_high', 'gpt-6.3-astra', 'high'],
  ];
  for (const [args, cls, model, effort] of cases) assert.deepEqual(pick(mc.choose('codex', args)), { class: cls, model, effort });
});

T('Kimi — чтение low, совет с материалом high, проверка high, проверка высокого уровня max (cache-622)', () => {
  const material = { role: 'совет', files: ['report.md'] };
  assert.equal(mc.choose('kimi', { ...material, task: 'Прочитай отчёт' }).effort, 'low');
  assert.equal(mc.choose('kimi', { ...material, task: 'Предложи правки' }).effort, 'high');
  assert.equal(mc.choose('kimi', { ...material, role: 'проверка', task: 'Оцени отчёт' }).effort, 'high');
  // cache-622: ревью кода у Kimi — обычная проверка (high); max — этап «высокий», кандидат замены, голос по изменению связки.
  assert.deepEqual([mc.choose('kimi', { role: 'проверка', task: 'проверь патч', file: 'x.js' }).class, mc.choose('kimi', { role: 'проверка', task: 'проверь патч', file: 'x.js' }).effort], ['review', 'high']);
  assert.equal(mc.choose('kimi', { role: 'проверка', task: 'x', stageLevel: 'высокий' }).effort, 'max');
  assert.equal(mc.choose('kimi', { role: 'проверка', task: 'Голос #a1234567 ' + 'b'.repeat(40) }).effort, 'max');
  assert.equal(mc.choose('kimi', { role: 'проверка', task: 'x', replaces: { who: 'codex', reason: 'r' } }).effort, 'max');
  assert.equal(mc.choose('kimi', { role: 'совет', task: 'x', level: 'strong' }).effort, 'max');
});

T('DeepSeek — обычная и высокая проверка, голос и level=strong выбирают Flash', () => {
  const ds = a => { const c = mc.choose('deepseek', a); return [c.class, c.model]; };
  assert.deepEqual(ds({ role: 'проверка', task: 'оцени ответ' }), ['review', 'deepseek-flash']);
  assert.deepEqual(ds({ role: 'проверка', task: 'проверь патч', file: 'x.js' }), ['review', 'deepseek-flash']);
  assert.deepEqual(ds({ role: 'проверка', task: 'x', stageLevel: 'высокий' }), ['review_high', 'deepseek-flash']);
  assert.deepEqual(ds({ role: 'проверка', task: 'Голос #a1234567 ' + 'b'.repeat(40) }), ['review_high', 'deepseek-flash']);
  assert.deepEqual(ds({ role: 'совет', task: 'x', level: 'strong' }), ['уровень strong', 'deepseek-flash']);
  assert.deepEqual(ds({ role: 'совет', task: 'x', level: 'normal' }), ['уровень normal', 'deepseek-flash']);
});

T('cache-622 (М4): Claude-исполнитель — simple/read и level=fast → sonnet; прочее — модель аккаунта; model сильнее', () => {
  const cl = a => { const c = mc.choose('claude', a); return [c.class, c.model]; };
  assert.deepEqual(cl({ task: 'сколько будет 2+2' }), ['simple', 'sonnet']);
  assert.deepEqual(cl({ role: 'совет', task: 'перескажи', text: 'материал' }), ['read', 'sonnet']);
  assert.deepEqual(cl({ role: 'проверка', task: 'проверь', text: 'материал' }), ['review', null]);
  assert.deepEqual(cl({ role: 'текст', task: 'напиши абзац' }), ['text', null]);
  assert.deepEqual(cl({ role: 'совет', task: 'x', write: true }), ['write', null]);
  assert.deepEqual(cl({ role: 'совет', task: 'x', level: 'fast' }), ['уровень fast', 'sonnet']);
  assert.deepEqual(cl({ role: 'совет', task: 'x', level: 'normal' }), ['уровень normal', null]);
  assert.deepEqual(cl({ role: 'совет', task: 'x', level: 'strong' }), ['уровень strong', null]);
  assert.equal(mc.choose('claude', { task: '2+2', model: 'opus' }).named, true);
  assert.match(mc.line('claude', mc.choose('claude', { task: '2+2' })), /модель и уровень: sonnet — выбрал мост \(класс: simple\)/);
  assert.match(mc.line('claude', mc.choose('claude', { task: 'x', level: 'strong' })), /модель и уровень: модель аккаунта — уровень задан поручением \(strong\)/);
  const args = require('../common/claude-args');
  const files = { mcpConfig: require('path').join(require('os').tmpdir(), 'нет-такого-' + Date.now() + '.json'), settings: 's.json' };
  const withModel = args.buildArgs(files, {}, { model: 'sonnet' }, '');
  assert.deepEqual(withModel.slice(withModel.indexOf('--model'), withModel.indexOf('--model') + 2), ['--model', 'sonnet']);
  assert.equal(args.buildArgs(files, {}, {}, '').includes('--model'), false, 'без модели — флага нет (модель аккаунта)');
});

// (2b) team-v59 (DeepSeek №1): правка СОДЕРЖИМОГО файла (rezhim=pravka) — класс write (hydrogen-high), а не дешёвое чтение.
T('Antigravity rezhim=pravka → write (hydrogen-high), не read/hydrogen-low', () => {
  const c = mc.choose('antigravity', { poruchenie: 'исправь функцию в файле', rezhim: 'pravka', fayl: 'x.js' });
  assert.equal(c.class, 'write'); assert.equal(c.model, 'gemini-4-hydrogen-high');
  // Короткое поручение (меньше 200 знаков) правку в simple не превращает — это запись, а не «простой вопрос».
  assert.equal(mc.classify('antigravity', { poruchenie: 'почини', rezhim: 'pravka', fayl: 'x.js' }), 'write');
});

// (3) Литературный текст Antigravity → модель текста (neon-high — временная замена Argon), даже коротким поручением, если роль «текст» или режим text с содержанием.
T('литературный текст Antigravity → модель текста (neon-high — временная замена Argon)', () => {
  assert.equal(mc.choose('antigravity', { poruchenie: 'напиши рассказ про осень', role: 'текст', rezhim: 'tekst' }).model, 'gemini-4-neon-high');
  // Содержательное (длинное) поручение в режиме text без явной роли — тоже литературный текст (длиннее «простого вопроса»).
  assert.equal(mc.choose('antigravity', { poruchenie: 'сочини развёрнутый лирический текст о зимнем утре: образность, настроение, ритм прозы; не меньше страницы; избегай штампов, держи единый тон и внутреннюю логику образа от первой до последней фразы, чтобы читалось как цельный отрывок', rezhim: 'tekst' }).class, 'text');
  assert.deepEqual(pick(mc.choose('codex', { task: 'напиши текст', role: 'текст' })), { class: 'text', model: 'gpt-6.3-astra', effort: 'high' });
});

// (4) Явно названная модель/уровень НЕ подменяются (слово вызывающего сильнее таблицы).
T('явно названные модель/уровень не подменяются', () => {
  const c = mc.choose('codex', { task: 'x', model: 'gpt-6-luna', effort: 'high' });
  assert.equal(c.named, true, 'named=true при явной модели');
  // Строка карточки показывает, что модель названа в поручении, а не выбрана мостом.
  assert.match(mc.line('codex', c, true, 'gpt-6-luna', 'high'), /названо в поручении/);
  assert.match(mc.line('codex', c, true, 'gpt-6-luna', 'high'), /gpt-6-luna high/);
  const a = mc.choose('antigravity', { poruchenie: 'y', model: 'gemini-4-argon-high' });
  assert.equal(a.named, true);
});

// (5) Выбор попадает в аргументы запуска адаптера: Codex строит -m/-c из job.model/effort, как в servers/codex/index.js.
T('выбор моста попадает в аргументы Codex (-m / model_reasoning_effort) и в строку карточки', () => {
  const chosen = mc.choose('codex', { task: 'сколько будет 2+2' });
  const job = { model: chosen.model, effort: chosen.effort };
  // Воспроизводим построение аргументов из servers/codex/index.js.
  const args = ['-a', 'never', 'exec'];
  if (job.model !== undefined) args.push('-m', job.model);
  if (job.effort !== undefined) args.push('-c', 'model_reasoning_effort="' + job.effort + '"');
  assert(args.includes('-m') && args.includes('gpt-6.3-astra'), 'модель в -m: ' + args.join(' '));
  assert(args.some(x => x === 'model_reasoning_effort="low"'), 'уровень в -c: ' + args.join(' '));
  const line = mc.line('codex', chosen);
  assert.match(line, /выбрал мост/);
  assert.match(line, /класс: simple/);
  assert.match(line, /gpt-6\.3-astra low/);
});

// (6) Antigravity: выбор доходит до --model (не остаётся моделью по умолчанию приложения). Когда модель не названа,
//     сервер подставляет chosen.model в переменную model, из которой строится --model (baseArgs.push("--model", m.id)).
T('выбор Antigravity доходит до --model', () => {
  const chosen = mc.choose('antigravity', { task: 'сколько будет 2+2', rezhim: 'tekst' });
  let model; // не названа
  if (model === undefined || model === null) model = chosen.model;
  const baseArgs = [];
  const m = { id: model || null };
  if (m.id) baseArgs.push('--model', m.id);
  assert(baseArgs.includes('--model') && baseArgs.includes('gemini-4-hydrogen-low'), 'модель в --model: ' + baseArgs.join(' '));
});

for (const who of Object.keys(mc.LEVELS)) for (const level of mc.LEVEL_NAMES) {
  T(who + ' / ' + level + ': уровень на всех классах, голос и явная модель', () => {
    const review = { role: 'проверка', task: 'Проверить' }, expected = mc.LEVELS[who][level];
    for (const a of [{ task: '2+2?' }, { text: 'текст' }, { role: 'совет' }, { role: 'текст' }, { write: true },
      { full_access: true }, review]) {
      const row = mc.choose(who, { ...a, level });
      assert(row.byLevel);
      if (who === 'antigravity' && a.role === 'текст') {
        assert.equal(row.class, 'text');
        assert.equal(row.model, level === 'fast' ? 'gemini-4-neon-low' : 'gemini-4-neon-high');
      } else assert.deepEqual([row.model, row.effort], [expected.model ?? null, expected.effort ?? null]);
    }
    for (const extra of [{ stageLevel: 'высокий' }, { replaces: 'другой' }, { replacementEvidence: { observed: [] } }, { changeReview: { name: 'change' } }, { task: '#12345678 ' + 'c'.repeat(40) }, {}]) {
      const high = !!(extra.stageLevel || extra.replaces || extra.replacementEvidence);
      const vote = !!(extra.changeReview || extra.task || high);
      for (const file of ['a.md', 'a.diff']) {
        const a = { ...review, ...extra, level, file };
        const row = mc.choose(who, a), ignored = vote && level !== 'strong';
        let want = ignored ? mc.TABLE[who].review_high : expected;
        if (!ignored && who === 'antigravity' && file === 'a.diff' && level !== 'fast') {
          want = { model: level === 'strong' ? 'gemini-4-neon-high' : 'gemini-4-neon-low' };
          assert.equal(row.fallback, 'gemini-4-hydrogen-high');
        }
        assert.deepEqual([row.model, row.effort], [want.model ?? null, want.effort ?? null]);
        assert.equal(mc.line(who, row).includes('проигнорирован'), ignored);
        if (ignored) {
          assert.equal(row.class, 'review_high');
          assert.match(mc.line(who, row), high ? /высокого этапа/ : /голос по изменению/);
        }
        assert.equal(mc.choose(who, { ...a, model: 'explicit' }).model, 'explicit');
        assert.equal(mc.choose(who, { ...a, effort: 'low' }).effort, 'low');
      }
    }
  });
}

T('629: явное назначение одного поля сохраняет второе из уровня или класса', () => {
  for (const who of ['codex', 'kimi', 'antigravity']) {
    for (const level of [undefined, 'fast', 'normal', 'strong']) {
      const args = { role: 'текст', task: 'Глава', level };
      const row = mc.choose(who, args);
      const modelOnly = mc.choose(who, { ...args, model: 'explicit' });
      assert.deepEqual([modelOnly.model, modelOnly.effort], ['explicit', row.effort]);
      const effortOnly = mc.choose(who, { ...args, effort: 'medium' });
      assert.deepEqual([effortOnly.model, effortOnly.effort], [who === 'antigravity' ? 'gemini-4-neon-medium' : row.model, 'medium']);
      assert(modelOnly.named && effortOnly.named);
    }
  }
  assert.equal(mc.choose('unknown', { role:'проверка', changeReview:{}, level:'fast' }).model, null);
  assert.equal(mc.choose('unknown', { role:'проверка', stageLevel:'высокий', level:'normal' }).class, 'review_high');
});

function pick(c) { return { class: c.class, model: c.model, effort: c.effort }; }

run();
async function run() {
  let failed = 0;
  for (const [n, f] of tests) {
    try { await f(); console.log('OK ' + n); }
    catch (e) { failed++; console.error('FAIL ' + n + '\n' + (e.stack || e.message)); }
  }
  console.log('Итого: пройдено ' + (tests.length - failed) + ', провалено ' + failed);
  process.exitCode = failed ? 1 : 0;
}
