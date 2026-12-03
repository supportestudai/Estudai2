// Testa cada provedor de IA configurado no .env com uma pergunta mínima.
// Uso: node --env-file=.env scripts/testar-ia.js
import { resolveProviders, chatWithProviderBank } from '../src/services/ai/provider.js';

const aiEnv = process.env;
const providers = resolveProviders({ aiEnv });
if (!providers.length) console.log('Nenhum provedor com chave no .env.');

for (const p of providers) {
  try {
    const r = await chatWithProviderBank({
      config: { aiEnv: { ...Object.fromEntries(Object.entries(aiEnv).filter(([k]) => !/_API_KEY$/.test(k))), ...keyFor(p) } },
      messages: [{ role: 'user', content: 'Responda apenas: ok' }],
      maxOutputTokens: 64,
    });
    console.log(`OK    ${p.name} (${p.model}) -> ${JSON.stringify(r.text.slice(0, 40))}`);
  } catch (e) {
    console.log(`FALHA ${p.name} (${p.model}) -> status ${e.status ?? '?'}: ${e.message}`);
  }
}

function keyFor(p) {
  const map = { groq: 'GROQ_API_KEY', openrouter: 'OPENROUTER_API_KEY', google: 'GOOGLE_API_KEY', cohere: 'COHERE_API_KEY', 'xai-grok': 'XAI_API_KEY', sambanova: 'SAMBANOVA_API_KEY', cerebras: 'CEREBRAS_API_KEY' };
  return { [map[p.id]]: p.apiKey };
}
