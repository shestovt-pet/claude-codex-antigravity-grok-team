'use strict';

const reasons = {
  quota: 'лимит исчерпан', no_money: 'на счёте нет денег', paused: 'участник на паузе',
  launch: 'исполнитель не запустился', exec_dead: 'процесс исполнителя завершился без ответа',
  owner_dead: 'сервер-владелец карточки завершился', auth: 'вход у провайдера не подтверждён',
  model_unavailable: 'модель недоступна', provider_overload: 'провайдер перегружен',
  context_overflow: 'материал не помещается в окно', qwen_down: 'локальный сервер Qwen недоступен',
  qwen_window: 'материал не помещается в окно Qwen',
};
const make = (kind, reason = reasons[kind], reset) => ({ kind, reason, reset });
const error = (kind, message) => Object.assign(Error(message || reasons[kind]), { routeFailure: make(kind) });
const attach = (reply, e) => e?.routeFailure ? { ...reply, _meta: { ...reply._meta, routeFailure: e.routeFailure } } : reply;

// Входы — диагностика CLI или структурная ошибка провайдера, без содержимого ответа модели.
function provider(value) {
  if (!value) return null;
  if (typeof value === 'string' && value.trimStart().startsWith('{')) {
    try { return provider(JSON.parse(value)); } catch {}
  }
  const obj = typeof value === 'object' ? value : null;
  if (obj?.error && typeof obj.error === 'object') return provider(obj.error);
  const code = String(obj?.code || obj?.type || obj?.status || '').toLowerCase();
  const diagnostic = String(obj ? obj.message || '' : value);
  const http = Number(obj?.statusCode || obj?.status_code || obj?.http_status || obj?.status) ||
    Number(/(?:\bHTTP\b|\bstatus(?:[_ ]?code)?\b)[\s:=]+([45]\d\d)\b/i.exec(diagnostic)?.[1]);
  const data = code + ' ' + diagnostic;
  if (/account_quota|insufficient[_ ]balance|payment required/i.test(data) || http === 402) return make('no_money');
  if (/context[_ ](?:length[_ ]exceeded|overflow|window)|prompt is too long|maximum context length/i.test(data))
    return make('context_overflow');
  if (/resource_exhausted|quota_exhausted|usage[_ ]?limit[_ ]?exceeded|reached your .*usage limit/i.test(data))
    return make('quota', undefined, obj?.resetsAt || obj?.reset_at);
  if (http === 401 || http === 403 || /unauthenticated|authentication_error|not authenticated|invalid_api_key|please (?:log|sign) in/i.test(data))
    return make('auth');
  if ((http === 400 || http === 404) && /model/i.test(data) || /model_not_found|model_unavailable/i.test(data))
    return make('model_unavailable');
  if (http >= 500 && http < 600 || /overloaded_error|service_unavailable/i.test(data)) return make('provider_overload');
  return null;
}
function execDead(code, signal) {
  return Boolean(signal || code === null || code === 137 || code === 0xc000013a || code === 0xc0000005);
}

function record(card, reason) {
  if (!reason) return;
  card.routeFailure = reason;
  card.errorKind = reason.kind;
  if (['quota', 'no_money'].includes(reason.kind)) card.lastQuotaAt ||= new Date().toISOString();
}

module.exports = { make, error, attach, provider, execDead, record };
