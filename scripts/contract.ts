/**
 * Checks the public contract from the brief against a running server.
 * Usage: npm run test:contract -- https://host      (default http://localhost:8080)
 * Set ADMIN_EMAIL and ADMIN_PASSWORD to include the admin checks.
 */
import { WebSocket } from 'ws';

const base = (process.argv[2] ?? 'http://localhost:8080').replace(/\/$/, '');
let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : `  ${JSON.stringify(detail)}`}`); };
async function call(method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(base + path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}) } });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const health = await call('GET', '/api/health');
check('GET /api/health is {"status":"ok"}', health.status === 200 && health.body.status === 'ok', health);

const email = `contract-${Date.now()}@example.com`;
const up = await call('POST', '/api/auth/signup', { email, password: 'password123', name: 'Contract Bot' });
check('signup returns token and fan user', !!up.body?.token && up.body.user?.role === 'fan', up);
const login = await call('POST', '/api/auth/login', { email, password: 'password123' });
check('login returns token and user', login.status === 200 && !!login.body.token && login.body.user.email === email, login);
check('wrong password is 401', (await call('POST', '/api/auth/login', { email, password: 'nope-nope' })).status === 401);
const token = login.body.token as string;

const list = await call('GET', '/api/matches');
check('GET /api/matches lists demo', !!list.body?.matches?.some((m: any) => m.id === 'demo'), list);
const view = (await call('GET', '/api/matches/demo')).body;
const from = Math.max(0, view.lastSeq - 10);
const { balls } = (await call('GET', `/api/matches/demo/balls?since=${from}`)).body;
check('balls?since returns every ball after seq', balls.every((b: any, i: number) => b.type === 'ball' && b.seq === from + 1 + i) && balls.length >= view.lastSeq - from, balls.map((b: any) => b.seq));

const got: any[] = [];
const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws?matchId=demo&since=${from}`);
ws.on('message', (d) => got.push(JSON.parse(d.toString())));
await new Promise((r, j) => ws.on('open', r).on('error', j));
await wait(9000);
const seqs = got.filter((m) => m.type === 'ball').map((m) => m.seq);
check('/ws replays from since then stays live, in order', seqs.length >= balls.length + 2 && seqs.every((s, i) => s === from + 1 + i), seqs);

const next = (await call('GET', '/api/matches/demo')).body.nextOver;
if (next) {
  const p = (t?: string, b: any = { ...next, bucket: '6-10' }) => call('POST', '/api/matches/demo/predictions', b, t);
  check('prediction needs a login', (await p()).status === 401);
  const one = await p(token);
  check('prediction for the next over is accepted', one.status === 201 || one.body?.code === 'over_locked', one);
  check('second prediction for it is refused', (await p(token)).status === 409);
  check('bad bucket is refused', (await p(token, { ...next, bucket: '7-9' })).status === 400);
}
const board = await call('GET', '/api/matches/demo/leaderboard');
check('leaderboard includes the fan', board.body?.leaderboard?.some((r: any) => r.userId === login.body.user.id), board);

const chat = (text: string) => call('POST', '/api/matches/demo/chat', { text }, token);
const said = `Contract check ${Date.now()}`;
check('chat accepts a friendly message', (await chat(said)).status === 201);
check('chat blocks abuse with 422', (await chat('fuck off you idiot')).status === 422);
await wait(500);
check('chat arrives over /ws, blocked chat does not', got.some((m) => m.type === 'chat' && m.message.text === said) && !got.some((m) => m.type === 'chat' && /fuck/.test(m.message.text)));
const burst = [];
for (let i = 0; i < 6; i++) burst.push((await chat(`Come on ${i}`)).status);
check('chat rate limit is 429', burst.includes(429), burst);

const ask = (question: string) => call('POST', '/api/matches/demo/ask', { question }, token);
const top = await ask('who is the top scorer?');
check('ask answers from the match', typeof top.body?.answer === 'string' && top.body.grounded, top);
const refused = await ask('Who won the 2011 World Cup?');
check('ask refuses what the data cannot answer', refused.status === 200 && refused.body.grounded === false, refused);
console.log(`      top scorer: ${top.body?.answer}`);

check('simulate without login is 401', (await call('POST', '/api/matches/demo/simulate', {})).status === 401);
check('simulate as fan is 403', (await call('POST', '/api/matches/demo/simulate', {}, token)).status === 403);
if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
  const admin = await call('POST', '/api/auth/login', { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD });
  check('simulate as admin is 200', (await call('POST', '/api/matches/demo/simulate', { event: 'six' }, admin.body?.token)).status === 200, admin.status);
}
check('AI commentary arrived for live balls', got.some((m) => m.type === 'commentary' && m.text));
ws.terminate();
console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
