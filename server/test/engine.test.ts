import { describe, expect, it } from 'vitest';
import { applyBall, bucketFor, currentInnings, formatOvers, initMatch, isLegal, nextOpenOver, pointsFor, predictionTarget, runRate, totalRuns } from '../../shared/engine';
import type { Delivery, MatchState } from '../../shared/types';
import { mulberry32, nextDelivery } from '../src/delivery';
import { JAI, MUM } from '../src/teams';

const fresh = (overs = 10) => initMatch([MUM, JAI], overs);
/** Builds a delivery that follows on from the state. */
const ball = (s: MatchState, over: Partial<Delivery> = {}): Delivery => {
  const inn = currentInnings(s);
  return {
    cycle: s.cycle, innings: s.current, over: Math.floor(inn.legalBalls / 6) + 1,
    striker: inn.striker, nonStriker: inn.nonStriker, bowler: inn.bowler ?? 'Farhan Lodha',
    batRuns: 0, extraType: null, extraRuns: 0, wicket: null, freeHit: inn.freeHit,
    shot: 'push', length: 'full', zone: 'cover', ...over,
  };
};
const play = (s: MatchState, ...balls: Partial<Delivery>[]) => balls.reduce((acc, b) => applyBall(acc, ball(acc, b)).state, s);

describe('scoring', () => {
  it('counts only legal balls towards the over', () => {
    const s = play(fresh(), { extraType: 'wide', extraRuns: 1 }, { extraType: 'noball', extraRuns: 1, batRuns: 4 }, { batRuns: 1 });
    const inn = currentInnings(s);
    expect(inn.runs).toBe(7);
    expect(inn.legalBalls).toBe(1);
    expect(formatOvers(inn.legalBalls)).toBe('0.1');
    expect(inn.overs[0].balls).toEqual(['wd', '5nb', '1']);
  });
  it('computes run rate from balls, not from the overs decimal', () => {
    expect(runRate(45, 27)).toBe(10); // 4.3 overs is 4.5 overs of time
    expect(runRate(0, 0)).toBe(0);
  });
  it('a wide is not a ball faced, a no-ball is', () => {
    const inn = currentInnings(play(fresh(), { extraType: 'wide', extraRuns: 1 }, { extraType: 'noball', extraRuns: 1 }));
    expect(inn.batters[0]).toMatchObject({ balls: 1, runs: 0 });
  });
  it('does not charge byes and leg byes to the bowler or the batter', () => {
    const inn = currentInnings(play(fresh(), { extraType: 'bye', extraRuns: 4 }, { extraType: 'legbye', extraRuns: 1 }));
    expect(inn.runs).toBe(5);
    expect(inn.bowlers[0]).toMatchObject({ runs: 0, balls: 2 });
    expect(inn.batters.every((b) => b.runs === 0)).toBe(true);
    expect(inn.extras).toEqual({ wide: 0, noball: 0, bye: 4, legbye: 1 });
  });
  it('rotates strike on odd runs and at the end of the over', () => {
    const [a, b] = MUM.players;
    expect(currentInnings(play(fresh(), { batRuns: 1 })).striker).toBe(b);
    expect(currentInnings(play(fresh(), {}, {}, {}, {}, {}, {})).striker).toBe(b);
    expect(currentInnings(play(fresh(), {}, {}, {}, {}, {}, { batRuns: 1 })).striker).toBe(a);
    // A wide that runs away for five: one wide and four boundary runs, so no swap.
    expect(currentInnings(play(fresh(), { extraType: 'wide', extraRuns: 5 })).striker).toBe(a);
  });
  it('credits a maiden despite leg byes, but not after a wide', () => {
    const dots = [{}, {}, {}, {}, {}];
    expect(currentInnings(play(fresh(), ...dots, { extraType: 'legbye', extraRuns: 1 })).bowlers[0].maidens).toBe(1);
    expect(currentInnings(play(fresh(), { extraType: 'wide', extraRuns: 1 }, ...dots, {})).bowlers[0].maidens).toBe(0);
  });
  it('a run out is not a bowler wicket and brings in the next batter', () => {
    const s0 = fresh();
    const inn = currentInnings(play(s0, { batRuns: 1, wicket: { kind: 'runout', playerOut: MUM.players[1], fielder: 'Imran Qazi' } }));
    expect(inn.wickets).toBe(1);
    expect(inn.bowlers[0].wickets).toBe(0);
    expect([inn.striker, inn.nonStriker].sort()).toEqual([MUM.players[0], MUM.players[2]].sort());
    expect(inn.fow[0]).toMatchObject({ runs: 1, overs: '0.1' });
  });
  it('ends an innings all out, sets the target, and does not mutate its input', () => {
    const s0 = fresh();
    const before = JSON.stringify(s0);
    let s = s0;
    for (let i = 0; i < 10; i++) s = applyBall(s, ball(s, { wicket: { kind: 'bowled', playerOut: currentInnings(s).striker, fielder: null } })).state;
    expect(s.innings[0]).toMatchObject({ complete: true, wickets: 10, legalBalls: 10 });
    expect(s.current).toBe(2);
    expect(currentInnings(s).target).toBe(1);
    expect(JSON.stringify(s0)).toBe(before);
  });
  it('decides a chase, a defence and a tie', () => {
    const first = (runs: number) => play(fresh(1), { batRuns: runs }, {}, {}, {}, {}, {});
    expect(play(first(4), { batRuns: 6 }).result).toBe('Jaipur Comets won by 10 wickets');
    expect(play(first(4), { batRuns: 1 }, {}, {}, {}, {}, {}).result).toBe('Mumbai Monsoon won by 3 runs');
    expect(play(first(4), { batRuns: 4 }, {}, {}, {}, {}, {}).result).toBe('Match tied');
  });
  it('rejects a ball for the wrong over', () => {
    expect(() => applyBall(fresh(), ball(fresh(), { over: 3 }))).toThrow(/expected over 1/);
  });
});

describe('simulated matches', () => {
  it('stay internally consistent over 200 loops', () => {
    const rng = mulberry32(7);
    let s = fresh();
    let runs = 0, wickets = 0, legal = 0;
    while (s.cycle <= 200) {
      const d = nextDelivery(s, rng);
      const r = applyBall(s, d);
      runs += totalRuns(d); wickets += d.wicket ? 1 : 0; legal += isLegal(d) ? 1 : 0;
      expect(r.score).toMatchObject({ runs, wickets, legalBalls: legal });
      if (r.inningsEnded) {
        const inn = r.state.innings[d.innings - 1];
        const extras = Object.values(inn.extras).reduce((a, b) => a + b);
        expect(inn.batters.reduce((a, b) => a + b.runs, extras)).toBe(runs);
        expect(inn.overs.reduce((a, o) => a + o.runs, 0)).toBe(runs);
        expect(inn.bowlers.reduce((a, b) => a + b.balls, 0)).toBe(legal);
        expect(Math.max(...inn.bowlers.map((b) => b.balls))).toBeLessThanOrEqual(12);
        for (let i = 1; i < inn.overs.length; i++) expect(inn.overs[i].bowler).not.toBe(inn.overs[i - 1].bowler);
        runs = wickets = legal = 0;
      }
      s = r.state;
    }
  });
});

describe('predictions', () => {
  it('buckets and scores: 10 exact, 3 adjacent, 0 otherwise', () => {
    expect([0, 5, 6, 10, 11, 36].map(bucketFor)).toEqual(['0-5', '0-5', '6-10', '6-10', '11+', '11+']);
    expect([pointsFor('6-10', 8), pointsFor('6-10', 12), pointsFor('6-10', 2)]).toEqual([10, 3, 3]);
    expect([pointsFor('0-5', 11), pointsFor('11+', 5)]).toEqual([0, 0]);
  });
  it('locks an over on its first ball, even a wide', () => {
    const s = fresh();
    expect(predictionTarget(s, 1, 1)).toEqual({ ok: true, cycle: 1 });
    const after = play(s, { extraType: 'wide', extraRuns: 1 });
    expect(predictionTarget(after, 1, 1)).toEqual({ ok: false, reason: 'locked' });
    expect(nextOpenOver(after)).toEqual({ cycle: 1, innings: 1, over: 2 });
  });
  it('keeps the next over open through the current one', () => {
    const s = play(fresh(), {}, {}, {}, {}, {}, {});
    expect(predictionTarget(s, 1, 2).ok).toBe(true);
    expect(predictionTarget(play(s, {}), 1, 2).ok).toBe(false);
  });
  it('handles innings and loop boundaries', () => {
    const lastOver = play(fresh(1), {});
    expect(nextOpenOver(lastOver)).toEqual({ cycle: 1, innings: 2, over: 1 });
    const second = play(lastOver, {}, {}, {}, {}, {});
    expect(predictionTarget(second, 1, 1)).toEqual({ ok: false, reason: 'locked' });
    const done = play(second, { batRuns: 4 });
    expect(done.complete).toBe(true);
    expect(predictionTarget(done, 1, 1)).toEqual({ ok: true, cycle: 2 });
  });
  it('rejects overs that do not exist', () => {
    for (const [i, o] of [[1, 0], [1, 11], [3, 1], [1, 1.5]]) expect(predictionTarget(fresh(), i, o)).toEqual({ ok: false, reason: 'invalid' });
  });
});
