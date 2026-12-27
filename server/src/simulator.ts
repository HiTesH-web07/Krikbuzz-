import type { Bus } from './bus';
import type { ForcedEvent, Rng } from './delivery';
import { nextDelivery } from './delivery';
import type { Recorded, Store } from './store';

export interface Command { action?: 'start' | 'ball'; event?: ForcedEvent; balls?: number; intervalMs?: number }
export interface SimOptions { intervalMs: number; retainCycles: number; rng?: Rng; log: (msg: string, err?: unknown) => void }

const LOCK = 724002;
class MatchOver extends Error {}

/**
 * Bowls every live match. Only the instance holding a database lock runs it; if that
 * instance dies, another takes over within a few seconds and carries on from the stored state.
 */
export class Simulator {
  private timers = new Map<string, NodeJS.Timeout>();
  private forced = new Map<string, ForcedEvent>();
  private intervals = new Map<string, number>();
  private queue = new Map<string, Promise<unknown>>();
  private lock: { release(): Promise<void> } | null = null;
  private election?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private store: Store, private bus: Bus, private opts: SimOptions,
    /** Slow follow-up work (commentary, push). Never awaited. */
    private after: (r: Recorded) => void,
  ) {
    bus.subscribe('control', (m: { matchId: string; cmd: Command }) => { if (this.lock) this.run(m.matchId, m.cmd); });
  }

  get leading() { return this.lock !== null; }

  async start() {
    await this.elect();
    this.election = setInterval(() => { if (!this.lock) void this.elect(); }, 2000);
  }
  private async elect() {
    if (this.stopped) return;
    try {
      const lock = await this.store.db.tryLock(LOCK, () => { this.lock = null; this.halt(); });
      if (!lock) return;
      if (this.stopped) return lock.release();
      this.lock = lock;
      this.opts.log('simulator: leading');
      for (const m of await this.store.list()) if (m.status === 'live') this.loop(m.id);
    } catch (e) { this.opts.log('simulator: election failed', e); }
  }
  private halt() { this.timers.forEach(clearTimeout); this.timers.clear(); }

  private loop(matchId: string) {
    clearTimeout(this.timers.get(matchId));
    let due = Date.now();
    const tick = async () => {
      if (!this.lock) return;
      let failed = false;
      const done = await this.bowl(matchId).catch((e) => { failed = true; this.opts.log('simulator: ball failed, retrying', e); return false; });
      if (!this.lock) return;
      if (done) return void this.timers.delete(matchId);
      // Aim at fixed times so slow writes do not stretch the gap between balls.
      due = Math.max(due + (failed ? 300 : this.intervals.get(matchId) ?? this.opts.intervalMs), Date.now());
      this.timers.set(matchId, setTimeout(tick, due - Date.now()));
    };
    this.timers.set(matchId, setTimeout(tick, 0));
  }

  /** Bowls one ball. Resolves to true when a match that does not loop has finished. */
  private bowl(matchId: string): Promise<boolean> {
    const run = (this.queue.get(matchId) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const event = this.forced.get(matchId);
      const r = await this.store.recordBall(matchId, (s) => {
        // Only the demo loops. Checked under the row lock, so queued commands cannot restart a finished match.
        if (s.complete && matchId !== 'demo') throw new MatchOver();
        return nextDelivery(s, this.opts.rng, event);
      }).catch((e) => { if (e instanceof MatchOver) return null; throw e; });
      if (!r) { await this.store.setStatus(matchId, 'completed'); return true; }
      if (event) this.forced.delete(matchId);
      this.bus.publish('live', r.ball);
      this.after(r);
      if (!r.ball.matchEnded) return false;
      if (matchId === 'demo') {
        if (this.opts.retainCycles) await this.store.prune(matchId, r.ball.cycle - this.opts.retainCycles + 1);
        return false;
      }
      await this.store.setStatus(matchId, 'completed');
      return true;
    });
    this.queue.set(matchId, run);
    return run;
  }

  /** Passes an admin command to whichever instance is leading. */
  command(matchId: string, cmd: Command) { this.bus.publish('control', { matchId, cmd }); }

  private async run(matchId: string, cmd: Command) {
    try {
      if (cmd.intervalMs) this.intervals.set(matchId, cmd.intervalMs);
      if (cmd.event) this.forced.set(matchId, cmd.event);
      if (cmd.action === 'start') {
        const m = await this.store.match(matchId);
        if (m?.status === 'upcoming') await this.store.setStatus(matchId, 'live');
        if (m && m.status !== 'completed' && !this.timers.has(matchId)) this.loop(matchId);
      }
      for (let i = 0; i < (cmd.balls ?? 0); i++) if (await this.bowl(matchId)) break;
    } catch (e) { this.opts.log('simulator: command failed', e); }
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.election);
    this.halt();
    const lock = this.lock;
    this.lock = null;
    await Promise.allSettled(this.queue.values());
    await lock?.release();
  }
}
