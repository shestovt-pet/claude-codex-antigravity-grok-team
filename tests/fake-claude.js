'use strict';
// team-v48 Г2b-2: фальшивый claude-исполнитель (настоящий процесс) для адаптерных тестов «нет срока».
// Сервер claude запускает бинарь без оболочки и с фиксированными флагами (claudeArgs.buildArgs),
// поэтому в тесте cp.spawn перенаправлен на `node fake-claude.js` (подмена бинаря, как CODEX_PATH у codex).
// Задача приходит в stdin: HANG — зависает до taskkill/отмены; иначе печатает строку result и выходит.
let buf = '';
process.stdin.on('data', (d) => (buf += d));
process.stdin.on('end', () => {
  // cache-622: FAKE_PROMPT_LOG — записать аргументы и вход (порядок частей, --model).
  if (process.env.FAKE_PROMPT_LOG) require('fs').appendFileSync(process.env.FAKE_PROMPT_LOG, JSON.stringify({ argv: process.argv.slice(2), prompt: buf }) + '\n');
  if (buf.includes('HANG')) { setInterval(() => {}, 1000); return; }
  if (process.argv.includes('stream-json')) console.log(JSON.stringify({ type: 'assistant', parent_tool_use_id: null,
    message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'ПРИНЯТО' }] } }));
  if (process.argv.includes('stream-json')) console.log(JSON.stringify({ type: 'assistant', parent_tool_use_id: null,
    message: { role: 'assistant', model: 'claude-other', content: [{ type: 'tool_use' }] } }));
  process.stdout.write(JSON.stringify({ type: 'result', result: 'ПРИНЯТО', modelUsage: { 'claude-sonnet-5-5': {} } }) + '\n');
});
