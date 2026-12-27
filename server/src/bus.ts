import { EventEmitter } from 'node:events';
import { Redis } from 'ioredis';

/** Pub/sub between instances. Every instance, including the sender, receives each message. */
export interface Bus {
  publish(channel: string, msg: unknown): void;
  subscribe(channel: string, fn: (msg: any) => void): void;
  /** Sliding window: true if this hit is within the limit. Refused hits do not count. */
  allow(key: string, limit: number, windowMs: number): Promise<boolean>;
  close(): Promise<void>;
}

/** Sliding-window limiter held in memory. */
export class MemoryLimiter {
  private hits = new Map<string, number[]>();
  allow(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => t > now - windowMs);
    const ok = recent.length < limit;
    if (ok) recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 20_000) for (const [k, v] of this.hits) if (v.at(-1)! < now - 3_600_000) this.hits.delete(k);
    return ok;
  }
}

export function memoryBus(): Bus {
  const em = new EventEmitter().setMaxListeners(0);
  const limiter = new MemoryLimiter();
  return {
    publish: (ch, msg) => { em.emit(ch, msg); },
    subscribe: (ch, fn) => { em.on(ch, fn); },
    allow: async (k, l, w) => limiter.allow(k, l, w),
    close: async () => { em.removeAllListeners(); },
  };
}

const PREFIX = 'krik:';
const SLIDING_WINDOW = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, ARGV[1] - ARGV[2])
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then return 0 end
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[4])
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 1`;

export function redisBus(url: string, log: (msg: string) => void): Bus {
  const pub = new Redis(url, { maxRetriesPerRequest: 1 });
  const sub = new Redis(url);
  const handlers = new Map<string, ((m: any) => void)[]>();
  const fallback = new MemoryLimiter();
  for (const c of [pub, sub]) c.on('error', (e) => log(`redis: ${e.message}`));
  sub.on('message', (ch, raw) => {
    const msg = JSON.parse(raw);
    handlers.get(ch)?.forEach((fn) => fn(msg));
  });
  let n = 0;
  return {
    // A lost publish is recovered by the hub, which backfills gaps from the database.
    publish: (ch, msg) => { pub.publish(PREFIX + ch, JSON.stringify(msg)).catch(() => {}); },
    subscribe: (ch, fn) => {
      const key = PREFIX + ch;
      const list = handlers.get(key);
      if (list) list.push(fn);
      else { handlers.set(key, [fn]); sub.subscribe(key).catch((e) => log(`redis subscribe: ${e.message}`)); }
    },
    async allow(k, limit, windowMs) {
      const now = Date.now();
      try {
        return (await pub.eval(SLIDING_WINDOW, 1, `${PREFIX}rl:${k}`, now, windowMs, limit, `${now}-${process.pid}-${n++}`)) === 1;
      } catch {
        return fallback.allow(k, limit, windowMs, now);
      }
    },
    close: async () => { pub.disconnect(); sub.disconnect(); },
  };
}
