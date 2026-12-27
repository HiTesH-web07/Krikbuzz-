import type { Config } from '../config';

export type Task = 'commentary' | 'ask' | 'moderation' | 'summary';
export interface LlmRequest { task: Task; system: string; user: string; timeoutMs: number; maxTokens?: number }
/** Returns parsed JSON, or null when no provider could answer. Callers always have a fallback. */
export interface Llm { enabled: boolean; json(req: LlmRequest): Promise<any | null> }

interface Model { name: string; url: string; key: string; model: string; extra?: object }

export class LlmClient implements Llm {
  private chains: Record<Task, Model[]>;
  private coolUntil = new Map<string, number>();
  constructor(cfg: Config, private log: (msg: string) => void = () => {}) {
    const gemini = (model: string): Model[] => cfg.GEMINI_API_KEY
      ? [{ name: `gemini:${model}`, url: 'https://generativelanguage.googleapis.com/v1beta/openai', key: cfg.GEMINI_API_KEY, model, extra: { reasoning_effort: 'low' } }] : [];
    const groq = (model: string): Model[] => cfg.GROQ_API_KEY
      ? [{ name: `groq:${model}`, url: 'https://api.groq.com/openai/v1', key: cfg.GROQ_API_KEY, model, extra: { reasoning_effort: 'low' } }] : [];
    const custom: Model[] = cfg.LLM_BASE_URL && cfg.LLM_API_KEY && cfg.LLM_MODEL
      ? [{ name: 'custom', url: cfg.LLM_BASE_URL.replace(/\/$/, ''), key: cfg.LLM_API_KEY, model: cfg.LLM_MODEL }] : [];
    // Both providers limit each model separately. Commentary, the heaviest user, shares no model
    // with moderation or Ask, so it can run dry without affecting them.
    const main = gemini(cfg.GEMINI_MODEL);
    const ask = gemini(cfg.GEMINI_ASK_MODEL);
    this.chains = {
      commentary: [...gemini(cfg.GEMINI_COMMENTARY_MODEL), ...groq('openai/gpt-oss-20b'), ...custom],
      ask: [...ask, ...groq('openai/gpt-oss-120b'), ...main, ...custom],
      summary: [...groq('openai/gpt-oss-120b'), ...ask, ...custom],
      moderation: [...main, ...groq('openai/gpt-oss-safeguard-20b'), ...ask, ...groq('openai/gpt-oss-120b'), ...custom],
    };
  }
  get enabled() { return this.chains.ask.length > 0; }

  async json({ task, system, user, timeoutMs, maxTokens = 1500 }: LlmRequest): Promise<any | null> {
    const deadline = Date.now() + timeoutMs;
    for (const m of this.chains[task]) {
      const left = deadline - Date.now();
      if (left < 300) break;
      if ((this.coolUntil.get(m.name) ?? 0) > Date.now()) continue;
      try {
        const res = await fetch(`${m.url}/chat/completions`, {
          method: 'POST', signal: AbortSignal.timeout(left),
          headers: { 'content-type': 'application/json', authorization: `Bearer ${m.key}` },
          body: JSON.stringify({ model: m.model, max_tokens: maxTokens, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], ...m.extra }),
        });
        if (!res.ok) {
          const retry = Number(res.headers.get('retry-after'));
          // Rate limited: honour retry-after. Bad key or model: try again much later.
          const pause = res.status === 429 ? (retry > 0 ? retry * 1000 : 15_000) : res.status < 500 && res.status !== 400 ? 600_000 : 5000;
          this.coolUntil.set(m.name, Date.now() + pause);
          this.log(`llm ${m.name}: HTTP ${res.status}, pausing ${Math.round(pause / 1000)}s`);
          continue;
        }
        const body: any = await res.json();
        const text: string = body.choices?.[0]?.message?.content ?? '';
        return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
      } catch (e: any) { this.log(`llm ${m.name} (${task}): ${e.message}`); }
    }
    return null;
  }
}
