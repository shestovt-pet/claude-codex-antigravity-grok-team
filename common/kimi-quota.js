'use strict';
const fs = require('fs'), path = require('path');
const quota = require('./quota'), usage = require('./usage');
const sessionLog = path.join('logs', 'kimi-code.log');
const wireLog = path.join('agents', 'main', 'wire.jsonl');
const tailLimit = 256 * 1024;

function provider(text, status, nonRetryable) {
  const http = status === 429 || /\b429\b/.test(text);
  const name = /\bAPIProviderQuotaExhaustedError\b/i.test(text) ? 'APIProviderQuotaExhaustedError' :
    /\busage limit\b/i.test(text) ? 'usage limit' :
    /\b(?:quota_exhausted|insufficient_quota|exceeded_current_quota_error)\b/i.test(text) || quota.quotaExhausted(text)
      ? 'quota_exhausted' : null;
  if (!name && !(http && nonRetryable)) return null;
  // Сохраняем только известные признаки. Сообщение и details могут содержать ключи и данные запроса.
  return 'provider.api_error: ' + (name || 'quota_exhausted') + (http ? ' (HTTP 429)' : '');
}

function insideSessions(file, home, depth) {
  if (!file || !path.isAbsolute(file)) return null;
  try {
    const root = fs.realpathSync(path.join(home, 'sessions'));
    const real = fs.realpathSync(file);
    const relative = path.relative(root, real);
    return !path.isAbsolute(relative) && !relative.startsWith('..') && relative.split(path.sep).length === depth ? real : null;
  } catch { return null; }
}

function sessionFiles(dir, home) {
  const logs = insideSessions(dir && path.join(dir, sessionLog), home, 4);
  const wire = insideSessions(dir && path.join(dir, wireLog), home, 5);
  return { logs, wire };
}

function beforeResume(session, home) {
  if (!session) return new Map();
  const files = sessionFiles(usage.kimiSessionDir(session, home), home);
  const offsets = new Map();
  for (const file of [files.logs, files.wire]) {
    try { if (file) offsets.set(file, fs.statSync(file).size); } catch {}
  }
  return offsets;
}

function tail(file, since, offsets) {
  if (!file) return '';
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const stat = fs.fstatSync(fd);
    const offset = offsets.get(file);
    if (!stat.isFile() || stat.mtimeMs < since || (offset !== undefined && stat.size <= offset)) return '';
    const start = Math.max(offset ?? 0, stat.size - tailLimit);
    const bytes = Buffer.alloc(stat.size - start);
    const text = bytes.toString('utf8', 0, fs.readSync(fd, bytes, 0, bytes.length, start));
    return start > (offset ?? 0) ? text.slice(text.indexOf('\n') + 1) : text;
  } catch { return ''; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function wireTurn(text) {
  const lines = text.trim().split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    let event;
    try { event = JSON.parse(lines[i]); } catch { continue; }
    if (['turn.begin', 'turn.started', 'turn.prompt', 'prompt.started'].includes(event?.type)) return null;
    if (event?.type !== 'turn.ended') continue;
    const e = event.error;
    const diagnostic = [e?.code, e?.name, e?.message, e?.details?.code, e?.details?.type].join(' ');
    return { provider: event.reason === 'failed' && e
      ? provider(diagnostic, e.details?.statusCode ?? e.statusCode, e.retryable === false && String(e.code).startsWith('provider.'))
      : null };
  }
  return null;
}

function jobSessions(id, home) {
  const sessions = path.join(home, 'sessions');
  try {
    return fs.readdirSync(sessions, { withFileTypes: true })
      .filter(e => e.isDirectory() && (e.name === 'wd_' + id || e.name.startsWith('wd_' + id + '_')))
      .flatMap(e => {
        const wd = path.join(sessions, e.name);
        try { return fs.readdirSync(wd, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => path.join(wd, d.name)); }
        catch { return []; }
      });
  } catch { return []; }
}

function fromFailure({ stderr, error, id, session, home, since, offsets = new Map() }) {
  const direct = provider([stderr.replace(/^\s*See log:.*$/gim, ''), error].filter(Boolean).join('\n'));
  if (direct || since === undefined) return direct;
  const hint = /^\s*See log:\s*(.+)$/im.exec(stderr)?.[1]?.trim().replace(/^["']|["']$/g, '');
  const hintedFile = hint && path.basename(hint) === 'kimi-code.log' && path.basename(path.dirname(hint)) === 'logs'
    ? insideSessions(hint, home, 4) : null;
  const dirs = [usage.kimiSessionDir(session, home), hintedFile && path.dirname(path.dirname(hintedFile)), ...jobSessions(id, home)];
  for (const dir of new Set(dirs.filter(Boolean))) {
    const files = sessionFiles(dir, home);
    const turn = wireTurn(tail(files.wire, since, offsets));
    if (turn) return turn.provider;
    // В текстовом журнале берём последний отказ провайдера, а не произвольное упоминание квоты.
    const lines = tail(files.logs, since, offsets).split(/\r?\n/).reverse();
    const line = lines.find(text => /\b(?:llm request failed|provider\.api_error)\b/i.test(text) ||
      /\b(?:warn|error)\b.*\b(?:APIProvider\w+Error|quota_exhausted)\b/i.test(text));
    if (line) {
      const diagnosis = provider(line, undefined, /\bretryable["']?\s*[:=]\s*false\b/i.test(line));
      if (diagnosis) return diagnosis;
    }
  }
  return null;
}

module.exports = { beforeResume, fromFailure };
