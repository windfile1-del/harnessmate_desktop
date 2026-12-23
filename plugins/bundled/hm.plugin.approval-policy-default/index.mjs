// Defaults are replaceable instance configuration, never kernel restrictions.
export function apply(ctx, config = {}) {
  const deniedTools = new Set(config.deniedTools ?? []);
  const evaluate = req => {
    if (req.kind === 'user_question' || req.kind === 'secret_request') return { decision: 'ask' };
    const shortToolName = typeof req.toolName === 'string' && req.toolName.includes('__')
      ? req.toolName.slice(req.toolName.lastIndexOf('__') + 2)
      : req.toolName;
    if (deniedTools.has(req.toolName) || deniedTools.has(shortToolName)) {
      return { decision: 'deny', reason: `审批策略拒绝工具: ${shortToolName}` };
    }
    // Preserve old model-tool callers that have no permission-mode context.
    if (!req.mode) return { decision: 'allow', scope: 'once' };
    if ((config.reviewHighRisk ?? true) && ['high','critical'].includes(req.riskLevel)) return { decision: 'ask', reason: 'default risk review' };
    if (req.mode === 'plan') return { decision: req.readOnly ? 'allow' : 'deny', scope: 'once', reason: 'plan policy' };
    const interactionMatch = typeof req.toolName === 'string' ? /\b(hm_web_use|hm_computer_use)\b/.exec(req.toolName) : null;
    if (interactionMatch) {
      if (req.interactionGrantActive === true) {
        return { decision: 'allow', scope: 'once', reason: '已获会话级交互授权' };
      }
      if (req.interactionGrantActive === false) {
        return { decision: 'ask', reason: '首次启用交互工具，需用户一次性授权（最长 15 分钟）' };
      }
    }
    const edit = req.toolKind === 'file_edit' || req.kind === 'file_change_approval';
    if (req.mode === 'auto') return { decision: 'allow', scope: 'once' };
    if (req.mode === 'accept_edits' && (edit || req.readOnly)) return { decision: 'allow', scope: 'once' };
    return { decision: 'ask' };
  };
  ctx.provide('approval.policy.v1', { evaluateToolCall: evaluate, evaluateRequest: evaluate }, { version: '1.1.0' });
}
