import type { Env } from '../types';

// Model used for every generation step. Exported so the DB layer records the real value.
export const MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct';

function parseModelJson<T>(response: unknown): T {
  const clean = (s: string) => s.replace(/```json/g, '').replace(/```/g, '').trim();
  if (response && typeof response === 'object') {
    const inner = (response as { response?: unknown }).response;
    if (inner && typeof inner === 'object') return inner as T;
    if (typeof inner === 'string') return JSON.parse(clean(inner)) as T;
  } else if (typeof response === 'string') {
    return JSON.parse(clean(response)) as T;
  }
  throw new Error('Unexpected response format from Workers AI');
}

// One JSON-mode call with a small retry for malformed output. Returns null when every attempt fails.
export async function runJson<T>(env: Env, system: string, user: string, maxTokens: number, temperature = 0.1): Promise<T | null> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await env.AI.run(MODEL, {
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        max_tokens: maxTokens,
        temperature,
        response_format: { type: 'json_object' },
      });
      return parseModelJson<T>(response);
    } catch (error) {
      console.error(`AI call attempt ${attempt} failed:`, error);
    }
  }
  return null;
}
