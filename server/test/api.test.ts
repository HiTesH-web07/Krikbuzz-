import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyBall, initMatch, pointsFor } from '../../shared/engine';
import { mulberry32, nextDelivery } from '../src/delivery';
import { JAI, MUM } from '../src/teams';
import { ADMIN, boot, fakeLlm, until } from './helpers';

/** The simulator is off here, so each test bowls exactly the balls it needs. */
let s: Awaited<ReturnType<typeof boot>>;
const rng = mulberry32(3);
const bowl = async (n = 1, matchId = 'demo') => {
  let last!: Awaited<ReturnType<typeof s.store.recordBall>>;
  for (let i = 0; i < n; i++) { last = await s.store.recordBall(matchId, (st) => nextDelivery(st, rng)); s.bus.publish('live', last.ball); }
  return last;
};
const nextOver = async () => (await s.call('GET', '/api/matches/demo')).body.nextOver as { innings: number; over: number };

beforeAll(async () => {
  s = await boot({ RUN_SIMULATOR: 'false' }, { llm: fakeLlm((r) => (r.task === 'moderation' ? { results: JSON.parse(r.user).map((m: any) => ({ id: m.id, block: /useless human/.test(m.message) })) } : null)) });
});
afterAll(() => s.stop());

describe('auth', () => {
  it('signs up, logs in and identifies the user', async () => {
    const up = await s.call('POST', '/api/auth/signup', { email: 'A@Test.dev', password: 'password123', name: 'Asha' });
    expect(up.status).toBe(201);
    expect(up.body.user).toMatchObject({ email: 'a@test.dev', name: 'Asha', role: 'fan' });
    expect(JSON.stringify(up.body)).not.toContain('hash');
    const login = await s.call('POST', '/api/auth/login', { email: 'a@test.dev', password: 'password123' });
    expect(login.status).toBe(200);
    expect((await s.call('GET', '/api/auth/me', undefined, login.body.token)).body.user.id).toBe(up.body.user.id);
    expect(login.body.user).not.toHaveProperty('hash');
  });
  it('rejects bad input, duplicates and wrong passwords', async () => {
    expect((await s.call('POST', '/api/auth/signup', { email: 'nope', password: 'password123', name: 'X' })).status).toBe(400);
    expect((await s.call('POST', '/api/auth/signup', { email: 'b@test.dev', password: '123', name: 'X' })).status).toBe(400);
    expect((await s.call('POST', '/api/auth/signup', { email: 'a@test.dev', password: 'password123', name: 'X' })).status).toBe(409);
    expect((await s.call('POST', '/api/auth/login', { email: 'a@test.dev', password: 'wrong-pass' })).status).toBe(401);
    expect((await s.call('POST', '/api/auth/login', { email: 'ghost@test.dev', password: 'wrong-pass' })).status).toBe(401);
  });
  it('limits password guessing even when the caller fakes its address', async () => {
    const codes = [];
    for (let i = 0; i < 62; i++) {
      codes.push((await fetch(`${s.base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.0.0.${i}` }, body: JSON.stringify({ email: 'target@test.dev', password: 'guess' }) })).status);
    }
    expect(codes.slice(0, 60).every((c) => c === 401)).toBe(true);
    expect(codes.slice(60)).toEqual([429, 429]);
  });
  it('ignores a role sent at sign-up, and guards simulate', async () => {
    const sneaky = await s.call('POST', '/api/auth/signup', { email: 'sneaky@test.dev', password: 'password123', name: 'S', role: 'admin' });
    expect(sneaky.body.user.role).toBe('fan');
    expect((await s.call('POST', '/api/matches/demo/simulate', {})).status).toBe(401);
    expect((await s.call('POST', '/api/matches/demo/simulate', {}, 'not-a-token')).status).toBe(401);
    expect((await s.call('POST', '/api/matches/demo/simulate', {}, sneaky.body.token)).status).toBe(403);
    const admin = await s.call('POST', '/api/auth/login', ADMIN);
    expect((await s.call('POST', '/api/matches/demo/simulate', undefined, admin.body.token)).status).toBe(200);
  });
});

describe('balls', () => {
  it('serves every ball after since, in order, and replaying them rebuilds the scorecard', async () => {
    await bowl(400);
    const { balls } = (await s.call('GET', '/api/matches/demo/balls?since=0')).body;
    expect(balls.map((b: any) => b.seq)).toEqual(balls.map((_: any, i: number) => i + 1));
    let state = initMatch([MUM, JAI], 10);
    for (const b of balls) {
      const r = applyBall(state, b);
      expect(b.score).toEqual(r.score);
      state = r.state;
    }
    expect(state.cycle).toBeGreaterThan(1);
    expect((await s.call('GET', '/api/matches/demo')).body.state).toEqual(state);
    expect((await s.call('GET', '/api/matches/demo/balls?since=397')).body.balls.map((b: any) => b.seq)).toEqual([398, 399, 400]);
  });
  it('gives clear errors', async () => {
    expect((await s.call('GET', '/api/matches/nope')).status).toBe(404);
    expect((await s.call('GET', '/api/matches/nope/balls?since=0')).status).toBe(404);
    expect((await s.call('GET', '/api/matches/demo/balls?since=abc')).status).toBe(400);
    expect((await s.call('GET', '/api/nope')).status).toBe(404);
  });
});

describe('predictions', () => {
  const predict = (token: string | undefined, over: any, bucket = '6-10') => s.call('POST', '/api/matches/demo/predictions', { ...over, bucket }, token);

  it('requires a login and a valid body', async () => {
    const { token } = await s.signup();
    expect((await predict(undefined, await nextOver())).status).toBe(401);
    expect((await predict(token, await nextOver(), '7-9')).status).toBe(400);
    expect((await predict(token, { innings: 1, over: 99 })).status).toBe(400);
  });
  it('accepts one prediction per fan per over, even when sent twenty times at once', async () => {
    const { token, user } = await s.signup();
    const target = await nextOver();
    const codes = (await Promise.all(Array.from({ length: 20 }, () => predict(token, target)))).map((r) => r.status).sort();
    expect(codes).toEqual([201, ...Array(19).fill(409)]);
    expect(await s.store.myPredictions(user.id, 'demo')).toHaveLength(1);
  });
  it('locks when the over starts', async () => {
    const { token } = await s.signup();
    let target = await nextOver();
    for (;;) {
      const { ball } = await bowl();
      if (ball.innings === target.innings && ball.over === target.over) break;
      target = await nextOver();
    }
    const r = await predict(token, target);
    expect([r.status, r.body.code]).toEqual([409, 'over_locked']);
  });
  it('scores the over when it ends and updates the leaderboard', async () => {
    const fans = await Promise.all(['Low', 'Mid', 'High'].map((n) => s.signup(n)));
    const buckets = ['0-5', '6-10', '11+'] as const;
    const target = await nextOver();
    await Promise.all(fans.map((f, i) => predict(f.token, target, buckets[i])));
    let runs = -1;
    while (runs < 0) {
      const { ball } = await bowl();
      if (ball.innings === target.innings && ball.over === target.over && (ball.overEnded || ball.inningsEnded)) runs = ball.overRuns;
    }
    const board = (await s.call('GET', '/api/matches/demo/leaderboard')).body.leaderboard;
    for (const [i, f] of fans.entries()) {
      expect(board.find((r: any) => r.userId === f.user.id).points).toBe(pointsFor(buckets[i], runs));
      expect((await s.store.myPredictions(f.user.id, 'demo'))[0]).toMatchObject({ status: 'scored', actualRuns: runs });
    }
    expect(board.map((r: any) => r.points)).toEqual(board.map((r: any) => r.points).toSorted((a: number, b: number) => b - a));
  });
  it('voids overs an innings never reaches, and reopens them on the next loop', async () => {
    while ((await s.store.match('demo'))!.state.complete === false) await bowl();
    await bowl();
    const { token, user } = await s.signup();
    expect((await predict(token, { innings: 2, over: 10 })).status).toBe(201);
    // Chase finished early: force the state to one ball from victory.
    const m = (await s.store.match('demo'))!.state;
    while ((await s.store.match('demo'))!.state.current === 1) await bowl();
    const chase = (await s.store.match('demo'))!.state;
    chase.innings[1].target = 1;
    await s.store.db.query('UPDATE matches SET state = $1 WHERE id = $2', [JSON.stringify(chase), 'demo']);
    let ended = false;
    while (!ended) ended = (await bowl()).ball.matchEnded;
    expect((await s.store.myPredictions(user.id, 'demo'))[0]).toMatchObject({ status: 'void', points: 0, cycle: m.cycle });
    expect((await predict(token, { innings: 2, over: 10 })).status).toBe(201);
  });
});

describe('leaderboard', () => {
  it('still shows a new fan when more than 50 others have predicted', async () => {
    const fans = await Promise.all(Array.from({ length: 60 }, (_, i) => s.signup(`Crowd ${i}`)));
    const target = await nextOver();
    await Promise.all(fans.map((f) => s.call('POST', '/api/matches/demo/predictions', { ...target, bucket: '0-5' }, f.token)));
    const board = (await s.call('GET', '/api/matches/demo/leaderboard')).body.leaderboard;
    expect(fans.every((f) => board.some((r: any) => r.userId === f.user.id))).toBe(true);
    const mine = (await s.call('GET', '/api/matches/demo/predictions', undefined, fans[0].token)).body.standing;
    expect(mine).toEqual(board.find((r: any) => r.userId === fans[0].user.id));
  });
});

describe('chat', () => {
  const say = (token: string | undefined, text: string) => s.call('POST', '/api/matches/demo/chat', { text }, token);
  it('delivers a message live and keeps it', async () => {
    const { token } = await s.signup('Meera');
    const fan = s.connect();
    await until(() => fan.messages.some((m) => m.type === 'hello'));
    expect((await say(token, 'What a shot!')).status).toBe(201);
    await until(() => fan.messages.some((m) => m.type === 'chat' && m.message.text === 'What a shot!' && m.message.name === 'Meera'));
    expect((await s.call('GET', '/api/matches/demo/chat')).body.messages.at(-1).text).toBe('What a shot!');
    fan.ws.close();
  });
  it('blocks abuse with 422 and never broadcasts it', async () => {
    const { token } = await s.signup();
    const before = (await s.call('GET', '/api/matches/demo/chat')).body.messages.length;
    expect((await say(token, 'you are a b1tch')).status).toBe(422);
    expect((await say(token, 'what a useless human you are')).status).toBe(422);
    expect((await s.call('GET', '/api/matches/demo/chat')).body.messages).toHaveLength(before);
  });
  it('allows 5 messages per 10 seconds', async () => {
    const { token } = await s.signup();
    const codes = [];
    for (let i = 0; i < 7; i++) codes.push((await say(token, `Go team ${i}`)).status);
    expect(codes).toEqual([201, 201, 201, 201, 201, 429, 429]);
    expect((await say(undefined, 'hi')).status).toBe(401);
    expect((await say((await s.signup()).token, '   ')).status).toBe(400);
  });
});

describe('push subscriptions', () => {
  it('accepts browser push services only', async () => {
    const keys = { p256dh: 'x', auth: 'y' };
    expect((await s.call('POST', '/api/matches/demo/push', { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys })).status).toBe(201);
    for (const endpoint of ['http://169.254.169.254/latest', 'https://evil.example/fcm.googleapis.com', 'https://fcm.googleapis.com.evil.example/x']) {
      expect((await s.call('POST', '/api/matches/demo/push', { endpoint, keys })).status).toBe(400);
    }
  });
});
