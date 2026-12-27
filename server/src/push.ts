import * as webpush from 'web-push';
import type { BallMessage } from '../../shared/types';
import type { Config } from './config';
import { setting, type Db } from './db';

/** Browser push services. Anything else is refused so the server cannot be pointed at arbitrary hosts. */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /\.push\.apple\.com$/, /\.notify\.windows\.com$/];
export function validEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && !u.port && PUSH_HOSTS.some((h) => h.test(u.hostname));
  } catch { return false; }
}

type Send = (sub: webpush.PushSubscription, payload: string) => Promise<unknown>;

export class Push {
  private constructor(private db: Db, readonly publicKey: string, private sendOne: Send) {}

  static async create(db: Db, cfg: Config, send?: Send) {
    let keys = { publicKey: cfg.VAPID_PUBLIC_KEY, privateKey: cfg.VAPID_PRIVATE_KEY };
    if (!keys.publicKey || !keys.privateKey) keys = JSON.parse(await setting(db, 'vapid', () => JSON.stringify(webpush.generateVAPIDKeys())));
    const vapidDetails = { subject: cfg.VAPID_SUBJECT, publicKey: keys.publicKey!, privateKey: keys.privateKey! };
    return new Push(db, keys.publicKey!, send ?? ((sub, payload) => webpush.sendNotification(sub, payload, { vapidDetails, TTL: 60, urgency: 'high', timeout: 5000 })));
  }

  subscribe = (matchId: string, endpoint: string, keys: { p256dh: string; auth: string }) =>
    this.db.query('INSERT INTO push_subscriptions (endpoint, match_id, keys) VALUES ($1,$2,$3) ON CONFLICT (endpoint) DO UPDATE SET match_id = $2, keys = $3', [endpoint, matchId, JSON.stringify(keys)]);
  unsubscribe = (endpoint: string) => this.db.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);

  async wicket(ball: BallMessage) {
    const w = ball.wicket;
    if (!w) return;
    const s = ball.score;
    const payload = JSON.stringify({ title: `WICKET! ${w.playerOut} is out`, body: `${s.team} ${s.runs}/${s.wickets} (${s.overs} ov)`, matchId: ball.matchId });
    const subs = await this.db.query('SELECT endpoint, keys FROM push_subscriptions WHERE match_id = $1', [ball.matchId]);
    for (let i = 0; i < subs.length; i += 50) {
      await Promise.all(subs.slice(i, i + 50).map(async (sub) => {
        try { await this.sendOne({ endpoint: sub.endpoint, keys: sub.keys }, payload); }
        catch (e: any) { if (e?.statusCode === 404 || e?.statusCode === 410) await this.unsubscribe(sub.endpoint); }
      }));
    }
  }
}
