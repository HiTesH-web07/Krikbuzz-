import { WebSocket } from 'ws';
import { buildApp, type Overrides } from '../src/app';
import type { Llm, LlmRequest } from '../src/ai/llm';
import { loadConfig } from '../src/config';

export const ADMIN = { email: 'admin@test.dev', password: 'admin-secret' };
export function fakeLlm(answer: (req: LlmRequest) => any = () => null): Llm & { calls: LlmRequest[] } {
  const calls: LlmRequest[] = [];
  return { enabled: true, calls, json: async (req) => { calls.push(req); return answer(req); } };
}
export async function boot(env: Record<string, string> = {}, over: Overrides = {}) {
  const s = await buildApp(loadConfig({
    PORT: '0', HOST: '127.0.0.1', LOG_LEVEL: 'silent', DATA_DIR: ':memory:', ADMIN_EMAIL: ADMIN.email, ADMIN_PASSWORD: ADMIN.password, ...env,
  }), { llm: fakeLlm(), pushSend: async () => {}, ...over });
  const { port } = await s.start();
  const base = `http://127.0.0.1:${port}`;
  const call = async (method: string, path: string, body?: unknown, token?: string) => {
    const res = await fetch(base + path, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  let n = 0;
  const signup = async (name = 'Fan') => (await call('POST', '/api/auth/signup', { email: `fan${++n}@test.dev`, password: 'password123', name })).body as { token: string; user: any };
  const connect = (since?: number, matchId = 'demo') => {
    const messages: any[] = [];
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?matchId=${matchId}${since === undefined ? '' : `&since=${since}`}`);
    ws.on('message', (d) => messages.push(JSON.parse(d.toString())));
    return { ws, messages, balls: () => messages.filter((m) => m.type === 'ball'), opened: new Promise<void>((r, j) => { ws.on('open', () => r()); ws.on('error', j); }) };
  };
  return { ...s, base, call, signup, connect };
}
export async function until(cond: () => boolean | Promise<boolean>, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('Timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}
