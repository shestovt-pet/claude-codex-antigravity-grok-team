'use strict';
const http = require('http');
const { once } = require('events');

async function start(observe) {
  const requests = [], preflight = [];
  const options = { props: { default_generation_settings: { n_ctx: 262144 } }, tokens: 100, tokenizeStatus: 200 };
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/props') {
      preflight.push({ route: req.url });
      res.end(JSON.stringify(options.props));
      return;
    }
    if (req.method !== 'POST' || !['/tokenize', '/v1/chat/completions'].includes(req.url)) {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (req.url === '/tokenize') {
      preflight.push({ route: req.url, body });
      res.writeHead(options.tokenizeStatus).end(JSON.stringify({ tokens: Array(options.tokens).fill(1) }));
      return;
    }
    const observed = { body, closed: false };
    requests.push(observed);
    res.on('close', () => { observed.closed = true; });
    observe?.(observed);
    const task = body.messages[0].content.split('\n').at(-1);
    if (task === 'ЖДАТЬ') return;
    if (task === 'СБОЙ') {
      res.writeHead(503).end('диагностика бэкенда');
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      model: task === 'Извлеките число' ? 'иная-модель-из-ответа' : body.model,
      choices: [{ message: { content: body.response_format && task !== 'Неверный JSON' ? '{"number":42}' : 'Число: 42',
        reasoning_content: 'скрытое рассуждение' } }],
      usage: { prompt_tokens: 120, completion_tokens: 16,
        ...(task === 'Кэш из timings' ? {} : { prompt_tokens_details: { cached_tokens: 0 } }) },
      timings: { cache_n: 25, prompt_ms: 10, predicted_ms: 200, prompt_per_second: 12000, predicted_per_second: 80 },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    requests, preflight, options, url: 'http://127.0.0.1:' + port + '/v1',
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }),
  };
}
module.exports = { start };
