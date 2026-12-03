/**
 * Banco de provedores de IA (OpenAI-compatible).
 * Ordem: Groq → OpenRouter → Google Gemini → DeepSeek → (opcionais).
 * Em falha/rate-limit, troca silenciosamente para o próximo.
 */

const FETCH_TIMEOUT_MS = 55000;

/** Ordem de prioridade: índice 0 = principal entre os que tiverem chave. */
export const PROVIDER_BANK = [
  {
    id: 'groq',
    name: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    envKey: 'GROQ_API_KEY',
    envModel: 'GROQ_MODEL',
    defaultModel: 'qwen/qwen3-32b',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    envKey: 'OPENROUTER_API_KEY',
    envModel: 'OPENROUTER_MODEL',
    defaultModel: 'x-ai/grok-3-mini',
  },
  {
    id: 'google',
    name: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    envKey: 'GOOGLE_API_KEY',
    envModel: 'GOOGLE_MODEL',
    defaultModel: 'gemini-2.5-flash',
  },
  {
    id: 'cohere',
    name: 'Cohere',
    baseUrl: 'https://api.cohere.ai/compatibility/v1',
    envKey: 'COHERE_API_KEY',
    envModel: 'COHERE_MODEL',
    defaultModel: 'command-a-03-2025',
  },
  // Opcionais (só entram se a chave existir no .env)
  {
    id: 'xai-grok',
    name: 'Grok',
    baseUrl: 'https://api.x.ai/v1',
    envKey: 'XAI_API_KEY',
    envModel: 'XAI_MODEL',
    defaultModel: 'grok-3-mini',
  },
  {
    id: 'sambanova',
    name: 'SambaNova',
    baseUrl: 'https://api.sambanova.ai/v1',
    envKey: 'SAMBANOVA_API_KEY',
    envModel: 'SAMBANOVA_MODEL',
    defaultModel: 'Meta-Llama-3.3-70B-Instruct',
  },
  {
    id: 'cerebras',
    name: 'Cerebras',
    baseUrl: 'https://api.cerebras.ai/v1',
    envKey: 'CEREBRAS_API_KEY',
    envModel: 'CEREBRAS_MODEL',
    defaultModel: 'qwen-3.8-27b',
  },
];

/**
 * Monta a lista de provedores ativos a partir do config/env.
 * Mantém a ordem do banco; só inclui quem tem API key.
 */
export function resolveProviders(config = {}) {
  const env = config.aiEnv || process.env;
  const providers = [];

  for (const def of PROVIDER_BANK) {
    let apiKey = config.aiKeys?.[def.id] || env[def.envKey] || '';

    // Google: aceita GOOGLE_API_KEY ou GEMINI_API_KEY
    if (!apiKey && def.id === 'google') {
      apiKey = env.GEMINI_API_KEY || env.GOOGLE_API_KEY || '';
    }

    if (!apiKey) continue;

    let model =
      config.aiModels?.[def.id] ||
      env[def.envModel] ||
      def.defaultModel;

    // Google: aceita GOOGLE_MODEL ou GEMINI_MODEL
    if (def.id === 'google') {
      model = config.aiModels?.google || env.GOOGLE_MODEL || env.GEMINI_MODEL || def.defaultModel;
    }

    providers.push({
      id: def.id,
      name: def.name,
      baseUrl: def.baseUrl,
      apiKey,
      model,
    });
  }

  // Compat legado: geminiApiKey sozinho → tenta como Google, senão Groq
  if (providers.length === 0 && config.geminiApiKey) {
    const looksGoogle =
      String(config.geminiModel || '').includes('gemini') ||
      String(config.geminiApiKey).startsWith('AIza') ||
      String(config.geminiApiKey).startsWith('AQ.');
    if (looksGoogle) {
      providers.push({
        id: 'google',
        name: 'Google Gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        apiKey: config.geminiApiKey,
        model: config.geminiModel || 'gemini-2.5-flash',
      });
    } else {
      providers.push({
        id: 'groq',
        name: 'Groq',
        baseUrl: 'https://api.groq.com/openai/v1',
        apiKey: config.geminiApiKey,
        model: config.geminiModel || 'qwen/qwen3-32b',
      });
    }
  }

  return providers;
}

export function hasAnyProvider(config) {
  return resolveProviders(config).length > 0;
}

async function callOpenAiCompatible({
  baseUrl,
  apiKey,
  model,
  messages,
  systemInstruction,
  maxOutputTokens = 2048,
  extraHeaders = {},
}) {
  const openaiMessages = [];

  if (systemInstruction) {
    openaiMessages.push({ role: 'system', content: systemInstruction });
  }

  for (const m of messages) {
    openaiMessages.push({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content,
    });
  }

  const body = {
    model,
    messages: openaiMessages,
    temperature: 0.7,
    top_p: 0.95,
    max_tokens: Math.max(1, Math.min(4096, Math.floor(maxOutputTokens))),
  };

  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        ...extraHeaders,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err?.name === 'AbortError') {
      const error = new Error('A Klyra demorou demais para responder. Tente de novo.');
      error.code = 'AI_TIMEOUT';
      error.status = 504;
      throw error;
    }
    const error = new Error('Não foi possível conectar à Klyra. Verifique a internet e tente de novo.');
    error.code = 'AI_PROVIDER_ERROR';
    error.status = 502;
    throw error;
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    let message = `Erro na API de IA (${res.status})`;
    try {
      const parsed = JSON.parse(errText);
      message = parsed?.error?.message || parsed?.message || message;
    } catch {
      // ignora
    }
    const error = new Error(message);
    error.status = res.status;
    error.code = res.status === 429 ? 'RATE_LIMITED' : 'AI_PROVIDER_ERROR';
    error.providerResponse = true;
    if (res.status === 429) {
      const retryAfter = res.headers.get('retry-after');
      if (retryAfter) {
        const seconds = Number(retryAfter);
        const retryDate = Date.parse(retryAfter);
        if (Number.isFinite(seconds) && seconds >= 0) {
          error.retryAfterMs = Math.ceil(seconds * 1000);
        } else if (Number.isFinite(retryDate)) {
          error.retryAfterMs = Math.max(0, retryDate - Date.now());
        }
      }
    }
    throw error;
  }

  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content?.trim() || '';

  if (!text) {
    const error = new Error('A Klyra não conseguiu gerar uma resposta. Tente novamente.');
    error.code = 'AI_EMPTY_RESPONSE';
    throw error;
  }

  const promptTokens = Number(data?.usage?.prompt_tokens);
  const completionTokens = Number(data?.usage?.completion_tokens);
  const totalTokens = Number(data?.usage?.total_tokens);
  const usage =
    Number.isFinite(totalTokens) && totalTokens >= 0
      ? {
          promptTokens: Number.isFinite(promptTokens) ? promptTokens : null,
          completionTokens: Number.isFinite(completionTokens) ? completionTokens : null,
          totalTokens,
        }
      : null;

  return { text, model, usage, providerStatus: res.status };
}

function isFailoverError(err) {
  if (!err) return false;
  if (err.code === 'RATE_LIMITED') return true;
  if (err.code === 'AI_TIMEOUT') return true;
  if (err.code === 'AI_PROVIDER_ERROR') return true;
  if (err.code === 'AI_EMPTY_RESPONSE') return true;
  const status = Number(err.status);
  if (status === 401 || status === 403 || status === 408 || status === 429) return true;
  if (status >= 500 && status < 600) return true;
  return false;
}

/**
 * Tenta o provedor principal e, se falhar de forma recuperável,
 * avança para as reservas sem mostrar erro ao usuário.
 */
export async function chatWithProviderBank({
  config,
  messages,
  systemInstruction,
  maxOutputTokens = 2048,
  preferredProviderId = null,
}) {
  const providers = resolveProviders(config);
  if (providers.length === 0) {
    const error = new Error('A Klyra ainda não está disponível. Tente mais tarde.');
    error.code = 'AI_NOT_CONFIGURED';
    error.status = 503;
    throw error;
  }

  let ordered = providers;
  if (preferredProviderId) {
    const idx = providers.findIndex((p) => p.id === preferredProviderId);
    if (idx > 0) {
      ordered = [providers[idx], ...providers.slice(0, idx), ...providers.slice(idx + 1)];
    }
  }

  let lastError = null;

  for (let i = 0; i < ordered.length; i++) {
    const provider = ordered[i];
    try {
      const result = await callOpenAiCompatible({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        model: provider.model,
        messages,
        systemInstruction,
        maxOutputTokens,
        extraHeaders:
          provider.id === 'openrouter'
            ? {
                'HTTP-Referer': config.publicAppUrl || 'https://estudai.app',
                'X-Title': 'Estudaí Klyra',
              }
            : {},
      });

      return {
        ...result,
        providerId: provider.id,
        providerName: provider.name,
        failoverUsed: i > 0,
        attempts: i + 1,
      };
    } catch (err) {
      lastError = err;
      console.warn(`[klyra] ${provider.name} (${provider.model}) falhou: status=${err.status ?? '?'} code=${err.code ?? '?'} - ${err.message}`);
      if (i < ordered.length - 1 && isFailoverError(err)) {
        continue;
      }
      throw err;
    }
  }

  throw lastError || new Error('Nenhum provedor de IA disponível.');
}

/** Compat com imports antigos. */
export async function chatWithGemini({
  apiKey,
  model,
  messages,
  systemInstruction,
  maxOutputTokens = 2048,
  config,
}) {
  if (config) {
    return chatWithProviderBank({
      config,
      messages,
      systemInstruction,
      maxOutputTokens,
    });
  }

  return callOpenAiCompatible({
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKey,
    model: model || 'qwen/qwen3-32b',
    messages,
    systemInstruction,
    maxOutputTokens,
  });
}

export const GEMINI_DEFAULT_MODEL = 'qwen/qwen3-32b';
export const GROQ_DEFAULT_MODEL = 'qwen/qwen3-32b';
export const DEFAULT_PRIMARY_MODEL = 'qwen/qwen3-32b';