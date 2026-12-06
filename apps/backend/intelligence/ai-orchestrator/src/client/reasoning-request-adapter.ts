export type ReasoningEffort = 'low' | 'medium' | 'high';

export interface NormalizedReasoningOption {
  enabled?: boolean;
  effort?: ReasoningEffort;
}

export interface ReasoningAdapterContext {
  provider?: string;
  baseURL: string;
  model: string;
  maxOutputTokens?: number;
}

type ReasoningDialect = 'openrouter' | 'dashscope' | 'minimax' | 'openai' | 'gemini' | 'generic';

/**
 * Converts the product-level off/low/medium/high option into provider-native
 * Chat Completions fields. Providers without effort control degrade explicitly
 * to their supported on/off contract instead of emitting an invalid field.
 */
export function applyReasoningRequestAdapter(
  payload: Record<string, unknown>,
  context: ReasoningAdapterContext,
  option?: NormalizedReasoningOption
): void {
  if (option?.enabled === undefined) return;
  const dialect = resolveDialect(context);

  if (option.enabled === false) {
    applyDisabledReasoning(payload, dialect, context.model, context.provider);
    return;
  }

  const effort = option.effort || 'medium';
  switch (dialect) {
    case 'openrouter':
      payload.reasoning = { effort };
      return;
    case 'dashscope':
      payload.enable_thinking = true;
      applyDashScopeThinkingBudget(payload, effort, context.maxOutputTokens);
      return;
    case 'minimax':
      payload.thinking = { type: 'adaptive' };
      return;
    case 'gemini':
      payload.reasoning_effort = effort;
      return;
    case 'openai':
      payload.reasoning_effort = effort;
      return;
    case 'generic': {
      payload.reasoning_effort = effort;
      const normModel = (context.model || '').toLowerCase();
      if (normModel.includes('qwen')) {
        payload.enable_thinking = true;
        payload.chat_template_kwargs = {
          ...((payload.chat_template_kwargs as Record<string, unknown> | undefined) || {}),
          enable_thinking: true,
        };
      } else if (normModel.includes('deepseek') || (context.provider || '').toLowerCase() === 'bai') {
        payload.enable_thinking = true;
      }
      return;
    }
  }
}

function applyDashScopeThinkingBudget(
  payload: Record<string, unknown>,
  effort: ReasoningEffort,
  maxOutputTokens?: number
): void {
  const requested = {
    low: 1024,
    medium: 2048,
    high: 4096,
  }[effort];
  if (maxOutputTokens === undefined) {
    payload.thinking_budget = requested;
    return;
  }

  const safeBudget = Math.min(requested, maxOutputTokens - 256);
  if (safeBudget > 0) payload.thinking_budget = safeBudget;
}

function applyDisabledReasoning(
  payload: Record<string, unknown>,
  dialect: ReasoningDialect,
  model: string,
  provider?: string
): void {
  const normModel = (model || '').toLowerCase();
  const normProvider = (provider || '').toLowerCase();

  switch (dialect) {
    case 'openrouter':
      delete payload.reasoning;
      return;
    case 'gemini':
      delete payload.reasoning_effort;
      return;
    case 'dashscope':
      payload.enable_thinking = false;
      return;
    case 'minimax':
      payload.thinking = { type: 'disabled' };
      return;
    case 'openai':
      // `none` is not accepted by every historical OpenAI reasoning model.
      // Send it only for model families that expose an off mode; non-reasoning
      // models and mandatory-reasoning models safely keep the field omitted.
      if (supportsOpenAiReasoningOff(model)) payload.reasoning_effort = 'none';
      return;
    case 'generic':
      if (normModel.includes('qwen')) {
        // Qwen served through vLLM/SGLang commonly consumes the thinking
        // switch as a chat-template argument. Keep the top-level field too
        // for OpenAI-compatible gateways that implement the DashScope shape.
        payload.enable_thinking = false;
        payload.chat_template_kwargs = {
          ...((payload.chat_template_kwargs as Record<string, unknown> | undefined) || {}),
          enable_thinking: false,
        };
      } else if (normModel.includes('deepseek') || normProvider === 'bai') {
        payload.enable_thinking = false;
      }
      return;
  }
}

function resolveDialect(context: ReasoningAdapterContext): ReasoningDialect {
  const provider = (context.provider || '').toLowerCase();
  const baseURL = context.baseURL.toLowerCase();
  if (
    provider === 'gemini' ||
    provider === 'google' ||
    /(?:generativelanguage\.googleapis\.com)/i.test(baseURL)
  ) {
    return 'gemini';
  }
  if (provider === 'openrouter' || baseURL.includes('openrouter.ai')) return 'openrouter';
  if (provider === 'alibaba-bailian' || baseURL.includes('dashscope.aliyuncs.com')) {
    return 'dashscope';
  }
  if (provider === 'minimax' || /(?:minimax\.chat|minimax\.io|minimaxi\.com)/i.test(baseURL)) {
    return 'minimax';
  }
  if (provider === 'openai' || baseURL.includes('api.openai.com')) return 'openai';
  return 'generic';
}

function supportsOpenAiReasoningOff(model: string): boolean {
  return /^gpt-5\.(?:[1-9]|\d{2,})(?:-|$)/i.test(model);
}
