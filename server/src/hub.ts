import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { BallMessage, LiveMessage } from '../../shared/types';
import type { Bus } from './bus';
import type { Store } from './store';

const RING = 600;
const PAGE = 500;
/** Balls are at most 2.8s apart, so one is overdue after this long. */
const OVERDUE = 2850;
/** A client this far behind is dropped; it reconnects and replays from its last seq. */
const MAX_BUFFERED = 2_000_000;

interface Client { ws: WebSocket; alive: boolean; cursor: number; live: boolean }

/** Recent balls and the connected fans of one match. */
class Room {
  readonly clients = new Set<Client>();
  /** Contiguous tail of the match, each ball already serialised. */
  private ring: { seq: number; ball: BallMessage; json: string }[] = [];
  lastSeq = 0;
  private work: Promise<unknown>;

  constructor(readonly id: string, private store: Store) {
    this.work = store.recentBalls(id, RING).then((balls) => {
      for (const b of balls) this.push(b);
    });
  }
  ready = () => this.work;
  private push(ball: BallMessage) {
    this.ring.push({ seq: ball.seq, ball, json: JSON.stringify(ball) });
    if (this.ring.length > RING) this.ring.shift();
    this.lastSeq = ball.seq;
  }
  private enqueue(fn: () => Promise<void>) {
    this.work = this.work.then(fn).catch(() => {});
    return this.work;
  }

  /** Balls go out strictly in order. A gap (lost pub/sub message) is filled from the database first. */
  ingest(ball: BallMessage) {
    return this.enqueue(async () => {
      if (ball.seq <= this.lastSeq) return;
      if (ball.seq > this.lastSeq + 1) await this.backfill();
      if (ball.seq > this.lastSeq) this.emit(ball);
    });
  }
  /** Safety net for when pub/sub goes quiet while balls are still being bowled. */
  poll() {
    // Measured from when the last ball was bowled, so late balls do not push the next check back.
    if (Date.now() - (this.ring.at(-1)?.ball.ts ?? 0) > OVERDUE) void this.enqueue(() => this.backfill());
  }
  private async backfill() {
    for (const b of await this.store.ballsSince(this.id, this.lastSeq, RING)) this.emit(b);
  }
  private emit(ball: BallMessage) {
    this.push(ball);
    const json = this.ring.at(-1)!.json;
    for (const c of this.clients) if (c.live && ball.seq > c.cursor) { send(c, json); c.cursor = ball.seq; }
  }

  broadcast(msg: Exclude<LiveMessage, BallMessage>) {
    if (msg.type === 'commentary') {
      // Keep the ring current so replays carry the commentary too.
      const e = this.ring.find((r) => r.seq === msg.ballSeq);
      if (e) { e.ball = { ...e.ball, commentary: msg.text, commentarySource: msg.source }; e.json = JSON.stringify(e.ball); }
    }
    const json = JSON.stringify(msg);
    for (const c of this.clients) if (c.live) send(c, json);
  }

  /**
   * Replays every ball after `since`, then switches the client to live.
   * Old balls come from the database in pages. Once the client's cursor reaches the ring,
   * the rest is sent and the client marked live in one synchronous step, so no ball can
   * arrive in between: nothing is missed, repeated or out of order.
   */
  async join(c: Client, since: number | null) {
    await this.ready();
    const oldest = await this.store.oldestSeq(this.id);
    // A cursor from the future (or none at all) means start from now.
    c.cursor = since === null || since > this.lastSeq ? this.lastSeq : since;
    send(c, JSON.stringify({ type: 'hello', matchId: this.id, lastSeq: this.lastSeq, oldestSeq: oldest } satisfies LiveMessage));
    if (c.ws.readyState !== WebSocket.OPEN) return;
    this.clients.add(c);
    while (c.ws.readyState === WebSocket.OPEN && this.ring.length && c.cursor < this.ring[0].seq - 1) {
      const page = await this.store.ballsSince(this.id, c.cursor, PAGE);
      if (!page.length) break;
      for (const b of page) c.ws.send(JSON.stringify(b));
      c.cursor = page.at(-1)!.seq;
      await drained(c.ws);
    }
    for (const e of this.ring) if (e.seq > c.cursor) { c.ws.send(e.json); c.cursor = e.seq; }
    // Commentary written while the client was loading would otherwise be lost to it.
    for (const e of this.ring.slice(-8)) if (since !== null && e.seq <= since && e.ball.commentary) {
      send(c, JSON.stringify({ type: 'commentary', matchId: this.id, ballSeq: e.seq, text: e.ball.commentary, source: e.ball.commentarySource! } satisfies LiveMessage));
    }
    c.live = true;
  }
}

function send(c: Client, json: string) {
  if (c.ws.readyState !== WebSocket.OPEN) return;
  if (c.ws.bufferedAmount > MAX_BUFFERED) return c.ws.terminate();
  c.ws.send(json);
}
async function drained(ws: WebSocket) {
  while (ws.readyState === WebSocket.OPEN && ws.bufferedAmount > MAX_BUFFERED / 4) await new Promise((r) => setTimeout(r, 20));
}

export class Hub {
  private rooms = new Map<string, Room>();
  private wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  private timers: NodeJS.Timeout[] = [];
  private others = new Map<string, { counts: Record<string, number>; at: number }>();
  private instance = Math.random().toString(36).slice(2);

  constructor(private store: Store, private bus: Bus) {
    bus.subscribe('live', (msg: LiveMessage) => {
      const room = this.rooms.get(msg.matchId);
      if (!room) return;
      if (msg.type === 'ball') void room.ingest(msg);
      else room.broadcast(msg as Exclude<LiveMessage, BallMessage>);
    });
    bus.subscribe('presence', (p: { from: string; counts: Record<string, number> }) => this.others.set(p.from, { counts: p.counts, at: Date.now() }));
    this.timers.push(
      setInterval(() => this.heartbeat(), 20_000),
      setInterval(() => { for (const r of this.rooms.values()) if (r.clients.size) r.poll(); }, 400),
      setInterval(() => this.presence(), 5000),
    );
    for (const t of this.timers) t.unref();
  }

  attach(server: Server) {
    server.on('upgrade', (req, socket, head) => { void this.upgrade(req, socket, head).catch(() => socket.destroy()); });
  }

  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on('error', () => socket.destroy());
    const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/ws') return refuse('404 Not Found');
    const matchId = url.searchParams.get('matchId') ?? 'demo';
    const raw = url.searchParams.get('since');
    const since = raw === null || raw === '' ? null : Number(raw);
    if (since !== null && (!Number.isInteger(since) || since < 0)) return refuse('400 Bad Request');
    let room = this.rooms.get(matchId);
    if (!room) {
      if (!(await this.store.match(matchId))) return refuse('404 Not Found');
      room = this.rooms.get(matchId) ?? new Room(matchId, this.store);
      this.rooms.set(matchId, room);
    }
    const target = room;
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const c: Client = { ws, alive: true, cursor: 0, live: false };
      ws.on('pong', () => { c.alive = true; });
      ws.on('error', () => ws.terminate());
      ws.on('close', () => target.clients.delete(c));
      target.join(c, since).catch(() => ws.terminate());
    });
  }

  /** Fans watching a match, across all instances. */
  viewers(matchId: string): number {
    let n = this.rooms.get(matchId)?.clients.size ?? 0;
    for (const [id, o] of this.others) {
      if (Date.now() - o.at > 15_000) this.others.delete(id);
      else if (id !== this.instance) n += o.counts[matchId] ?? 0;
    }
    return n;
  }
  private presence() {
    this.bus.publish('presence', { from: this.instance, counts: Object.fromEntries([...this.rooms].map(([id, r]) => [id, r.clients.size])) });
    for (const r of this.rooms.values()) if (r.clients.size) r.broadcast({ type: 'presence', matchId: r.id, viewers: this.viewers(r.id) });
  }
  private heartbeat() {
    for (const r of this.rooms.values()) for (const c of r.clients) {
      if (!c.alive) { c.ws.terminate(); r.clients.delete(c); continue; }
      c.alive = false;
      c.ws.ping();
    }
  }
  close() {
    this.timers.forEach(clearInterval);
    for (const r of this.rooms.values()) for (const c of r.clients) c.ws.close(1001);
    this.wss.close();
  }
}
