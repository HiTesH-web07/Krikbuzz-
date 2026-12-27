/**
 * Connects many fans, checks that every ball reaches every one of them in order, and
 * measures delivery time. Also drops one fan and checks its replay.
 * Usage: npm run loadtest -- --url https://host --clients 50 --seconds 40
 */
import { parseArgs } from 'node:util';
import { WebSocket } from 'ws';

const { values: a } = parseArgs({ options: { url: { type: 'string', default: 'http://localhost:8080' }, clients: { type: 'string', default: '50' }, seconds: { type: 'string', default: '40' }, match: { type: 'string', default: 'demo' } } });
const urls = a.url!.split(',');
const clients = Number(a.clients);
const api = async (p: string) => (await fetch(`${urls[0]}${p}`)).json() as any;

// Our clock and the server's may differ, so the pass mark uses the spread between the first and
// last client to receive each ball. The server-clock figure is printed as well.
const t0 = performance.now();
for (let i = 0; i < 5; i++) await api('/api/health');
const rtt = (performance.now() - t0) / 5;

const since = (await api(`/api/matches/${a.match}`)).lastSeq as number;
const arrivals = new Map<number, number[]>();
const seen: number[][] = Array.from({ length: clients }, () => []);
const skew: number[] = [];
const open = (i: number, from: number, onBall: (b: any) => void) => new Promise<WebSocket>((ok, no) => {
  const ws = new WebSocket(`${urls[i % urls.length].replace(/^http/, 'ws')}/ws?matchId=${a.match}&since=${from}`);
  ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.type === 'ball') onBall(m); });
  ws.on('open', () => ok(ws)).on('error', no);
});
const sockets = await Promise.all(seen.map((s, i) => open(i, since, (b) => {
  s.push(b.seq);
  arrivals.set(b.seq, [...(arrivals.get(b.seq) ?? []), Date.now()]);
  skew.push(Date.now() - b.ts);
})));
const connectedAt = Date.now();
console.log(`${clients} clients connected to ${urls.join(' and ')}, starting after ball ${since}`);

// One fan drops partway through and comes back with its last seq.
const dropped: number[] = [];
const first = await open(0, since, (b) => dropped.push(b.seq));
await new Promise((r) => setTimeout(r, Number(a.seconds) * 300));
first.terminate();
await new Promise((r) => setTimeout(r, Number(a.seconds) * 300));
const missedFrom = dropped.at(-1) ?? since;
const second = await open(0, missedFrom, (b) => dropped.push(b.seq));
await new Promise((r) => setTimeout(r, Number(a.seconds) * 400));

const last = Math.min(...seen.map((s) => s.at(-1) ?? 0));
[...sockets, second].forEach((s) => s.terminate());
const expected = Array.from({ length: last - since }, (_, i) => since + 1 + i);
const complete = (s: number[]) => expected.every((q, i) => s[i] === q);
const live = [...arrivals].filter(([q, t]) => q <= last && t[0] > connectedAt + 500);
const spread = Math.max(...live.map(([, t]) => Math.max(...t) - Math.min(...t)));
const gaps = live.map(([, t]) => Math.min(...t)).sort((x, y) => x - y);
const maxGap = Math.max(...gaps.slice(1).map((t, i) => t - gaps[i]));
const pct = (p: number) => skew.sort((x, y) => x - y)[Math.min(skew.length - 1, Math.floor(skew.length * p))];

const checks: [string, boolean][] = [
  [`every client got all ${expected.length} balls, in order, once`, expected.length > 0 && seen.every(complete)],
  [`reconnecting client missed nothing`, complete(dropped)],
  [`first to last client within 1s (worst ${spread} ms)`, spread < 1000],
  [`balls no more than 3s apart (longest gap ${maxGap} ms)`, maxGap <= 3000],
];
console.log(`Stored-to-received by server clock: p50 ${pct(0.5)} ms, p99 ${pct(0.99)} ms, max ${skew.at(-1)} ms (assumes synced clocks; HTTP round trip ${rtt.toFixed(0)} ms)`);
for (const [name, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
