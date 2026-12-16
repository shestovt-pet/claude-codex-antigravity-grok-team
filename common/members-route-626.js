'use strict';

// Применяется к целевому снимку штатной установки. Допуски и паузы остаются в реестре.
function forward(roster) {
  for (const member of roster.members.filter(m => m.state !== 'removed')) {
    member.mcp_allow = [...new Set([...(member.mcp_allow || []),
      'team/team_send', 'team/team_result', 'team/team_cancel'])];
    if (member.adapter === 'claude-print') member.title = 'Claude-исполнитель (отдельный сеанс, не чат)';
    if (member.adapter === 'agy-cli') member.title = 'Antigravity (Gemini 4)';
    if (member.adapter === 'dsh-headless') {
      member.title = 'DeepSeek (dsh)';
      member.specialization = 'чтение материалов, исполнение и независимая проверка';
      member.adapter_params = { ...member.adapter_params, models: {
        ...member.adapter_params?.models, read: 'deepseek-flash', review: 'deepseek-flash', strong: 'deepseek-flash',
      } };
    }
  }
  return roster;
}

module.exports = { forward };
