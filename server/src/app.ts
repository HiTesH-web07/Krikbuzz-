import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import compress from '@fastify/compress';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { User } from '../../shared/types';
import { Asker } from './ai/ask';
import { Commentator, bankLine } from './ai/commentary';
import { type Llm, LlmClient } from './ai/llm';
import { Moderator } from './ai/moderation';
import { writeSummary } from './ai/summary';
import { DUMMY_HASH, hashPassword, readToken, signToken, verifyPassword } from './auth';
import { memoryBus, redisBus } from './bus';
import type { Config } from './config';
import { openDb, setting } from './db';
import type { Rng } from './delivery';
import { Hub } from './hub';
import { Push, validEndpoint } from './push';
import { Simulator } from './simulator';
import { type Recorded, Store } from './store';
import { CHE, JAI, KOL, MUM } from './teams';

class HttpError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) { super(message); }
}
const fail = (status: number, code: string, message: string): never => { throw new HttpError(status, code, message); };
function parse<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body ?? {});
  if (r.success) return r.data;
  const i = r.error.issues[0];
  return fail(400, 'invalid_request', `${i.path.join('.') || 'body'}: ${i.message}`);
}

const Signup = z.object({
  email: z.string().trim().toLowerCase().max(200).pipe(z.email('must be a valid email')),
  password: z.string().min(6, 'must be at least 6 characters').max(200),
  name: z.string().trim().min(1, 'is required').max(40),
});
const Login = z.object({ email: z.string().trim().toLowerCase().max(200), password: z.string().max(200) });
const Predict = z.object({ innings: z.coerce.number().int(), over: z.coerce.number().int(), bucket: z.enum(['0-5', '6-10', '11+']) });
const Chat = z.object({ text: z.string().trim().min(1, 'is required').max(300) });
const Ask = z.object({ question: z.string().trim().min(2, 'is required').max(300) });
const Simulate = z.object({
  action: z.enum(['start', 'ball']).optional(),
  event: z.enum(['wicket', 'six', 'four', 'dot', 'wide', 'noball']).optional(),
  balls: z.coerce.number().int().min(1).max(60).optional(),
  intervalMs: z.coerce.number().int().min(300).max(2800).optional(),
});
const Subscription = z.object({ endpoint: z.string().max(1000), keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }) });

export interface Overrides { llm?: Llm; rng?: Rng; pushSend?: Parameters<typeof Push.create>[2]; webRoot?: string }

export async function buildApp(cfg: Config, over: Overrides = {}) {
  const app = Fastify({ logger: { level: cfg.LOG_LEVEL }, trustProxy: true, bodyLimit: 16_384 });
  const log = (msg: string, err?: unknown) => (err ? app.log.error({ err }, msg) : app.log.info(msg));

  const db = await openDb(cfg);
  const store = new Store(db);
  const bus = cfg.REDIS_URL ? redisBus(cfg.REDIS_URL, (m) => app.log.warn(m)) : memoryBus();
  const secret = cfg.JWT_SECRET ?? (await setting(db, 'jwt_secret', () => randomBytes(32).toString('hex')));
  const llm = over.llm ?? new LlmClient(cfg, (m) => app.log.warn(m));

  await store.ensureMatch({ id: 'demo', title: 'Mumbai Monsoon vs Jaipur Comets', venue: 'Demo Ground, Mumbai', status: 'live', teams: [MUM, JAI], overs: cfg.DEMO_OVERS, sort: 0 });
  await store.ensureMatch({ id: 'derby', title: 'Kolkata Kingfishers vs Chennai Breakers', venue: 'Hooghly Oval, Kolkata', status: 'upcoming', teams: [KOL, CHE], overs: 10, sort: 1 });
  if (cfg.ADMIN_EMAIL && cfg.ADMIN_PASSWORD) {
    // The environment decides the admin password, so changing it there takes effect on restart.
    const email = cfg.ADMIN_EMAIL.toLowerCase();
    const hash = await hashPassword(cfg.ADMIN_PASSWORD);
    if (!(await store.createUser({ email, name: 'Admin', hash, role: 'admin' }))) {
      await db.query(`UPDATE users SET role = 'admin', password_hash = $2 WHERE email = $1`, [email, hash]);
    }
  } else app.log.warn('No ADMIN_EMAIL and ADMIN_PASSWORD set: nobody can use the admin endpoints');

  const hub = new Hub(store, bus);
  const push = await Push.create(db, cfg, over.pushSend);
  const moderator = new Moderator(llm);
  const asker = new Asker(llm);
  const commentator = new Commentator(store, bus, llm, cfg.COMMENTARY_PER_MINUTE, (id) => hub.viewers(id) > 0);

  /** Everything that may be slow happens here, after the ball has gone out. */
  const after = ({ ball, state }: Recorded) => {
    const matchId = ball.matchId;
    const task = (name: string, p: Promise<unknown>) => { p.catch((e) => log(`${name} failed`, e)); };
    task('commentary', commentator.comment(ball));
    if (ball.wicket) task('push', push.wicket(ball));
    if (ball.overEnded || ball.inningsEnded) {
      bus.publish('live', { type: 'over_result', matchId, cycle: ball.cycle, innings: ball.innings, over: ball.over, runs: ball.overRuns });
      task('leaderboard', store.leaderboard(matchId, 20).then((leaderboard) => bus.publish('live', { type: 'leaderboard', matchId, leaderboard })));
    }
    if (ball.inningsEnded) {
      task('summary', writeSummary(llm, state, ball.innings).then(async (s) => {
        await store.saveSummary(matchId, s);
        bus.publish('live', { type: 'summary', matchId, ...s });
      }));
    }
  };
  const sim = new Simulator(store, bus, { intervalMs: cfg.BALL_INTERVAL_MS, retainCycles: cfg.RETAIN_CYCLES, rng: over.rng, log }, after);

  // ---------- HTTP ----------

  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: { defaultSrc: ["'self'"], connectSrc: ["'self'", 'ws:', 'wss:'], imgSrc: ["'self'", 'data:'], styleSrc: ["'self'", "'unsafe-inline'"], fontSrc: ["'self'", 'data:'], objectSrc: ["'none'"], baseUri: ["'self'"], frameAncestors: ["'self'"] },
    },
  });
  await app.register(cors, { origin: true });
  await app.register(compress);
  // An empty JSON body is treated as no body rather than an error.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (!body) return done(null, undefined);
    try { done(null, JSON.parse(body as string)); } catch { done(new HttpError(400, 'invalid_json', 'Body is not valid JSON')); }
  });
  app.setErrorHandler((err: any, req, reply) => {
    const status = err.statusCode ?? 500;
    if (status >= 500) req.log.error({ err });
    return reply.code(status).send({ error: status >= 500 ? 'Something went wrong on our side.' : err.message, code: err instanceof HttpError ? err.code : status >= 500 ? 'internal' : 'invalid_request' });
  });

  const requireUser = async (req: FastifyRequest): Promise<User> => {
    const id = readToken(req.headers.authorization, secret);
    const user = id && (await store.userById(id));
    return user || fail(401, 'unauthorized', 'Log in to do that.');
  };
  const limit = async (reply: FastifyReply, key: string, max: number, windowMs: number, message: string) => {
    if (await bus.allow(key, max, windowMs)) return;
    reply.header('retry-after', Math.ceil(windowMs / 1000));
    fail(429, 'rate_limited', message);
  };
  const matchOr404 = async (id: string) => (await store.match(id)) ?? fail(404, 'not_found', `There is no match "${id}".`);
  type ById = { Params: { id: string } };

  app.get('/api/health', async () => ({ status: 'ok' }));

  app.post('/api/auth/signup', async (req, reply) => {
    await limit(reply, `signup:${req.ip}`, 200, 60_000, 'Too many sign-ups from this network. Try again in a minute.');
    // Only these three fields are read: a "role" in the body has no effect.
    const b = parse(Signup, req.body);
    const user = await store.createUser({ email: b.email, name: b.name, hash: await hashPassword(b.password), role: 'fan' });
    if (!user) return fail(409, 'email_taken', 'That email already has an account. Log in instead.');
    return reply.code(201).send({ token: signToken(user.id, secret), user });
  });
  app.post('/api/auth/login', async (req, reply) => {
    const b = parse(Login, req.body);
    await limit(reply, `login:${req.ip}:${b.email}`, 20, 5 * 60_000, 'Too many attempts. Try again in a few minutes.');
    // The address can be spoofed through a proxy header, so each account has its own ceiling too.
    await limit(reply, `login:${b.email}`, 60, 5 * 60_000, 'Too many attempts. Try again in a few minutes.');
    const found = await store.userByEmail(b.email);
    const ok = await verifyPassword(b.password, found?.hash ?? DUMMY_HASH);
    if (!found || !ok) return fail(401, 'bad_credentials', 'Wrong email or password.');
    const { hash: _, ...user } = found;
    return { token: signToken(user.id, secret), user };
  });
  app.get('/api/auth/me', async (req) => ({ user: await requireUser(req) }));

  app.get('/api/matches', async () => ({ matches: await store.list() }));
  app.get<ById>('/api/matches/:id', async (req) => (await store.matchView(req.params.id)) ?? fail(404, 'not_found', `There is no match "${req.params.id}".`));

  app.get<ById & { Querystring: { since?: string } }>('/api/matches/:id/balls', async (req) => {
    const since = Number(req.query.since ?? 0);
    if (!Number.isInteger(since) || since < 0) fail(400, 'invalid_request', 'since must be a whole number, 0 or more');
    await matchOr404(req.params.id);
    return { balls: await store.ballsSince(req.params.id, since) };
  });

  app.post<ById>('/api/matches/:id/predictions', async (req, reply) => {
    const user = await requireUser(req);
    const b = parse(Predict, req.body);
    const r = await store.predict(user.id, req.params.id, b.innings, b.over, b.bucket);
    if (!r.ok) {
      if (r.reason === 'not_found') return fail(404, 'not_found', `There is no match "${req.params.id}".`);
      if (r.reason === 'invalid') return fail(400, 'invalid_over', 'That over does not exist in this match.');
      if (r.reason === 'locked') return fail(409, 'over_locked', 'That over has already started. Predict the next one.');
      return fail(409, 'already_predicted', 'You have already predicted this over.');
    }
    return reply.code(201).send({ prediction: r.prediction });
  });
  app.get<ById>('/api/matches/:id/predictions', async (req) => {
    const user = await requireUser(req);
    await matchOr404(req.params.id);
    return { predictions: await store.myPredictions(user.id, req.params.id), standing: await store.standing(req.params.id, user) };
  });
  app.get<ById>('/api/matches/:id/leaderboard', async (req) => {
    await matchOr404(req.params.id);
    return { leaderboard: await store.leaderboard(req.params.id) };
  });

  app.get<ById>('/api/matches/:id/chat', async (req) => {
    await matchOr404(req.params.id);
    return { messages: await store.chat(req.params.id) };
  });
  app.post<ById>('/api/matches/:id/chat', async (req, reply) => {
    const user = await requireUser(req);
    const { text } = parse(Chat, req.body);
    await matchOr404(req.params.id);
    // Counted before moderation, so blocked messages use up the allowance too.
    await limit(reply, `chat:${user.id}`, 5, 10_000, 'Slow down: 5 messages every 10 seconds.');
    const verdict = await moderator.check(text);
    if (!verdict.allowed) return fail(422, 'blocked', verdict.reason!);
    const message = await store.addChat(req.params.id, user, text);
    bus.publish('live', { type: 'chat', matchId: req.params.id, message });
    return reply.code(201).send({ message });
  });

  app.post<ById>('/api/matches/:id/ask', async (req, reply) => {
    const user = await requireUser(req);
    const { question } = parse(Ask, req.body);
    const m = await matchOr404(req.params.id);
    await limit(reply, `ask:${user.id}`, 15, 60_000, 'That is a lot of questions. Try again in a minute.');
    return asker.ask(req.params.id, m.state, async () => (await store.match(req.params.id))!.state, question);
  });

  app.post<ById>('/api/matches/:id/simulate', async (req) => {
    const user = await requireUser(req);
    if (user.role !== 'admin') fail(403, 'forbidden', 'Only an admin can do that.');
    const cmd = parse(Simulate, req.body);
    const m = await matchOr404(req.params.id);
    if (m.status === 'completed') fail(409, 'completed', 'This match is over.');
    if (m.status === 'upcoming' && (cmd.balls || cmd.action === 'ball')) fail(409, 'not_started', 'Start this match first.');
    if (cmd.action === 'ball') cmd.balls ??= 1;
    if (!cmd.action && !cmd.balls && !cmd.event && !cmd.intervalMs) cmd.action = 'start';
    sim.command(req.params.id, cmd);
    return { ok: true, matchId: req.params.id, applied: cmd };
  });

  app.get('/api/push/key', async () => ({ publicKey: push.publicKey }));
  app.post<ById>('/api/matches/:id/push', async (req, reply) => {
    await limit(reply, `push:${req.ip}`, 60, 60_000, 'Too many requests.');
    const b = parse(Subscription, req.body);
    if (!validEndpoint(b.endpoint)) fail(400, 'invalid_endpoint', 'Not a known push service.');
    await matchOr404(req.params.id);
    await push.subscribe(req.params.id, b.endpoint, b.keys);
    return reply.code(201).send({ ok: true });
  });
  app.delete<ById>('/api/matches/:id/push', async (req) => {
    await push.unsubscribe(parse(z.object({ endpoint: z.string().max(1000) }), req.body).endpoint);
    return { ok: true };
  });

  const webRoot = resolve(over.webRoot ?? 'dist/web');
  if (existsSync(webRoot)) {
    await app.register(fastifyStatic, {
      root: webRoot,
      setHeaders: (res, path) => { res.header('cache-control', path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'); },
    });
  }
  app.setNotFoundHandler((req, reply) => {
    if (req.method === 'GET' && !req.url.startsWith('/api/') && existsSync(webRoot)) return reply.sendFile('index.html');
    return reply.code(404).send({ error: 'Not found', code: 'not_found' });
  });

  hub.attach(app.server);
  return {
    app, store, hub, sim, bus,
    async start() {
      // Balls stored just before a crash may have missed their commentary.
      for (const m of await store.list()) {
        for (const b of await store.recentBalls(m.id, 30)) if (!b.commentary) await store.setCommentary(b.matchId, b.seq, bankLine(b), 'ai-bank');
      }
      if (cfg.RUN_SIMULATOR) await sim.start();
      await app.listen({ port: cfg.PORT, host: cfg.HOST });
      return app.server.address() as { port: number };
    },
    async stop() {
      hub.close();
      await sim.stop();
      await app.close();
      await bus.close();
      await db.close();
    },
  };
}
