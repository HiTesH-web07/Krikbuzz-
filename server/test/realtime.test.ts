import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { nextDelivery } from '../src/delivery';
import { ADMIN, boot, until } from './helpers';

let s: Awaited<ReturnType<typeof boot>>;
const pushed: any[] = [];
beforeAll(async () => {
  s = await boot({ BALL_INTERVAL_MS: '20' }, { pushSend: async (sub: any, payload: string) => { pushed.push({ endpoint: sub.endpoint, ...JSON.parse(payload) }); throw Object.assign(new Error('gone'), { statusCode: 410 }); } });
  // Enough history that early cursors have to be served from the database, not memory.
  while ((await s.store.recordBall('demo', (st) => nextDelivery(st))).ball.seq < 700);
}, 30_000);
afterAll(() => s.stop());

const contiguous = (seqs: number[], from: number) => expect(seqs).toEqual(seqs.map((_, i) => from + i));

describe('websocket', () => {
  it('replays from the database and memory, then goes live with no gap, repeat or reordering', async () => {
    // Balls are bowled every 20ms throughout, so every join races with live play.
    const fans = [0, 1, 50, 400, 650].flatMap((since) => Array.from({ length: 4 }, () => ({ since, c: s.connect(since) })));
    const target = (await s.store.match('demo'))!.lastSeq + 60;
    await until(() => fans.every((f) => f.c.balls().at(-1)?.seq >= target), 15_000);
    for (const f of fans) { contiguous(f.c.balls().map((b) => b.seq), f.since + 1); f.c.ws.close(); }
  }, 20_000);

  it('survives repeated disconnects without missing a ball', async () => {
    const seen: number[] = [];
    let since = (await s.store.match('demo'))!.lastSeq;
    const start = since + 1;
    for (let i = 0; i < 6; i++) {
      const c = s.connect(since);
      await until(() => c.balls().length >= 5);
      c.ws.terminate();
      seen.push(...c.balls().map((b) => b.seq));
      since = seen.at(-1)!;
      await new Promise((r) => setTimeout(r, 80));
    }
    contiguous(seen, start);
  });

  it('starts from now without since, and with a since from the future', async () => {
    for (const since of [undefined, 9_999_999]) {
      const now = (await s.store.match('demo'))!.lastSeq;
      const c = s.connect(since);
      await until(() => c.balls().length > 3);
      expect(c.balls()[0].seq).toBeGreaterThan(now);
      contiguous(c.balls().map((b) => b.seq), c.balls()[0].seq);
      c.ws.close();
    }
  });

  it('recovers balls whose pub/sub message was lost', async () => {
    const c = s.connect();
    await until(() => c.balls().length > 2);
    const publish = s.bus.publish;
    s.bus.publish = (ch, m: any) => { if (m.type !== 'ball' || m.seq % 3 === 0) publish(ch, m); };
    const mark = c.balls().at(-1).seq;
    await until(() => c.balls().at(-1).seq > mark + 30);
    s.bus.publish = publish;
    contiguous(c.balls().map((b) => b.seq), c.balls()[0].seq);
    c.ws.close();
  });

  it('sends commentary separately from the ball, one line for each', async () => {
    const c = s.connect();
    await until(() => c.messages.filter((m) => m.type === 'commentary').length > 10);
    for (const m of c.messages.filter((x) => x.type === 'commentary')) { expect(m).not.toHaveProperty('seq'); expect(m.text).not.toMatch(/[{}]|undefined/); }
    c.ws.close();
  });

  it('pushes a wicket to subscribers, and forgets a subscription that has expired', async () => {
    const endpoint = 'https://fcm.googleapis.com/fcm/send/device';
    await s.call('POST', '/api/matches/demo/push', { endpoint, keys: { p256dh: 'a', auth: 'b' } });
    await until(() => pushed.length > 0, 10_000);
    expect(pushed[0]).toMatchObject({ endpoint, matchId: 'demo', title: expect.stringMatching(/^WICKET! .+ is out$/) });
    await until(async () => (await s.store.db.query('SELECT 1 FROM push_subscriptions')).length === 0);
  });

  it('refuses unknown matches and bad cursors', async () => {
    await expect(s.connect(0, 'nope').opened).rejects.toThrow('404');
    await expect(s.connect(-1).opened).rejects.toThrow('400');
  });

  it('lets an admin force a wicket and start another match', async () => {
    const { body } = await s.call('POST', '/api/auth/login', ADMIN);
    expect((await s.call('POST', '/api/matches/derby/simulate', { balls: 1 }, body.token)).status).toBe(409);
    const c = s.connect(0, 'derby');
    await c.opened;
    expect((await s.call('POST', '/api/matches/derby/simulate', { action: 'start', event: 'wicket' }, body.token)).status).toBe(200);
    await until(() => c.balls().length > 0);
    expect(c.balls()[0].wicket).not.toBeNull();
    // Several bulk commands at once must not run past the end and start a second match.
    await Promise.all(Array.from({ length: 6 }, () => s.call('POST', '/api/matches/derby/simulate', { balls: 60 }, body.token)));
    await until(async () => (await s.store.match('derby'))!.status === 'completed', 15_000);
    await new Promise((r) => setTimeout(r, 300));
    expect(c.balls().at(-1).matchEnded).toBe(true);
    expect(c.balls().at(-1).cycle).toBe(1);
    expect((await s.call('POST', '/api/matches/derby/simulate', { action: 'start' }, body.token)).status).toBe(409);
    c.ws.close();
  }, 20_000);
});
