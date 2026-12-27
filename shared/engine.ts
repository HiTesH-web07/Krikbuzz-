import type { Bucket, Delivery, InningsState, MatchState, Score, Team } from './types';

/**
 * The scoring engine: a pure reducer from deliveries to a scorecard.
 * The server uses it to record balls and the browser uses it to follow along,
 * so both always agree.
 */

export const formatOvers = (legalBalls: number) => `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
const round2 = (n: number) => Math.round(n * 100) / 100;
export const runRate = (runs: number, legalBalls: number) => (legalBalls ? round2((runs * 6) / legalBalls) : 0);
export const isLegal = (d: Pick<Delivery, 'extraType'>) => d.extraType !== 'wide' && d.extraType !== 'noball';
export const totalRuns = (d: Pick<Delivery, 'batRuns' | 'extraRuns'>) => d.batRuns + d.extraRuns;

function newInnings(number: 1 | 2, batting: Team, bowling: Team, target: number | null): InningsState {
  return {
    number, batting: batting.short, bowling: bowling.short,
    runs: 0, wickets: 0, legalBalls: 0,
    extras: { wide: 0, noball: 0, bye: 0, legbye: 0 },
    batters: batting.players.slice(0, 2).map(newBatter), bowlers: [], overs: [], fow: [],
    partnership: { runs: 0, balls: 0 },
    striker: batting.players[0], nonStriker: batting.players[1], bowler: null,
    lastStartedOver: 0, freeHit: false, target, complete: false,
  };
}
const newBatter = (name: string) => ({ name, runs: 0, balls: 0, fours: 0, sixes: 0, out: null as string | null });

export function initMatch(teams: [Team, Team], oversLimit: number, cycle = 1, previousResult: string | null = null): MatchState {
  // Sides take turns batting first on each loop.
  const first = (cycle - 1) % 2;
  return {
    cycle, oversLimit, teams, current: 1, complete: false, result: null, previousResult,
    innings: [newInnings(1, teams[first], teams[1 - first], null)],
  };
}

export const teamOf = (s: MatchState, short: string) => s.teams.find((t) => t.short === short)!;
export const currentInnings = (s: MatchState) => s.innings[s.current - 1];

export function scoreOf(inn: InningsState): Score {
  return {
    team: inn.batting, runs: inn.runs, wickets: inn.wickets, legalBalls: inn.legalBalls,
    overs: formatOvers(inn.legalBalls), runRate: runRate(inn.runs, inn.legalBalls), target: inn.target,
  };
}

export function requiredRate(s: MatchState): { runs: number; balls: number; rate: number } | null {
  const inn = currentInnings(s);
  if (inn.target === null || inn.complete) return null;
  const runs = inn.target - inn.runs;
  const balls = s.oversLimit * 6 - inn.legalBalls;
  return { runs, balls, rate: runRate(runs, balls) };
}

export function ballLabel(d: Delivery): string {
  const total = totalRuns(d);
  if (d.wicket) return total ? `W${total}` : 'W';
  if (d.extraType === 'wide') return total > 1 ? `${total}wd` : 'wd';
  if (d.extraType === 'noball') return total > 1 ? `${total}nb` : 'nb';
  if (d.extraType === 'bye') return `${total}b`;
  if (d.extraType === 'legbye') return `${total}lb`;
  return String(total);
}

function describeDismissal(d: Delivery): string {
  const w = d.wicket!;
  switch (w.kind) {
    case 'bowled': return `b ${d.bowler}`;
    case 'lbw': return `lbw b ${d.bowler}`;
    case 'caught': return w.fielder === d.bowler ? `c & b ${d.bowler}` : `c ${w.fielder} b ${d.bowler}`;
    case 'stumped': return `st ${w.fielder} b ${d.bowler}`;
    case 'runout': return `run out (${w.fielder})`;
  }
}

export interface Applied {
  state: MatchState;
  /** Ball number within the over (see BallMessage.ball). */
  ball: number;
  score: Score;
  overEnded: boolean;
  overRuns: number;
  inningsEnded: boolean;
  matchEnded: boolean;
}

/** Applies one delivery, returning a new state. The input is not modified. */
export function applyBall(prev: MatchState, d: Delivery): Applied {
  let s = structuredClone(prev);
  // The first ball after a finished match opens the next one.
  if (d.cycle !== s.cycle) s = initMatch(s.teams, s.oversLimit, d.cycle, s.result ?? s.previousResult);
  if (d.innings !== s.current) throw new Error(`Ball for innings ${d.innings} while innings ${s.current} is in play`);
  const inn = currentInnings(s);
  if (inn.complete || s.complete) throw new Error('Innings is over');
  const expectedOver = Math.floor(inn.legalBalls / 6) + 1;
  if (d.over !== expectedOver) throw new Error(`Ball for over ${d.over}, expected over ${expectedOver}`);

  const legal = isLegal(d);
  const total = totalRuns(d);
  const ball = (inn.legalBalls % 6) + 1;

  let over = inn.overs.at(-1);
  if (!over || over.over !== d.over) {
    over = { over: d.over, bowler: d.bowler, runs: 0, wickets: 0, conceded: 0, balls: [], complete: false };
    inn.overs.push(over);
    inn.lastStartedOver = d.over;
  }
  let bowler = inn.bowlers.find((b) => b.name === d.bowler);
  if (!bowler) {
    bowler = { name: d.bowler, balls: 0, runs: 0, wickets: 0, maidens: 0, wides: 0, noballs: 0, dots: 0 };
    inn.bowlers.push(bowler);
  }
  const batter = inn.batters.find((b) => b.name === d.striker)!;

  inn.runs += total;
  over.runs += total;
  over.balls.push(ballLabel(d));
  inn.partnership.runs += total;
  if (legal) { inn.legalBalls++; bowler.balls++; inn.partnership.balls++; }

  // A wide is not a ball faced; a no-ball is.
  if (d.extraType !== 'wide') batter.balls++;
  batter.runs += d.batRuns;
  if (d.batRuns === 4) batter.fours++;
  if (d.batRuns === 6) batter.sixes++;

  // Byes and leg byes are not charged to the bowler.
  const conceded = d.batRuns + (legal ? 0 : d.extraRuns);
  bowler.runs += conceded;
  over.conceded += conceded;
  if (legal && total === 0) bowler.dots++;
  if (d.extraType) inn.extras[d.extraType] += d.extraRuns;
  if (d.extraType === 'wide') bowler.wides++;
  if (d.extraType === 'noball') bowler.noballs++;

  inn.striker = d.striker;
  inn.nonStriker = d.nonStriker;
  inn.bowler = d.bowler;

  if (d.wicket) {
    inn.wickets++;
    over.wickets++;
    if (d.wicket.kind !== 'runout') bowler.wickets++;
    inn.batters.find((b) => b.name === d.wicket!.playerOut)!.out = describeDismissal(d);
    inn.fow.push({ wicket: inn.wickets, runs: inn.runs, overs: formatOvers(inn.legalBalls), player: d.wicket.playerOut });
    inn.partnership = { runs: 0, balls: 0 };
    const next = teamOf(s, inn.batting).players[inn.wickets + 1];
    if (next) {
      inn.batters.push(newBatter(next));
      if (inn.striker === d.wicket.playerOut) inn.striker = next;
      else inn.nonStriker = next;
    }
  }

  const swap = () => { [inn.striker, inn.nonStriker] = [inn.nonStriker, inn.striker]; };
  // Runs actually run between the wickets decide who is on strike.
  const ran = d.extraType === 'wide' ? d.extraRuns - 1 : d.extraType === 'noball' ? d.batRuns : total;
  if (ran % 2 === 1) swap();

  // A free hit carries over a wide or another no-ball.
  inn.freeHit = d.extraType === 'noball' || (d.freeHit && !legal);

  const overEnded = legal && inn.legalBalls % 6 === 0;
  if (overEnded) {
    over.complete = true;
    if (over.conceded === 0) bowler.maidens++;
    swap();
  }

  const chased = inn.target !== null && inn.runs >= inn.target;
  const inningsEnded = inn.wickets >= 10 || inn.legalBalls >= s.oversLimit * 6 || chased;
  let matchEnded = false;
  const score = scoreOf(inn);
  if (inningsEnded) {
    inn.complete = true;
    if (s.current === 1) {
      s.innings.push(newInnings(2, teamOf(s, inn.bowling), teamOf(s, inn.batting), inn.runs + 1));
      s.current = 2;
    } else {
      matchEnded = true;
      s.complete = true;
      const batting = teamOf(s, inn.batting).name;
      const bowling = teamOf(s, inn.bowling).name;
      const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
      if (chased) s.result = `${batting} won by ${plural(10 - inn.wickets, 'wicket')}`;
      else if (inn.runs === inn.target! - 1) s.result = 'Match tied';
      else s.result = `${bowling} won by ${plural(inn.target! - 1 - inn.runs, 'run')}`;
    }
  }
  return { state: s, ball, score, overEnded, overRuns: over.runs, inningsEnded, matchEnded };
}

// ---------- Predictions ----------

export const bucketFor = (runs: number): Bucket => (runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+');

const ORDER: Bucket[] = ['0-5', '6-10', '11+'];
/** 10 for the right bucket, 3 for the one next to it, otherwise 0. */
export function pointsFor(guess: Bucket, runs: number): number {
  const gap = Math.abs(ORDER.indexOf(guess) - ORDER.indexOf(bucketFor(runs)));
  return gap === 0 ? 10 : gap === 1 ? 3 : 0;
}

/** The over the UI invites fans to predict: the first one with no ball bowled. */
export function nextOpenOver(s: MatchState): { cycle: number; innings: number; over: number } | null {
  if (s.complete) return { cycle: s.cycle + 1, innings: 1, over: 1 };
  const inn = currentInnings(s);
  if (inn.lastStartedOver < s.oversLimit) return { cycle: s.cycle, innings: s.current, over: inn.lastStartedOver + 1 };
  return s.current === 1 ? { cycle: s.cycle, innings: 2, over: 1 } : null;
}

export type PredictionTarget = { ok: true; cycle: number } | { ok: false; reason: 'invalid' | 'locked' };

/** Decides whether an over can still be predicted, and which loop of the match it belongs to. */
export function predictionTarget(s: MatchState, innings: number, over: number): PredictionTarget {
  if (![1, 2].includes(innings) || !Number.isInteger(over) || over < 1 || over > s.oversLimit) return { ok: false, reason: 'invalid' };
  // Between matches every over of the next one is open.
  if (s.complete) return { ok: true, cycle: s.cycle + 1 };
  if (innings < s.current) return { ok: false, reason: 'locked' };
  if (innings === s.current && over <= currentInnings(s).lastStartedOver) return { ok: false, reason: 'locked' };
  return { ok: true, cycle: s.cycle };
}
