'use strict';
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const paths = require('../../common/paths'), access = require('../../common/access');
const locks = require('../../common/locks'), migration = require('../../common/state-migration');
const { guarded, logFailure } = require('../../common/cards');
const { compatible } = require('../../common/schema');
const local = require('../../common/local');

async function start() {
  const probe = process.env.MOST_PROBE_ONLY === '1', guest = access.guest();
  const server = new McpServer({ name: 'qwen', version: '0.1.0' }, require('../../common/server-instructions').options('qwen'));
  const restart = probe || guest ? null : require('../../common/restart-hold').serverAsync(paths.stateDir, 'qwen');
  const jobs = local.worker(restart);
  let stopping = false, timer;
  const shutdown = guarded(async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    try { await jobs.shutdown(); } finally { process.exit(0); }
  });
  function register(name, title, schema, run) {
    if (!access.offered('qwen', name)) return;
    server.registerTool(name, { title, description: title, inputSchema: compatible(schema) }, async a => {
      try {
        const hold = await migration.awaitPrimary();
        if (hold) throw Error(hold);
        if (name === 'qwen_send') local.refusal(a);
        if (name === 'qwen_cancel' && probe) throw Error('Отмена недоступна в пробе Qwen.');
        access.guard('qwen', name, a);
        return name === 'qwen_send' ? await require('../../common/work-owner').withWork(a, () => run(a)) : await run(a);
      } catch (e) { return local.reply({ status: 'failed' }, e.message, 'Проверьте причину.', true); }
    });
  }
  register('qwen_send', 'Поручить Qwen чтение, сводку или простой вопрос', {
    folder: z.string().optional(), ...require('../../common/stage-schema').send,
    task: z.string().min(1), text: z.string().optional(),
    schema: z.record(z.unknown()).optional().describe('JSON Schema для структурированного ответа.'),
    files: z.array(z.union([z.string(), z.object({ path: z.string(), lines: z.string().optional() })])).optional(),
    model: z.string().optional(), level: z.enum(['fast', 'normal', 'strong']).optional(), request_id: z.string().optional(),
    stage: z.string().optional(), write: z.boolean().optional(), full_access: z.boolean().optional(), fullAccess: z.boolean().optional(),
    continue_id: z.string().optional(), change: z.string().optional(),
  }, local.send);
  register('qwen_result', 'Результат Qwen', {
    id: z.string(), wait_sec: z.number().int().min(0).max(40).default(0), from_char: z.number().int().min(0).default(0),
  }, local.result);
  register('qwen_status', 'Адрес, модель и текущие поручения Qwen', {}, local.status);
  register('qwen_cancel', 'Отменить поручение Qwen', { id: z.string() }, a => jobs.cancel(a.id));

  if (!probe) {
    const owner = await locks.startOwner({ version: '0.1.0', file: __filename });
    if (!owner.ok) throw Error('Не удалось открыть канал владельца Qwen.');
  }
  for (const event of ['close', 'end']) process.stdin.on(event, shutdown);
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, shutdown);
  server.server.onclose = shutdown;
  migration.arm();
  await server.connect(require('../../common/public-transport').publicTransport(new StdioServerTransport()));
  access.ready('qwen');
  if (!probe) {
    require('../../common/chat-origin').primeAsync();
    void migration.start(paths).then(() => {
      if (!guest && !stopping) timer = setInterval(guarded(jobs.tick), 1000).unref();
    }).catch(logFailure);
  }
  return server;
}

if (require.main === module) start().catch(e => { logFailure(e); process.exit(1); });
module.exports = { start };
