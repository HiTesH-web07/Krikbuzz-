import { currentInnings, initMatch, teamOf } from '../../shared/engine';
import type { Delivery, ExtraType, MatchState, WicketKind } from '../../shared/types';

/** Outcomes an admin can ask for on the next ball. */
export type ForcedEvent = 'wicket' | 'six' | 'four' | 'dot' | 'wide' | 'noball';
export type Rng = () => number;

export function mulberry32(seed: number): Rng {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(rng: Rng, xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)];
function weighted<T extends string>(rng: Rng, table: Record<T, number>): T {
  const entries = Object.entries(table) as [T, number][];
  let r = rng() * entries.reduce((a, [, w]) => a + w, 0);
  for (const [k, w] of entries) if ((r -= w) < 0) return k;
  return entries[0][0];
}

const LENGTHS = ['yorker', 'full', 'good length', 'short of a length', 'short'] as const;
const SHOTS: Record<'dot' | 'run' | 'four' | 'six' | 'miss', readonly string[]> = {
  dot: ['forward defence', 'push', 'back-foot punch', 'leave'],
  run: ['nudge', 'push', 'clip', 'dab', 'drive', 'cut'],
  four: ['cover drive', 'straight drive', 'square cut', 'flick', 'pull', 'sweep', 'upper cut'],
  six: ['pull', 'slog sweep', 'lofted drive', 'helicopter flick', 'hook'],
  miss: ['drive', 'slog', 'sweep', 'pull', 'flick'],
};
const ZONES = ['cover', 'point', 'third man', 'fine leg', 'square leg', 'midwicket', 'long-on', 'long-off'] as const;

type Outcome = '0' | '1' | '2' | '3' | '4' | '6' | 'W' | 'wd' | 'nb' | 'b' | 'lb';

function chooseBowler(s: MatchState, rng: Rng): string {
  const inn = currentInnings(s);
  const last = inn.overs.at(-1)?.bowler;
  const quota = Math.ceil(s.oversLimit / 5);
  const bowled = (n: string) => Math.ceil((inn.bowlers.find((b) => b.name === n)?.balls ?? 0) / 6);
  const pool = teamOf(s, inn.bowling).bowlers.filter((n) => n !== last && bowled(n) < quota);
  // Spreading overs evenly means the quota can never paint the captain into a corner.
  const least = Math.min(...pool.map(bowled));
  return pick(rng, pool.filter((n) => bowled(n) === least));
}

/** Rolls the next delivery for a match, starting a new loop if the last one finished. */
export function nextDelivery(prev: MatchState, rng: Rng = Math.random, forced?: ForcedEvent): Delivery {
  const s = prev.complete ? initMatch(prev.teams, prev.oversLimit, prev.cycle + 1, prev.result) : prev;
  const inn = currentInnings(s);
  const over = Math.floor(inn.legalBalls / 6) + 1;
  const midOver = inn.overs.at(-1)?.over === over;
  const bowler = midOver ? inn.bowler! : chooseBowler(s, rng);
  const fielding = teamOf(s, inn.bowling);

  const death = over > s.oversLimit * 0.7;
  const tail = inn.wickets >= 6;
  let outcome = weighted<Outcome>(rng, {
    '0': tail ? 38 : 28, '1': 34, '2': 8, '3': 0.6,
    '4': tail ? 8 : 13, '6': (death ? 10 : 7) - (tail ? 4 : 0),
    W: death || tail ? 8 : 5, wd: 4.5, nb: 1, b: 0.8, lb: 1.8,
  });
  if (forced) outcome = ({ wicket: 'W', six: '6', four: '4', dot: '0', wide: 'wd', noball: 'nb' } as const)[forced];

  const d: Delivery = {
    cycle: s.cycle, innings: s.current, over, striker: inn.striker, nonStriker: inn.nonStriker, bowler,
    batRuns: 0, extraType: null, extraRuns: 0, wicket: null, freeHit: inn.freeHit,
    shot: 'leave', length: pick(rng, LENGTHS), zone: pick(rng, ZONES),
  };
  const extra = (t: ExtraType, runs: number) => { d.extraType = t; d.extraRuns = runs; };

  switch (outcome) {
    case 'wd': extra('wide', rng() < 0.08 ? 5 : 1); break;
    case 'nb': {
      extra('noball', 1);
      d.batRuns = Number(weighted(rng, { '0': 50, '1': 30, '4': 12, '6': 8 }));
      d.shot = pick(rng, SHOTS[d.batRuns === 6 ? 'six' : d.batRuns === 4 ? 'four' : d.batRuns ? 'run' : 'dot']);
      break;
    }
    case 'b': extra('bye', pick(rng, [1, 1, 2, 4])); d.shot = pick(rng, SHOTS.miss); break;
    case 'lb': extra('legbye', pick(rng, [1, 1, 1, 4])); d.shot = pick(rng, SHOTS.miss); break;
    case 'W': {
      d.shot = pick(rng, SHOTS.miss);
      // Only a run out is possible off a free hit.
      const kind: WicketKind = d.freeHit ? 'runout'
        : weighted(rng, { caught: 58, bowled: 20, lbw: 10, runout: 7, stumped: 5 });
      if (kind === 'runout') {
        d.batRuns = rng() < 0.5 ? 1 : 0;
        d.wicket = { kind, playerOut: rng() < 0.5 ? d.striker : d.nonStriker, fielder: pick(rng, fielding.players) };
      } else {
        const fielder = kind === 'caught' ? pick(rng, fielding.players) : kind === 'stumped' ? fielding.keeper : null;
        d.wicket = { kind, playerOut: d.striker, fielder };
      }
      break;
    }
    default: {
      d.batRuns = Number(outcome);
      d.shot = pick(rng, SHOTS[d.batRuns === 6 ? 'six' : d.batRuns === 4 ? 'four' : d.batRuns ? 'run' : 'dot']);
    }
  }
  return d;
}
